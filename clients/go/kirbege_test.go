package kirbege_test

// End to end, against a recording server started with this repository's CLI (packages/cli/dist, so `npm run build`
// first). Skipped when node or the built CLI is missing and KIRBEGE_RECORDER_URL is not set.

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	kirbege "github.com/Kirbege/kirbege/clients/go"
)

var cli, _ = filepath.Abs("../../packages/cli/dist/bin.js")

func TestMain(m *testing.M) {
	if os.Getenv("KIRBEGE_RECORDER_URL") == "" {
		if _, err := exec.LookPath("node"); err != nil {
			fmt.Println("skipped: needs node")
			os.Exit(0)
		}
		if _, err := os.Stat(cli); err != nil {
			fmt.Println("skipped: needs the built CLI (npm run build)")
			os.Exit(0)
		}
	}
	os.Exit(kirbege.Main(m, kirbege.ServerOptions{Config: "testdata/billing-tests.yml", Command: []string{"node", cli}}))
}

// report sends usage to Stripe Billing Meters and retries a lost response under the same identifier, as an app would.
func report(base, customer, requestID string, units int, path string) error {
	if path == "" {
		path = "/v1/billing/meter_events"
	}
	form := url.Values{
		"event_name":                  {"api_requests"},
		"identifier":                  {customer + "_" + requestID},
		"timestamp":                   {fmt.Sprint(time.Now().Unix())},
		"payload[stripe_customer_id]": {customer},
		"payload[value]":              {fmt.Sprint(units)},
	}
	client := &http.Client{Timeout: 5 * time.Second}
	var last error
	for attempt := 0; attempt < 2; attempt++ {
		res, err := client.PostForm(base+path, form)
		if err != nil {
			last = err // a dropped connection: retry
			continue
		}
		res.Body.Close()
		switch {
		case res.StatusCode < 300, res.StatusCode == 400: // 400: Stripe already holds it
			return nil
		case res.StatusCode < 500:
			return fmt.Errorf("HTTP %d", res.StatusCode)
		}
		last = fmt.Errorf("HTTP %d", res.StatusCode)
	}
	return last
}

// fakeT records what a helper reports, so failures can be checked. Fatalf stops the helper as testing.T does.
type fakeT struct {
	name     string
	mu       sync.Mutex
	errors   []string
	fatal    string
	cleanups []func()
}

type stopped struct{}

func (f *fakeT) Helper()      {}
func (f *fakeT) Name() string { return f.name }
func (f *fakeT) Errorf(format string, args ...any) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.errors = append(f.errors, fmt.Sprintf(format, args...))
}
func (f *fakeT) Fatalf(format string, args ...any) {
	f.fatal = fmt.Sprintf(format, args...)
	panic(stopped{})
}
func (f *fakeT) Cleanup(fn func()) { f.cleanups = append(f.cleanups, fn) }

// run calls body with a fakeT named after the test, then its cleanups, and returns what failed.
func run(t *testing.T, body func(kirbege.T)) *fakeT {
	t.Helper()
	f := &fakeT{name: t.Name() + "/inner"}
	func() {
		defer func() {
			if r := recover(); r != nil {
				if _, ok := r.(stopped); !ok {
					panic(r)
				}
			}
		}()
		body(f)
	}()
	for i := len(f.cleanups) - 1; i >= 0; i-- {
		f.cleanups[i]()
	}
	return f
}

func customer(usage int) kirbege.Expect {
	return kirbege.Expect{"customers": kirbege.Expect{"cus_a": kirbege.Expect{"usage": usage}}}
}

func TestBilledOnce(t *testing.T) {
	s := kirbege.Start(t)
	if err := report(s.URL(), "cus_a", "r1", 3, ""); err != nil {
		t.Fatal(err)
	}
	s.AssertBilled(t, kirbege.Expect{"customers": kirbege.Expect{"cus_a": kirbege.Expect{"usage": 3, "total": "0.15"}}})
	got := s.AssertSent(t, 1, kirbege.Filter{Customer: "cus_a", Outcome: kirbege.Recorded})
	if got[0].Number != 1 || got[0].Status != 200 || got[0].Events != 1 || got[0].Provider != "stripe" {
		t.Errorf("request: %+v", got[0])
	}
	bill, err := s.Bill(kirbege.BillQuery{})
	if err != nil || !strings.Contains(fmt.Sprint(bill), "cus_a") {
		t.Errorf("bill: %v %v", bill, err)
	}
	now := time.Now()
	bill, err = s.Bill(kirbege.BillQuery{Plan: "api", EventName: "api_requests", Start: now.Add(-time.Hour), End: now.Add(time.Hour)})
	if err != nil || !strings.Contains(fmt.Sprint(bill), "0.15") {
		t.Errorf("bill for the hour: %v %v", bill, err)
	}
	if _, err := s.Bill(kirbege.BillQuery{Plan: "no-such-plan"}); err == nil {
		t.Error("an unknown plan should be refused")
	}
}

func TestRetryAfterALostResponse(t *testing.T) {
	s := kirbege.Start(t, kirbege.WithFaults(kirbege.Faults{LoseResponses: []int{1}}))
	if err := report(s.URL(), "cus_a", "r1", 3, ""); err != nil {
		t.Fatal(err)
	}
	s.AssertBilled(t, kirbege.Expect{"customers": customer(3)["customers"], "events": kirbege.Expect{"duplicate": 1}})
	rs, err := s.Requests(kirbege.Filter{})
	if err != nil {
		t.Fatal(err)
	}
	if len(rs) != 2 || rs[0].Outcome != kirbege.Lost || rs[1].Outcome != kirbege.Refused {
		t.Errorf("outcomes: %+v", rs)
	}
	s.AssertSent(t, 2, kirbege.Filter{Customer: "cus_a"})
	s.AssertSent(t, 1, kirbege.Filter{Outcome: kirbege.Refused})
	if last, _ := s.Requests(kirbege.Filter{Limit: 1}); len(last) != 1 || last[0].Number != 2 {
		t.Errorf("limit 1: %+v", last)
	}
}

func TestAWrongExpectationFailsWithTheReport(t *testing.T) {
	f := run(t, func(it kirbege.T) {
		s := kirbege.Start(it)
		if err := report(s.URL(), "cus_a", "r1", 3, ""); err != nil {
			t.Fatal(err)
		}
		s.AssertBilled(it, customer(4))
	})
	if !strings.Contains(f.fatal, "customers.cus_a.usage: expected 4, got 3") {
		t.Errorf("fatal: %q", f.fatal)
	}
}

func TestAssertSentListsTheRequests(t *testing.T) {
	f := run(t, func(it kirbege.T) {
		s := kirbege.Start(it)
		if err := report(s.URL(), "cus_a", "r1", 3, ""); err != nil {
			t.Fatal(err)
		}
		s.AssertSent(it, 2, kirbege.Filter{Customer: "cus_a"})
	})
	want := "expected 2 usage request(s) for cus_a, got 1. The session's requests:\n  #1 recorded 200 customers=cus_a events=1"
	if f.fatal != want {
		t.Errorf("fatal:\n%s\nwant:\n%s", f.fatal, want)
	}
}

func TestSessionsArePerTest(t *testing.T) {
	t.Run("one", func(t *testing.T) {
		t.Parallel()
		s := kirbege.Start(t)
		if err := report(s.URL(), "cus_a", "r1", 3, ""); err != nil {
			t.Fatal(err)
		}
		s.AssertBilled(t, customer(3))
	})
	t.Run("two starts empty", func(t *testing.T) {
		t.Parallel()
		s := kirbege.Start(t)
		s.AssertSent(t, 0, kirbege.Filter{})
		s.AssertBilled(t, kirbege.Expect{"customers": kirbege.Expect{}})
	})
}

func TestSessionByHeader(t *testing.T) {
	s := kirbege.Start(t)
	req, _ := http.NewRequest(http.MethodPost, s.Recorder.URL+"/v1/billing/meter_events", strings.NewReader(url.Values{
		"event_name": {"api_requests"}, "identifier": {"h1"}, "timestamp": {fmt.Sprint(time.Now().Unix())},
		"payload[stripe_customer_id]": {"cus_h"}, "payload[value]": {"2"},
	}.Encode()))
	req.Header = s.Header()
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	s.AssertSent(t, 1, kirbege.Filter{Customer: "cus_h"})
}

func TestARequestThatIsNotAUsageRequestFailsTheTest(t *testing.T) {
	f := run(t, func(it kirbege.T) {
		s := kirbege.Start(it)
		_ = report(s.URL(), "cus_a", "r1", 3, "/v1/billing/meter_event") // an app that swallows the error: the test still fails
	})
	if f.fatal != "" || len(f.errors) != 1 || !strings.Contains(f.errors[0], "POST /v1/billing/meter_event  (did you mean POST /v1/billing/meter_events?)") {
		t.Errorf("fatal %q, errors %q", f.fatal, f.errors)
	}

	f = run(t, func(it kirbege.T) {
		s := kirbege.Start(it, kirbege.AllowUnexpected())
		_ = report(s.URL(), "cus_a", "r1", 3, "/v1/customers")
		if u, err := s.Unmatched(); err != nil || len(u) != 1 || u[0].Path != "/v1/customers" {
			it.Errorf("unmatched: %+v %v", u, err)
		}
	})
	if f.fatal != "" || len(f.errors) != 0 {
		t.Errorf("allowed: fatal %q, errors %q", f.fatal, f.errors)
	}
}

func TestPresetAndUnknownPreset(t *testing.T) {
	s := kirbege.Start(t, kirbege.WithFaults(kirbege.Faults{Preset: "late-delivery", FailRequests: []int{1}}))
	_ = report(s.URL(), "cus_a", "r1", 3, "")
	s.AssertSent(t, 1, kirbege.Filter{Outcome: kirbege.Failed})

	f := run(t, func(it kirbege.T) {
		kirbege.Start(it, kirbege.WithFaults(kirbege.Faults{Preset: "nope"}))
	})
	if !strings.Contains(f.fatal, "could not start the session") || !strings.Contains(f.fatal, `Unknown fault preset "nope"`) {
		t.Errorf("fatal: %q", f.fatal)
	}
}

func TestUnansweredWindow(t *testing.T) {
	now := time.Now()
	s := kirbege.Start(t, kirbege.WithFaults(kirbege.Faults{Unanswered: []kirbege.Window{{From: now.Add(-time.Minute), To: now.Add(time.Hour)}}}))
	if err := report(s.URL(), "cus_a", "r1", 3, ""); err == nil {
		t.Error("every answer in the window should be lost")
	}
	rs := s.AssertSent(t, 2, kirbege.Filter{Customer: "cus_a"})
	if rs[0].Outcome != kirbege.Lost || rs[1].Outcome != kirbege.Lost {
		t.Errorf("outcomes: %+v", rs)
	}
	s.AssertBilled(t, customer(3)) // the provider took the first, and kept the retry out as a repeat
}

func TestUnknownCustomers(t *testing.T) {
	s := kirbege.Start(t, kirbege.WithFaults(kirbege.Faults{UnknownCustomers: []string{"cus_gone"}}))
	if err := report(s.URL(), "cus_gone", "r1", 3, ""); err == nil || !strings.Contains(err.Error(), "HTTP 404") {
		t.Errorf("a customer the provider does not know: %v", err)
	}
	if err := report(s.URL(), "cus_a", "r1", 2, ""); err != nil {
		t.Fatal(err)
	}
	rs := s.AssertSent(t, 1, kirbege.Filter{Customer: "cus_gone", Outcome: kirbege.Refused})
	if rs[0].Status != 404 {
		t.Errorf("status %d", rs[0].Status)
	}
	s.AssertSent(t, 1, kirbege.Filter{Customer: "cus_a", Outcome: kirbege.Recorded})
}

func TestSetClock(t *testing.T) {
	s := kirbege.Start(t)
	at := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	if err := s.SetClock(at); err != nil {
		t.Fatal(err)
	}
	_ = report(s.URL(), "cus_a", "r1", 3, "")
	rs := s.AssertSent(t, 1, kirbege.Filter{})
	if !strings.HasPrefix(rs[0].SentAt, "2026-03-01T12:00") {
		t.Errorf("sentAt %q", rs[0].SentAt)
	}
}

func TestNoServer(t *testing.T) {
	r := kirbege.New("http://127.0.0.1:1", "")
	f := run(t, func(it kirbege.T) { kirbege.Start(it, kirbege.WithRecorder(r)) })
	if !strings.Contains(f.fatal, "cannot reach the recording server at http://127.0.0.1:1") {
		t.Errorf("fatal: %q", f.fatal)
	}
	var re *kirbege.RecorderError
	if _, err := r.Health(); !errors.As(err, &re) {
		t.Errorf("err: %v", err)
	}
}

func TestStartServerErrors(t *testing.T) {
	if _, err := kirbege.StartServer(kirbege.ServerOptions{}); err == nil || !strings.Contains(err.Error(), "needs the scenario file") {
		t.Errorf("no config: %v", err)
	}
	_, err := kirbege.StartServer(kirbege.ServerOptions{Config: "testdata/missing.yml", Command: []string{"node", cli}, StartTimeout: 20 * time.Second})
	if err == nil || !strings.Contains(err.Error(), "did not start") {
		t.Errorf("missing config: %v", err)
	}
	_, err = kirbege.StartServer(kirbege.ServerOptions{Config: "testdata/billing-tests.yml", Command: []string{"no-such-kirbege-command"}})
	if err == nil || !strings.Contains(err.Error(), "cannot start") {
		t.Errorf("missing command: %v", err)
	}
}

func TestControlTokenIsSent(t *testing.T) {
	// A second server, as in a container: listening with a control token.
	token := "go-client-test-token-0123456789"
	cmd := exec.Command("node", cli, "record", "--port", "0", "-o", filepath.Join(t.TempDir(), "u.jsonl"),
		"--config", "testdata/billing-tests.yml", "--control-token", token)
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	buf := make([]byte, 256)
	n, _ := out.Read(buf)
	base := strings.TrimSpace(strings.SplitN(string(buf[:n]), "\n", 2)[0])

	if _, err := kirbege.New(base, "").Health(); err == nil || !strings.Contains(err.Error(), "HTTP 401") {
		t.Errorf("without the token: %v", err)
	}
	s := kirbege.Start(t, kirbege.WithRecorder(kirbege.New(base, token)))
	_ = report(s.URL(), "cus_a", "r1", 3, "")
	s.AssertBilled(t, customer(3))
}
