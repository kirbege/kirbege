package kirbege

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

// ServerOptions start a recording server for a test run.
type ServerOptions struct {
	// Config is the scenario file whose meter and plans price what was sent (relative to the package directory).
	Config string
	// Output is the JSON Lines file the server writes (default: a temporary file).
	Output string
	// Command runs the Kirbege CLI (default: npx --no-install kirbege; KIRBEGE_COMMAND overrides it,
	// split on spaces).
	Command []string
	// Dir is where the command runs (default: the current directory).
	Dir string
	// StartTimeout bounds the wait for the server (default 30s).
	StartTimeout time.Duration
}

// Server is a recording server this process started.
type Server struct {
	*Recorder
	cmd    *exec.Cmd
	stderr *lockedBuffer
	done   chan struct{}
	tmp    string
}

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

var urlLine = regexp.MustCompile(`^https?://`)

// StartServer starts `kirbege record` on a free port with the scenario file, and waits until it answers.
func StartServer(o ServerOptions) (*Server, error) {
	if o.Config == "" {
		return nil, fmt.Errorf("kirbege: StartServer needs the scenario file (ServerOptions.Config)")
	}
	command := o.Command
	if len(command) == 0 {
		if env := strings.Fields(os.Getenv("KIRBEGE_COMMAND")); len(env) > 0 {
			command = env
		} else {
			command = []string{"npx", "--no-install", "kirbege"}
		}
	}
	config, err := filepath.Abs(filepath.Join(o.Dir, o.Config))
	if err != nil {
		return nil, err
	}
	s := &Server{stderr: &lockedBuffer{}, done: make(chan struct{})}
	output := o.Output
	if output == "" {
		if s.tmp, err = os.MkdirTemp("", "kirbege-"); err != nil {
			return nil, err
		}
		output = filepath.Join(s.tmp, "usage.jsonl")
	} else if output, err = filepath.Abs(filepath.Join(o.Dir, output)); err != nil {
		return nil, err
	}
	args := append(append([]string{}, command[1:]...), "record", "--port", "0", "-o", output, "--config", config, "--allow-unexpected")
	s.cmd = exec.Command(command[0], args...)
	s.cmd.Dir = o.Dir
	s.cmd.Stderr = s.stderr
	stdout, err := s.cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	described := strings.Join(append([]string{command[0]}, args...), " ")
	if err := s.cmd.Start(); err != nil {
		s.cleanup()
		return nil, fmt.Errorf("kirbege: cannot start `%s` (%v); set ServerOptions.Command or KIRBEGE_COMMAND", described, err)
	}
	go func() { _ = s.cmd.Wait(); close(s.done) }()

	timeout := o.StartTimeout
	if timeout == 0 {
		timeout = 30 * time.Second
	}
	first := make(chan string, 1)
	reader := bufio.NewReader(stdout)
	go func() {
		line, _ := reader.ReadString('\n')
		first <- strings.TrimSpace(line)
		_, _ = io.Copy(io.Discard, reader) // keep the pipe drained
	}()
	var line string
	select {
	case line = <-first:
	case <-time.After(timeout):
	}
	if !urlLine.MatchString(line) {
		s.stop()
		return nil, fmt.Errorf("kirbege: the recording server did not start (%s):\n%s", described, strings.TrimSpace(s.stderr.String()))
	}
	s.Recorder = New(line, "")
	if err := s.WaitReady(timeout); err != nil {
		s.stop()
		return nil, err
	}
	return s, nil
}

func (s *Server) stop() {
	if s.cmd.Process != nil {
		_ = s.cmd.Process.Signal(os.Interrupt)
		select {
		case <-s.done:
		case <-time.After(10 * time.Second):
			_ = s.cmd.Process.Kill()
			<-s.done
		}
	}
	s.cleanup()
}

func (s *Server) cleanup() {
	if s.tmp != "" {
		_ = os.RemoveAll(s.tmp)
	}
}

// Close stops the server.
func (s *Server) Close() error {
	s.stop()
	return nil
}

// Main runs the package's tests with a recording server: the one KIRBEGE_RECORDER_URL names (under
// `kirbege record -- go test`), else one it starts from o.Config for the run. Call it from TestMain:
//
//	func TestMain(m *testing.M) { os.Exit(kirbege.Main(m, kirbege.ServerOptions{Config: "billing-tests.yml"})) }
func Main(m *testing.M, o ServerOptions) int {
	if r, err := FromEnv(); err == nil {
		if err := r.WaitReady(30 * time.Second); err != nil {
			fmt.Fprintln(os.Stderr, "kirbege:", err)
			return 2
		}
		SetDefault(r)
		return m.Run()
	}
	s, err := StartServer(o)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	defer s.Close()
	SetDefault(s.Recorder)
	return m.Run()
}
