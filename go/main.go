package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const usageText = `Usage: audex [flags] <playlist-url> <dest-dir>

Download the audio of every item of a YouTube playlist into dest-dir.

Flags:
  -j, --jobs N     max concurrent yt-dlp child processes (default 4)
      --limit N    process only the first N playlist entries (default 0 = all)
      --yt-dlp PATH path or name of the yt-dlp executable (default yt-dlp)
  -h, --help       show this help
`

type config struct {
	jobs     int
	limit    int
	ytDlp    string
	playlist string
	dest     string
	showHelp bool
}

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	cfg, err := parseArgs(args)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %s\n", err)
		return 2
	}
	if cfg.showHelp {
		fmt.Fprint(os.Stdout, usageText)
		return 0
	}
	return runDownload(cfg)
}

func parseArgs(args []string) (config, error) {
	cfg := config{jobs: 4, ytDlp: "yt-dlp"}
	var positional []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "-h" || a == "--help":
			cfg.showHelp = true
			return cfg, nil
		case a == "-j" || a == "--jobs":
			if i+1 >= len(args) {
				return cfg, fmt.Errorf("flag needs an argument: %s", a)
			}
			i++
			v, err := strconv.Atoi(args[i])
			if err != nil {
				return cfg, fmt.Errorf("invalid value for %s: %s", a, args[i])
			}
			if v < 1 {
				return cfg, fmt.Errorf("%s must be >= 1", a)
			}
			cfg.jobs = v
		case a == "--limit":
			if i+1 >= len(args) {
				return cfg, fmt.Errorf("flag needs an argument: %s", a)
			}
			i++
			v, err := strconv.Atoi(args[i])
			if err != nil {
				return cfg, fmt.Errorf("invalid value for %s: %s", a, args[i])
			}
			if v < 1 {
				return cfg, fmt.Errorf("%s must be >= 1", a)
			}
			cfg.limit = v
		case a == "--yt-dlp":
			if i+1 >= len(args) {
				return cfg, fmt.Errorf("flag needs an argument: %s", a)
			}
			i++
			cfg.ytDlp = args[i]
		case strings.HasPrefix(a, "-") && a != "-":
			return cfg, fmt.Errorf("unknown flag: %s", a)
		default:
			positional = append(positional, a)
		}
	}
	if len(positional) < 2 {
		return cfg, fmt.Errorf("missing required arguments")
	}
	if len(positional) > 2 {
		return cfg, fmt.Errorf("too many arguments")
	}
	cfg.playlist = positional[0]
	cfg.dest = positional[1]
	return cfg, nil
}

type playlistEntry struct {
	id    string
	index int // 1-based position in the full playlist enumeration
}

type rawPlaylist struct {
	Entries []struct {
		ID string `json:"id"`
	} `json:"entries"`
}

type task struct {
	entry playlistEntry
	pos   int // 1-based position within the limited list
}

type reporter struct {
	mu sync.Mutex
	w  io.Writer
}

func (r *reporter) printf(format string, args ...any) {
	r.mu.Lock()
	fmt.Fprintf(r.w, format+"\n", args...)
	r.mu.Unlock()
}

func runDownload(cfg config) int {
	reg := newProcRegistry()
	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sigCh)
	go func() {
		<-sigCh
		reg.Interrupt()
	}()

	if _, err := exec.LookPath(cfg.ytDlp); err != nil {
		fmt.Fprintf(os.Stderr, "error: yt-dlp not found: %s\n", cfg.ytDlp)
		return 1
	}
	if err := os.MkdirAll(cfg.dest, 0o755); err != nil {
		fmt.Fprintf(os.Stderr, "error: could not create destination: %s\n", err)
		return 1
	}
	if reg.WasInterrupted() {
		return finishInterrupted()
	}

	entries, interrupted, err := enumerate(cfg, reg)
	if interrupted {
		return finishInterrupted()
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %s\n", err)
		return 1
	}

	items := entries
	if cfg.limit > 0 && cfg.limit < len(items) {
		items = items[:cfg.limit]
	}
	total := len(items)

	existing, err := listDestination(cfg.dest)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: could not read destination: %s\n", err)
		return 1
	}

	rep := &reporter{w: os.Stdout}
	var okCount, failCount, skipCount atomic.Int64
	var pending []task
	for i, it := range items {
		pos := i + 1
		prefix := fmt.Sprintf("%03d - ", it.index)
		if hasPrefixFile(existing, prefix) {
			skipCount.Add(1)
			rep.printf("skip  %d/%d %s", pos, total, it.id)
			continue
		}
		pending = append(pending, task{entry: it, pos: pos})
	}

	var nextMu sync.Mutex
	next := 0
	take := func() (task, bool) {
		nextMu.Lock()
		defer nextMu.Unlock()
		if reg.WasInterrupted() || next >= len(pending) {
			return task{}, false
		}
		t := pending[next]
		next++
		return t, true
	}

	workers := cfg.jobs
	if workers > len(pending) {
		workers = len(pending)
	}
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				t, ok := take()
				if !ok {
					return
				}
				processTask(t, total, cfg, reg, rep, &okCount, &failCount, &skipCount)
				if reg.WasInterrupted() {
					return
				}
			}
		}()
	}
	wg.Wait()
	if reg.WasInterrupted() {
		return finishInterrupted()
	}

	rep.printf("summary ok=%d failed=%d skipped=%d total=%d",
		okCount.Load(), failCount.Load(), skipCount.Load(), total)
	if failCount.Load() > 0 {
		return 1
	}
	return 0
}

func finishInterrupted() int {
	fmt.Fprintln(os.Stderr, "interrupted")
	return 130
}

func enumerate(cfg config, reg *procRegistry) ([]playlistEntry, bool, error) {
	cmd := exec.Command(cfg.ytDlp, "--flat-playlist", "-J", "--", cfg.playlist)
	var stdout, stderr syncBuffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := reg.Start(cmd); err != nil {
		if errors.Is(err, errInterrupted) {
			return nil, true, nil
		}
		return nil, false, fmt.Errorf("could not start yt-dlp: %v", err)
	}
	werr := reg.Wait(cmd)
	if reg.WasInterrupted() {
		return nil, true, nil
	}
	if werr != nil {
		line := firstNonEmptyLine(stderr.String())
		if line == "" {
			line = fmt.Sprintf("yt-dlp exited with status %d", exitCodeOf(werr))
		}
		return nil, false, fmt.Errorf("could not read playlist: %s", line)
	}
	var info rawPlaylist
	if err := json.Unmarshal([]byte(stdout.String()), &info); err != nil {
		return nil, false, fmt.Errorf("could not read playlist: invalid JSON")
	}
	if len(info.Entries) == 0 {
		return nil, false, fmt.Errorf("could not read playlist: empty playlist")
	}
	entries := make([]playlistEntry, 0, len(info.Entries))
	for i, e := range info.Entries {
		id := strings.TrimSpace(e.ID)
		if id == "" {
			return nil, false, fmt.Errorf("could not read playlist: empty entry")
		}
		entries = append(entries, playlistEntry{id: id, index: i + 1})
	}
	return entries, false, nil
}

func exitCodeOf(err error) int {
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return ee.ExitCode()
	}
	return 1
}

func listDestination(dest string) ([]string, error) {
	entries, err := os.ReadDir(dest)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		names = append(names, e.Name())
	}
	return names, nil
}

func hasPrefixFile(names []string, prefix string) bool {
	for _, n := range names {
		if strings.HasPrefix(n, prefix) {
			return true
		}
	}
	return false
}

var permanentPatterns = []string{
	"video unavailable",
	"private video",
	"members-only",
	"has been removed",
	"copyright",
	"sign in to confirm your age",
	"not available in your country",
	"requested format is not available",
}

func buildItemArgs(cfg config, t task) []string {
	template := fmt.Sprintf("%03d - %%(title)s.%%(ext)s", t.entry.index)
	args := []string{
		"--no-overwrites",
		"--newline",
		"--no-playlist",
		"-f", "bestaudio[ext=m4a]/bestaudio",
		"-P", cfg.dest,
		"-o", template,
	}
	args = append(args, "--", "https://www.youtube.com/watch?v="+t.entry.id)
	return args
}

func processTask(t task, total int, cfg config, reg *procRegistry, rep *reporter, okCount, failCount, skipCount *atomic.Int64) {
	if reg.WasInterrupted() {
		return
	}
	rep.printf("start %d/%d %s", t.pos, total, t.entry.id)
	start := time.Now()
	args := buildItemArgs(cfg, t)
	var lastOutput string
	var lastCode int

	for attempt := 1; attempt <= 3; attempt++ {
		if reg.WasInterrupted() {
			return
		}
		out, code, interrupted, startErr := runItem(cfg.ytDlp, args, reg)
		if interrupted {
			return
		}
		if startErr != nil {
			out = startErr.Error()
			code = 1
		}
		lastOutput = out
		lastCode = code

		if code == 0 {
			if strings.Contains(out, "has already been downloaded") ||
				strings.Contains(out, "has already been recorded in the archive") {
				skipCount.Add(1)
				rep.printf("skip  %d/%d %s", t.pos, total, t.entry.id)
				return
			}
			okCount.Add(1)
			rep.printf("done  %d/%d %s %.1fs", t.pos, total, t.entry.id, time.Since(start).Seconds())
			return
		}
		if reason, permanent := classifyPermanent(out); permanent {
			failCount.Add(1)
			rep.printf("fail  %d/%d %s %s", t.pos, total, t.entry.id, truncateRunes(reason, 200))
			return
		}
		if attempt < 3 {
			delay := time.Second
			if attempt == 2 {
				delay = 3 * time.Second
			}
			if !reg.Sleep(delay) {
				return
			}
		}
	}

	reason := firstNonEmptyLine(lastOutput)
	if reason == "" {
		reason = fmt.Sprintf("exit status %d", lastCode)
	}
	failCount.Add(1)
	rep.printf("fail  %d/%d %s %s", t.pos, total, t.entry.id, truncateRunes(reason, 200))
}

func classifyPermanent(output string) (string, bool) {
	lower := strings.ToLower(output)
	matched := false
	for _, p := range permanentPatterns {
		if strings.Contains(lower, p) {
			matched = true
			break
		}
	}
	if !matched {
		return "", false
	}
	for _, ln := range strings.Split(output, "\n") {
		ln = strings.TrimSpace(ln)
		if ln == "" {
			continue
		}
		ll := strings.ToLower(ln)
		for _, p := range permanentPatterns {
			if strings.Contains(ll, p) {
				return ln, true
			}
		}
	}
	return firstNonEmptyLine(output), true
}

func firstNonEmptyLine(s string) string {
	for _, ln := range strings.Split(s, "\n") {
		ln = strings.TrimSpace(ln)
		if ln != "" {
			return ln
		}
	}
	return ""
}

func truncateRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

func runItem(ytDlp string, args []string, reg *procRegistry) (string, int, bool, error) {
	cmd := exec.Command(ytDlp, args...)
	var out syncBuffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := reg.Start(cmd); err != nil {
		if errors.Is(err, errInterrupted) {
			return "", 0, true, nil
		}
		return "", 1, false, err
	}
	werr := reg.Wait(cmd)
	if reg.WasInterrupted() {
		return "", 0, true, nil
	}
	if werr == nil {
		return out.String(), 0, false, nil
	}
	var ee *exec.ExitError
	if errors.As(werr, &ee) {
		return out.String(), ee.ExitCode(), false, nil
	}
	return out.String(), 1, false, nil
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

var errInterrupted = errors.New("interrupted")

type procRegistry struct {
	mu          sync.Mutex
	interrupted bool
	procs       map[*os.Process]struct{}
	stop        chan struct{}
}

func newProcRegistry() *procRegistry {
	return &procRegistry{
		procs: make(map[*os.Process]struct{}),
		stop:  make(chan struct{}),
	}
}

func (r *procRegistry) WasInterrupted() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.interrupted
}

func (r *procRegistry) Interrupt() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.interrupted {
		r.interrupted = true
		close(r.stop)
	}
	for p := range r.procs {
		_ = syscall.Kill(-p.Pid, syscall.SIGKILL)
	}
}

func (r *procRegistry) Start(cmd *exec.Cmd) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.interrupted {
		return errInterrupted
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return err
	}
	r.procs[cmd.Process] = struct{}{}
	return nil
}

func (r *procRegistry) Wait(cmd *exec.Cmd) error {
	err := cmd.Wait()
	r.mu.Lock()
	delete(r.procs, cmd.Process)
	r.mu.Unlock()
	return err
}

func (r *procRegistry) Sleep(d time.Duration) bool {
	r.mu.Lock()
	stop := r.stop
	interrupted := r.interrupted
	r.mu.Unlock()
	if interrupted {
		return false
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-stop:
		return false
	case <-timer.C:
		return !r.WasInterrupted()
	}
}
