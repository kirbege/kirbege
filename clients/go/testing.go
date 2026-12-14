package kirbege

import (
	"fmt"
	"strings"
	"sync"
)

// T is the part of *testing.T (and *testing.B) these helpers use.
type T interface {
	Helper()
	Name() string
	Errorf(format string, args ...any)
	Fatalf(format string, args ...any)
	Cleanup(func())
}

// Option configures a test's session.
type Option func(*sessionOptions)

type sessionOptions struct {
	faults          Faults
	allowUnexpected bool
	recorder        *Recorder
}

// WithFaults injects faults into the test's session.
func WithFaults(f Faults) Option { return func(o *sessionOptions) { o.faults = f } }

// AllowUnexpected lets the test send requests that are not usage requests (they are answered 404, or forwarded).
func AllowUnexpected() Option { return func(o *sessionOptions) { o.allowUnexpected = true } }

// WithRecorder uses this recording server instead of the one Main found or started.
func WithRecorder(r *Recorder) Option { return func(o *sessionOptions) { o.recorder = r } }

var (
	defaultMu       sync.Mutex
	defaultRecorder *Recorder
)

// SetDefault sets the recording server Start uses (Main sets it).
func SetDefault(r *Recorder) {
	defaultMu.Lock()
	defer defaultMu.Unlock()
	defaultRecorder = r
}

// Default is the recording server Start uses: the one SetDefault or Main set, else the one in
// KIRBEGE_RECORDER_URL.
func Default() (*Recorder, error) {
	defaultMu.Lock()
	defer defaultMu.Unlock()
	if defaultRecorder != nil {
		return defaultRecorder, nil
	}
	if r, err := FromEnv(); err == nil {
		defaultRecorder = r
		return r, nil
	}
	return nil, errNoRecorder
}

// Start gives the test its own session, named after it and reset with its faults. When the test ends, it fails if
// the code under test sent a request that was not a usage request, unless AllowUnexpected is given.
func Start(t T, opts ...Option) *Session {
	t.Helper()
	var o sessionOptions
	for _, opt := range opts {
		opt(&o)
	}
	r := o.recorder
	if r == nil {
		var err error
		if r, err = Default(); err != nil {
			t.Fatalf("Kirbege: %v", err)
			return nil
		}
	}
	s := r.Session(t.Name())
	if _, err := s.Reset(o.faults); err != nil {
		t.Fatalf("Kirbege: could not start the session: %v", err)
		return nil
	}
	if !o.allowUnexpected {
		t.Cleanup(func() {
			unmatched, err := s.Unmatched()
			if err != nil {
				t.Errorf("Kirbege: could not read the session's requests: %v", err)
				return
			}
			if len(unmatched) > 0 {
				t.Errorf("Kirbege: the code under test sent %d request(s) that are not usage requests (answered 404):\n%s\n"+
					"Fix the path, or start the session with kirbege.AllowUnexpected().", len(unmatched), describeUnmatched(unmatched))
			}
		})
	}
	return s
}

// AssertBilled checks a scenario `expect` against the session and fails the test with Kirbege's report (what
// differs, and why) when it does not hold.
func (s *Session) AssertBilled(t T, expect any) *Result {
	t.Helper()
	return s.AssertCheck(t, Check{Expect: expect})
}

// AssertCheck is AssertBilled with the rest of a check: plan, period, credits, meter or event name.
func (s *Session) AssertCheck(t T, c Check) *Result {
	t.Helper()
	r, err := s.Expect(c)
	if err != nil {
		t.Fatalf("Kirbege: %v", err)
		return nil
	}
	if !r.Passed {
		t.Fatalf("Kirbege: the bill is not what the test expects\n%s", strings.TrimRight(r.Report, "\n"))
	}
	return r
}

// AssertSent checks how many usage requests the session sent (for a customer, with an outcome): like a mock
// server's verify(exactly(n)). The failure lists every request of the session.
func (s *Session) AssertSent(t T, count int, f Filter) []Request {
	t.Helper()
	found, err := s.Requests(Filter{Customer: f.Customer, Outcome: f.Outcome})
	if err != nil {
		t.Fatalf("Kirbege: %v", err)
		return nil
	}
	if len(found) != count {
		all, err := s.Requests(Filter{})
		if err != nil {
			t.Fatalf("Kirbege: %v", err)
			return nil
		}
		t.Fatalf("%s", fmt.Sprintf("expected %d usage request(s)%s, got %d. The session's requests:\n%s", count, f.describe(), len(found), describeRequests(all)))
	}
	return found
}
