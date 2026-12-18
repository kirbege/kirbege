// Package kirbege drives Kirbege's recording server from Go tests: a fresh session for every test, billing
// assertions that fail with Kirbege's explanation, and a failure when the code under test sent a request that
// was not a usage request.
//
//	func TestMain(m *testing.M) {
//		os.Exit(kirbege.Main(m, kirbege.ServerOptions{Config: "testdata/billing-tests.yml"}))
//	}
//
//	func TestRetryIsBilledOnce(t *testing.T) {
//		s := kirbege.Start(t, kirbege.WithFaults(kirbege.Faults{LoseResponses: []int{1}}))
//		reporter := NewUsageReporter(s.URL())                 // the SDK's base URL: this test's session
//		reporter.Record("cus_a", "r1", 3)
//		s.AssertBilled(t, kirbege.Expect{"customers": kirbege.Expect{"cus_a": kirbege.Expect{"usage": 3}}})
//		s.AssertSent(t, 2, kirbege.Filter{Customer: "cus_a"})
//	}
//
// The server: under `npx kirbege record -- go test ./...` the package uses KIRBEGE_RECORDER_URL (and
// KIRBEGE_RECORDER_TOKEN). Otherwise Main starts one for the run, on a free port, from the scenario file whose
// meter and plans price what was sent. Sessions are named after the test, so tests may call t.Parallel().
package kirbege

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// Expect is a scenario `expect` written inline: {"customers": {"cus_a": {"usage": 3, "total": "0.15"}}}.
type Expect = map[string]any

// RecorderError means the recording server could not be reached, or refused a control request.
type RecorderError struct{ msg string }

func (e *RecorderError) Error() string { return e.msg }

// Recorder is a running recording server.
type Recorder struct {
	// URL is the server's base URL, such as http://127.0.0.1:12111.
	URL string
	// Token is sent as "Authorization: Bearer <token>" on control requests, when set.
	Token string
	// HTTPClient makes the control requests (default: one with a 30-second timeout).
	HTTPClient *http.Client
}

// New returns the recording server at url.
func New(url, token string) *Recorder {
	return &Recorder{URL: strings.TrimRight(url, "/"), Token: token, HTTPClient: &http.Client{Timeout: 30 * time.Second}}
}

// FromEnv returns the recording server `kirbege record` runs the tests under.
func FromEnv() (*Recorder, error) {
	u := os.Getenv("KIRBEGE_RECORDER_URL")
	if u == "" {
		return nil, &RecorderError{"KIRBEGE_RECORDER_URL is not set: run the tests under `npx kirbege record -- go test ./...`"}
	}
	return New(u, os.Getenv("KIRBEGE_RECORDER_TOKEN")), nil
}

// Call sends a control request (path such as /__kirbege/health) and decodes the JSON answer into out (when
// not nil). With a session name, the request is that session's.
func (r *Recorder) Call(method, path string, body any, session string, out any) error {
	prefix := ""
	if session != "" {
		prefix = "/session/" + url.PathEscape(session)
	}
	var reader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, r.URL+prefix+path, reader)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if r.Token != "" {
		req.Header.Set("Authorization", "Bearer "+r.Token)
	}
	client := r.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}
	res, err := client.Do(req)
	if err != nil {
		return &RecorderError{fmt.Sprintf("cannot reach the recording server at %s (%v)", r.URL, err)}
	}
	defer res.Body.Close()
	text, err := io.ReadAll(res.Body)
	if err != nil {
		return &RecorderError{fmt.Sprintf("%s %s: %v", method, path, err)}
	}
	if res.StatusCode >= 400 {
		detail := string(text)
		var e struct {
			Error struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(text, &e) == nil && e.Error.Message != "" {
			detail = e.Error.Message
		}
		return &RecorderError{fmt.Sprintf("%s %s: HTTP %d: %s", method, path, res.StatusCode, detail)}
	}
	if out == nil || len(text) == 0 {
		return nil
	}
	return json.Unmarshal(text, out)
}

// Health is GET /__kirbege/health.
func (r *Recorder) Health() (map[string]any, error) {
	var out map[string]any
	err := r.Call(http.MethodGet, "/__kirbege/health", nil, "", &out)
	return out, err
}

// WaitReady waits until the server answers its health check.
func (r *Recorder) WaitReady(timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for {
		_, err := r.Health()
		if err == nil {
			return nil
		}
		if time.Now().After(deadline) {
			return err
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// Session returns the session with this name, without resetting it. In a test, use Start.
func (r *Recorder) Session(name string) *Session { return &Session{Recorder: r, Name: name} }

// Faults injected into a session. Numbers count the session's usage requests from 1.
type Faults struct {
	// LoseResponses: the provider accepts the request, the app gets no answer (a dropped connection).
	LoseResponses []int `json:"loseResponses,omitempty"`
	// FailRequests: answered 503 without reaching the provider.
	FailRequests []int `json:"failRequests,omitempty"`
	// TimeoutRequests: never answered.
	TimeoutRequests []int `json:"timeoutRequests,omitempty"`
	// RateLimitRequests: answered 429.
	RateLimitRequests []int `json:"rateLimitRequests,omitempty"`
	// DelayRequests: request number to seconds it reaches the provider late.
	DelayRequests map[int]int `json:"delayRequests,omitempty"`
	// Outages: the provider answers Status (default 503) between From and To.
	Outages []Outage `json:"outages,omitempty"`
	// Unanswered: between From and To the provider accepts and records every usage request, and the answer never
	// arrives, retries included. What the app does on its next run, believing nothing was sent, is what is tested.
	Unanswered []Window `json:"unanswered,omitempty"`
	// UnknownCustomers: customer IDs the provider does not know. Stripe refuses a v1 meter event for one with 404
	// and keeps nothing.
	UnknownCustomers []string `json:"unknownCustomers,omitempty"`
	// Preset: a named set, such as "flaky-network" or "late-delivery".
	Preset string `json:"preset,omitempty"`
}

// Outage is a window in which the provider is down.
type Outage struct {
	From   time.Time `json:"from"`
	To     time.Time `json:"to"`
	Status int       `json:"status,omitempty"`
}

// Window is a stretch of time by the recorder's clock, from From up to To.
type Window struct {
	From time.Time `json:"from"`
	To   time.Time `json:"to"`
}

// Session is one test's session: as if against a fresh provider account, with its own requests, faults and
// identifiers.
type Session struct {
	Recorder *Recorder
	Name     string
}

// URL is the base URL to give the provider SDK: requests to it belong to this session.
func (s *Session) URL() string { return s.Recorder.URL + "/session/" + url.PathEscape(s.Name) }

// Header is for SDKs that take default headers instead of a base URL path.
func (s *Session) Header() http.Header {
	return http.Header{"X-Kirbege-Session": []string{s.Name}}
}

func (s *Session) call(method, path string, body, out any) error {
	return s.Recorder.Call(method, path, body, s.Name, out)
}

// Reset starts the session afresh with these faults, and returns its label in the recording file.
func (s *Session) Reset(f Faults) (string, error) {
	var out struct {
		Session string `json:"session"`
	}
	err := s.call(http.MethodPost, "/__kirbege/reset", f, &out)
	return out.Session, err
}

// SetClock is for tests that fake time: arrival times continue from now.
func (s *Session) SetClock(now time.Time) error {
	return s.call(http.MethodPut, "/__kirbege/clock", map[string]string{"now": now.UTC().Format(time.RFC3339Nano)}, nil)
}

// BillQuery narrows what Bill prices.
type BillQuery struct {
	Plan, EventName string
	Start, End      time.Time
}

// Bill is what the provider would bill each customer so far, and why any event was not counted.
func (s *Session) Bill(q BillQuery) (map[string]any, error) {
	v := url.Values{}
	if q.Plan != "" {
		v.Set("plan", q.Plan)
	}
	if q.EventName != "" {
		v.Set("eventName", q.EventName)
	}
	if !q.Start.IsZero() {
		v.Set("start", q.Start.UTC().Format(time.RFC3339))
	}
	if !q.End.IsZero() {
		v.Set("end", q.End.UTC().Format(time.RFC3339))
	}
	path := "/__kirbege/bill"
	if len(v) > 0 {
		path += "?" + v.Encode()
	}
	var out map[string]any
	err := s.call(http.MethodGet, path, nil, &out)
	return out, err
}

// Check is what a check of the session takes: a scenario's `expect`, and what else a scenario may set.
type Check struct {
	Expect any     `json:"expect,omitempty"`
	Plan   string  `json:"plan,omitempty"`
	Period *Period `json:"period,omitempty"`
	Name   string  `json:"name,omitempty"`
	// Credits: credit balance per customer, as a scenario's `credits`.
	Credits any `json:"credits,omitempty"`
	// Meter: meter settings for this check only, as a scenario's `meter`.
	Meter any `json:"meter,omitempty"`
	// EventName: which of the file's meters to check (default meter.eventName).
	EventName string `json:"eventName,omitempty"`
}

// Period is a billing period.
type Period struct {
	Start string `json:"start"`
	End   string `json:"end"`
}

// Result is what a check found.
type Result struct {
	Passed     bool           `json:"passed"`
	Mismatches []any          `json:"mismatches"`
	Hints      []any          `json:"hints"`
	Report     string         `json:"report"`
	Meters     map[string]any `json:"meters,omitempty"`
	Raw        map[string]any `json:"-"`
}

// Expect checks a scenario `expect` against the session. It does not fail on a mismatch: see Result.Passed.
func (s *Session) Expect(c Check) (*Result, error) {
	var raw json.RawMessage
	if err := s.call(http.MethodPost, "/__kirbege/expect", c, &raw); err != nil {
		return nil, err
	}
	var r Result
	if err := json.Unmarshal(raw, &r); err != nil {
		return nil, err
	}
	_ = json.Unmarshal(raw, &r.Raw)
	return &r, nil
}

// Outcome is what happened to a usage request.
type Outcome string

// The outcomes a usage request can have.
const (
	Recorded    Outcome = "recorded"     // reached the provider and accepted
	Refused     Outcome = "refused"      // reached it, answered 4xx
	Lost        Outcome = "lost"         // accepted, the response was lost
	Replayed    Outcome = "replayed"     // an idempotent repeat
	Failed      Outcome = "failed"       // a failRequests fault, answered 503
	OutageHit   Outcome = "outage"       // during an outage
	RateLimited Outcome = "rate_limited" // a 429 fault
	TimedOut    Outcome = "timeout"      // never answered
)

// Request is one usage request as the recorder saw it.
type Request struct {
	// Number is the request's number in its session (1 = first): the number faults use.
	Number   int     `json:"request"`
	Session  string  `json:"session"`
	Provider string  `json:"provider"`
	Outcome  Outcome `json:"outcome"`
	// Status is the HTTP status the app got (0 when it got none: lost or timed out).
	Status int `json:"status,omitempty"`
	// SentAt is when it reached the provider (the recorder's clock); empty when it never did.
	SentAt    string   `json:"sentAt,omitempty"`
	Customers []string `json:"customers"`
	Events    int      `json:"events"`
	// Body is what the app sent, parsed (Stripe's form decoded).
	Body any `json:"body"`
	// Reply is the provider's answer, when there was one.
	Reply any `json:"reply,omitempty"`
}

// Filter narrows Requests and AssertSent.
type Filter struct {
	Customer string
	Outcome  Outcome
	// Limit keeps only the last n (0: all).
	Limit int
}

func (f Filter) describe() string {
	var parts []string
	if f.Customer != "" {
		parts = append(parts, "for "+f.Customer)
	}
	if f.Outcome != "" {
		parts = append(parts, "with outcome "+string(f.Outcome))
	}
	if len(parts) == 0 {
		return ""
	}
	return " " + strings.Join(parts, " ")
}

// Requests is every usage request of the session and what happened to it, with the body as sent.
func (s *Session) Requests(f Filter) ([]Request, error) {
	v := url.Values{}
	if f.Customer != "" {
		v.Set("customer", f.Customer)
	}
	if f.Outcome != "" {
		v.Set("outcome", string(f.Outcome))
	}
	if f.Limit > 0 {
		v.Set("limit", strconv.Itoa(f.Limit))
	}
	path := "/__kirbege/requests"
	if len(v) > 0 {
		path += "?" + v.Encode()
	}
	var out struct {
		Requests []Request `json:"requests"`
	}
	err := s.call(http.MethodGet, path, nil, &out)
	return out.Requests, err
}

// Unmatched is a request that was not a usage request (answered 404, unless forwarded).
type Unmatched struct {
	Method  string `json:"method"`
	Path    string `json:"path"`
	Session string `json:"session"`
	// Hint is the usage route it likely meant, such as "POST /v1/billing/meter_events".
	Hint      string `json:"hint,omitempty"`
	Forwarded bool   `json:"forwarded,omitempty"`
}

// Unmatched lists the session's requests that were not usage requests.
func (s *Session) Unmatched() ([]Unmatched, error) {
	var out struct {
		Unmatched []Unmatched `json:"unmatched"`
	}
	err := s.call(http.MethodGet, "/__kirbege/requests/unmatched", nil, &out)
	return out.Unmatched, err
}

func describeRequests(rs []Request) string {
	if len(rs) == 0 {
		return "  (none)"
	}
	lines := make([]string, len(rs))
	for i, r := range rs {
		status := ""
		if r.Status != 0 {
			status = " " + strconv.Itoa(r.Status)
		}
		customers := strings.Join(r.Customers, ",")
		if customers == "" {
			customers = "-"
		}
		lines[i] = fmt.Sprintf("  #%d %s%s customers=%s events=%d", r.Number, r.Outcome, status, customers, r.Events)
	}
	return strings.Join(lines, "\n")
}

func describeUnmatched(us []Unmatched) string {
	lines := make([]string, len(us))
	for i, u := range us {
		lines[i] = "  " + u.Method + " " + u.Path
		if u.Hint != "" {
			lines[i] += "  (did you mean " + u.Hint + "?)"
		}
	}
	return strings.Join(lines, "\n")
}

var errNoRecorder = errors.New("no recording server: run the tests under `npx kirbege record --config billing-tests.yml -- go test ./...`, " +
	"or start one in TestMain with kirbege.Main(m, kirbege.ServerOptions{Config: \"billing-tests.yml\"})")
