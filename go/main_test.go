package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

var binPath string

func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "audex-bin-")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	binPath = filepath.Join(dir, "audex")
	cmd := exec.Command("go", "build", "-o", binPath, ".")
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		fmt.Fprintln(os.Stderr, "build failed:", err)
		os.RemoveAll(dir)
		os.Exit(1)
	}
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}

const fakeScript = `#!/bin/sh
set -u
DIR="$FAKE_DIR"
LOG="$DIR/fake.log"
mkdir -p "$DIR"
if [ "${1:-}" = "--flat-playlist" ]; then
  printf 'enum\n' >> "$LOG"
  printf '%s\n' "$@" > "$DIR/enum_argv"
  if [ -f "$DIR/enum_stderr" ]; then cat "$DIR/enum_stderr" >&2; fi
  if [ -f "$DIR/enum_out" ]; then cat "$DIR/enum_out"; fi
  if [ -f "$DIR/enum_exit" ]; then exit "$(cat "$DIR/enum_exit")"; fi
  exit 0
fi
P=""
O=""
URL=""
prev=""
for a in "$@"; do
  case "$prev" in
    P) P="$a"; prev=""; continue ;;
    O) O="$a"; prev=""; continue ;;
  esac
  case "$a" in
    -P) prev=P ;;
    -o) prev=O ;;
    --) prev="" ;;
    http*) URL="$a" ;;
  esac
done
ID="${URL##*v=}"
printf 'item %s\n' "$ID" >> "$LOG"
printf '%s\n' "$@" > "$DIR/argv_$ID"
COUNT_FILE="$DIR/count_$ID"
n=0
if [ -f "$COUNT_FILE" ]; then n=$(cat "$COUNT_FILE"); fi
n=$((n + 1))
echo "$n" > "$COUNT_FILE"
LINE=""
if [ -f "$DIR/behavior_$ID" ]; then
  LINE=$(sed -n "${n}p" "$DIR/behavior_$ID" 2>/dev/null)
fi
if [ -z "$LINE" ]; then LINE="ok 0"; fi
MODE=$(printf '%s' "$LINE" | cut -d' ' -f1)
REST=$(printf '%s' "$LINE" | cut -d' ' -f2-)
case "$MODE" in
  ok)
    SLEEP="${REST:-0}"
    printf 'start %s\n' "$ID" >> "$LOG"
    sleep "$SLEEP"
    TITLE="Title $ID"
    FILENAME=$(printf '%s' "$O" | sed "s/%(title)s/$TITLE/g; s/%(ext)s/m4a/g")
    printf 'audio-%s\n' "$ID" > "$P/$FILENAME"
    printf '[download] 100%%\n'
    printf 'end %s\n' "$ID" >> "$LOG"
    exit 0
    ;;
  already)
    printf 'ERROR: [download] %s has already been downloaded\n' "$ID"
    exit 0
    ;;
  archive)
    printf 'ERROR: [youtube] %s: has already been recorded in the archive\n' "$ID"
    exit 0
    ;;
  perm)
    printf '%s\n' "$REST" >&2
    exit 1
    ;;
  trans)
    printf '%s\n' "$REST" >&2
    exit 1
    ;;
  long)
    sleep 60 &
    GC=$!
    echo "$GC" > "$DIR/grandchild_pid"
    echo "$$" > "$DIR/child_pid"
    printf 'start %s\n' "$ID" >> "$LOG"
    wait "$GC"
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
`

type fakeEnv struct {
	dir    string
	script string
}

func newFake(t *testing.T) *fakeEnv {
	t.Helper()
	dir := t.TempDir()
	f := &fakeEnv{dir: dir, script: filepath.Join(dir, "yt-dlp")}
	if err := os.WriteFile(f.script, []byte(fakeScript), 0o755); err != nil {
		t.Fatal(err)
	}
	return f
}

func (f *fakeEnv) setEnum(t *testing.T, ids ...string) {
	t.Helper()
	type entry struct {
		ID string `json:"id"`
	}
	entries := make([]entry, 0, len(ids))
	for _, id := range ids {
		entries = append(entries, entry{ID: id})
	}
	b, err := json.Marshal(map[string]any{"entries": entries})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.dir, "enum_out"), b, 0o644); err != nil {
		t.Fatal(err)
	}
}

func (f *fakeEnv) writeFile(t *testing.T, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(f.dir, name), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func (f *fakeEnv) setBehavior(t *testing.T, id string, lines ...string) {
	t.Helper()
	f.writeFile(t, "behavior_"+id, strings.Join(lines, "\n")+"\n")
}

func (f *fakeEnv) env() []string {
	return append(os.Environ(), "FAKE_DIR="+f.dir)
}

func (f *fakeEnv) run(t *testing.T, args ...string) (string, string, int) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binPath, args...)
	cmd.Env = f.env()
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if ctx.Err() == context.DeadlineExceeded {
		t.Fatalf("command timed out: %v", args)
	}
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			return stdout.String(), stderr.String(), ee.ExitCode()
		}
		t.Fatalf("run %v: %v", args, err)
	}
	return stdout.String(), stderr.String(), 0
}

func (f *fakeEnv) logLines(t *testing.T) []string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(f.dir, "fake.log"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	return splitLines(string(b))
}

func (f *fakeEnv) itemIDs(t *testing.T) []string {
	t.Helper()
	var ids []string
	for _, ln := range f.logLines(t) {
		if strings.HasPrefix(ln, "item ") {
			ids = append(ids, strings.TrimPrefix(ln, "item "))
		}
	}
	return ids
}

func (f *fakeEnv) enumInvocations(t *testing.T) int {
	t.Helper()
	n := 0
	for _, ln := range f.logLines(t) {
		if ln == "enum" {
			n++
		}
	}
	return n
}

func (f *fakeEnv) attempts(t *testing.T, id string) int {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(f.dir, "count_"+id))
	if errors.Is(err, os.ErrNotExist) {
		return 0
	}
	if err != nil {
		t.Fatal(err)
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func (f *fakeEnv) argv(t *testing.T, id string) []string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(f.dir, "argv_"+id))
	if err != nil {
		t.Fatal(err)
	}
	return splitLines(string(b))
}

func splitLines(s string) []string {
	s = strings.TrimSuffix(s, "\n")
	if s == "" {
		return nil
	}
	return strings.Split(s, "\n")
}

func assertEqual(t *testing.T, name, got, want string) {
	t.Helper()
	if got != want {
		t.Errorf("%s mismatch:\n got: %q\nwant: %q", name, got, want)
	}
}

func assertStdout(t *testing.T, got string, want []string) {
	t.Helper()
	gotLines := splitLines(got)
	if len(gotLines) != len(want) {
		t.Fatalf("stdout line count mismatch:\n got: %q\nwant: %q", got, want)
	}
	for i, w := range want {
		pat := regexp.QuoteMeta(w)
		pat = strings.ReplaceAll(pat, regexp.QuoteMeta("{S}"), `[0-9]+\.[0-9]s`)
		re := regexp.MustCompile("^" + pat + "$")
		if !re.MatchString(gotLines[i]) {
			t.Errorf("stdout line %d mismatch:\n got: %q\nwant: %q", i+1, gotLines[i], w)
		}
	}
}

func readDirNames(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

func TestS1HelpUsageAndErrors(t *testing.T) {
	t.Run("help", func(t *testing.T) {
		f := newFake(t)
		stdout, stderr, code := f.run(t, "-h")
		if code != 0 {
			t.Fatalf("exit code = %d, want 0", code)
		}
		if stdout != usageText {
			t.Errorf("stdout mismatch:\n got: %q\nwant: %q", stdout, usageText)
		}
		assertEqual(t, "stderr", stderr, "")
		if len(f.logLines(t)) != 0 {
			t.Errorf("fake yt-dlp was invoked on help: %v", f.logLines(t))
		}
	})

	t.Run("long help", func(t *testing.T) {
		f := newFake(t)
		stdout, stderr, code := f.run(t, "--help")
		if code != 0 {
			t.Fatalf("exit code = %d, want 0", code)
		}
		if stdout != usageText {
			t.Errorf("stdout mismatch")
		}
		assertEqual(t, "stderr", stderr, "")
	})

	t.Run("usage errors write nothing", func(t *testing.T) {
		cases := []struct {
			name string
			args []string
			want string
		}{
			{"missing args", nil, "error: missing required arguments\n"},
			{"one arg", []string{"https://www.youtube.com/playlist?list=x"}, "error: missing required arguments\n"},
			{"too many args", []string{"u", "d", "x"}, "error: too many arguments\n"},
			{"unknown flag", []string{"--bogus", "u", "d"}, "error: unknown flag: --bogus\n"},
			{"removed no-archive", []string{"--no-archive", "u", "d"}, "error: unknown flag: --no-archive\n"},
			{"jobs zero", []string{"--jobs", "0", "u", "d"}, "error: --jobs must be >= 1\n"},
			{"jobs bad", []string{"--jobs", "abc", "u", "d"}, "error: invalid value for --jobs: abc\n"},
			{"limit zero", []string{"--limit", "0", "u", "d"}, "error: --limit must be >= 1\n"},
			{"limit bad", []string{"--limit", "abc", "u", "d"}, "error: invalid value for --limit: abc\n"},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				f := newFake(t)
				dest := filepath.Join(t.TempDir(), "dest")
				args := append([]string{}, tc.args...)
				if tc.name == "missing args" || tc.name == "one arg" {
					// no dest substitution needed
				} else if tc.name == "too many args" {
					args = []string{"u", dest, "x"}
				} else {
					// replace trailing "u" and "d" with existing URL and temp dest
					for i := range args {
						if args[i] == "u" {
							args[i] = "https://www.youtube.com/playlist?list=x"
						}
						if args[i] == "d" {
							args[i] = dest
						}
					}
				}
				stdout, stderr, code := f.run(t, args...)
				if code != 2 {
					t.Errorf("exit code = %d, want 2", code)
				}
				assertEqual(t, "stdout", stdout, "")
				assertEqual(t, "stderr", stderr, tc.want)
				if _, err := os.Stat(dest); !os.IsNotExist(err) && tc.name != "too many args" {
					t.Errorf("dest was created on usage error")
				}
				if len(f.logLines(t)) != 0 {
					t.Errorf("fake yt-dlp invoked on usage error: %v", f.logLines(t))
				}
			})
		}
	})

	t.Run("yt-dlp not found", func(t *testing.T) {
		dir := t.TempDir()
		dest := filepath.Join(dir, "dest")
		missing := filepath.Join(dir, "no-such-yt-dlp")
		cmd := exec.Command(binPath, "--yt-dlp", missing, "https://www.youtube.com/playlist?list=x", dest)
		var stdout, stderr bytes.Buffer
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
		err := cmd.Run()
		var ee *exec.ExitError
		if !errors.As(err, &ee) || ee.ExitCode() != 1 {
			t.Fatalf("exit = %v, want 1", err)
		}
		assertEqual(t, "stdout", stdout.String(), "")
		assertEqual(t, "stderr", stderr.String(), "error: yt-dlp not found: "+missing+"\n")
		if _, err := os.Stat(dest); !os.IsNotExist(err) {
			t.Errorf("dest was created when yt-dlp was not found")
		}
	})

	t.Run("dest not creatable", func(t *testing.T) {
		f := newFake(t)
		dir := t.TempDir()
		blocker := filepath.Join(dir, "blocker")
		if err := os.WriteFile(blocker, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		dest := filepath.Join(blocker, "dest")
		stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "https://www.youtube.com/playlist?list=x", dest)
		if code != 1 {
			t.Errorf("exit code = %d, want 1", code)
		}
		assertEqual(t, "stdout", stdout, "")
		if !strings.HasPrefix(stderr, "error: could not create destination: ") || !strings.HasSuffix(stderr, "\n") {
			t.Errorf("stderr = %q, want prefix error: could not create destination: ", stderr)
		}
		if len(f.logLines(t)) != 0 {
			t.Errorf("fake yt-dlp invoked when dest not creatable: %v", f.logLines(t))
		}
	})
}

func TestS2Enumeration(t *testing.T) {
	t.Run("called exactly once in order", func(t *testing.T) {
		f := newFake(t)
		f.setEnum(t, "a", "b", "c")
		dest := filepath.Join(t.TempDir(), "dest")
		stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "-j", "1", "https://www.youtube.com/playlist?list=PL1", dest)
		if code != 0 {
			t.Fatalf("exit code = %d, want 0; stderr=%q stdout=%q", code, stderr, stdout)
		}
		assertEqual(t, "stderr", stderr, "")
		if n := f.enumInvocations(t); n != 1 {
			t.Errorf("enumeration invocations = %d, want 1", n)
		}
		enumArgv, err := os.ReadFile(filepath.Join(f.dir, "enum_argv"))
		if err != nil {
			t.Fatal(err)
		}
		got := splitLines(string(enumArgv))
		want := []string{"--flat-playlist", "-J", "--", "https://www.youtube.com/playlist?list=PL1"}
		if strings.Join(got, "\x00") != strings.Join(want, "\x00") {
			t.Errorf("enum argv = %q, want %q", got, want)
		}
		// Entries are processed in playlist order with 1-based i.
		assertStdout(t, stdout, []string{
			"start 1/3 a",
			"done  1/3 a {S}",
			"start 2/3 b",
			"done  2/3 b {S}",
			"start 3/3 c",
			"done  3/3 c {S}",
			"summary ok=3 failed=0 skipped=0 total=3",
		})
	})

	t.Run("empty playlist error", func(t *testing.T) {
		f := newFake(t)
		f.setEnum(t)
		dest := filepath.Join(t.TempDir(), "dest")
		stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "u", dest)
		if code != 1 {
			t.Errorf("exit code = %d, want 1", code)
		}
		assertEqual(t, "stdout", stdout, "")
		assertEqual(t, "stderr", stderr, "error: could not read playlist: empty playlist\n")
		if n := len(f.itemIDs(t)); n != 0 {
			t.Errorf("spawned %d items on empty playlist", n)
		}
	})

	t.Run("non-zero enumeration uses first stderr line", func(t *testing.T) {
		f := newFake(t)
		f.writeFile(t, "enum_exit", "1\n")
		f.writeFile(t, "enum_stderr", "first error line\nsecond line\n")
		dest := filepath.Join(t.TempDir(), "dest")
		stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "u", dest)
		if code != 1 {
			t.Errorf("exit code = %d, want 1", code)
		}
		assertEqual(t, "stdout", stdout, "")
		assertEqual(t, "stderr", stderr, "error: could not read playlist: first error line\n")
	})

	t.Run("unparseable JSON error", func(t *testing.T) {
		f := newFake(t)
		f.writeFile(t, "enum_out", "not json")
		dest := filepath.Join(t.TempDir(), "dest")
		stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "u", dest)
		if code != 1 {
			t.Errorf("exit code = %d, want 1", code)
		}
		assertEqual(t, "stdout", stdout, "")
		assertEqual(t, "stderr", stderr, "error: could not read playlist: invalid JSON\n")
	})
}

func TestS3Concurrency(t *testing.T) {
	f := newFake(t)
	f.setEnum(t, "i1", "i2", "i3", "i4")
	f.setBehavior(t, "i1", "ok 0.8")
	f.setBehavior(t, "i2", "ok 0.2")
	f.setBehavior(t, "i3", "ok 0.2")
	f.setBehavior(t, "i4", "ok 0.2")
	dest := filepath.Join(t.TempDir(), "dest")
	stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "-j", "2", "https://www.youtube.com/playlist?list=PL1", dest)
	if code != 0 {
		t.Fatalf("exit code = %d, want 0; stdout=%q stderr=%q", code, stdout, stderr)
	}
	assertEqual(t, "stderr", stderr, "")
	active, maxActive := 0, 0
	var events []string
	for _, ln := range f.logLines(t) {
		if strings.HasPrefix(ln, "start ") || strings.HasPrefix(ln, "end ") {
			events = append(events, ln)
			if strings.HasPrefix(ln, "start ") {
				active++
				if active > maxActive {
					maxActive = active
				}
			} else {
				active--
			}
		}
	}
	if active != 0 {
		t.Errorf("unbalanced start/end events: active=%d events=%v", active, events)
	}
	if maxActive != 2 {
		t.Errorf("max observed concurrency = %d, want 2; events=%v", maxActive, events)
	}
	// Dynamic queue: a later item must start while the long first item is still running.
	startI3, endI1 := -1, -1
	for i, ln := range events {
		if ln == "start i3" && startI3 == -1 {
			startI3 = i
		}
		if ln == "end i1" && endI1 == -1 {
			endI1 = i
		}
	}
	if startI3 == -1 || endI1 == -1 || startI3 > endI1 {
		t.Errorf("later item did not start while first item was live: events=%v", events)
	}
	if !strings.Contains(stdout, "summary ok=4 failed=0 skipped=0 total=4\n") {
		t.Errorf("stdout missing summary: %q", stdout)
	}
}

func TestS5NamingAndLimit(t *testing.T) {
	t.Run("zero padded playlist indices and limit", func(t *testing.T) {
		f := newFake(t)
		ids := make([]string, 12)
		for i := range ids {
			ids[i] = fmt.Sprintf("id%02d", i+1)
		}
		f.setEnum(t, ids...)
		dest := filepath.Join(t.TempDir(), "dest")
		stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "--limit", "10", "-j", "1", "u", dest)
		if code != 0 {
			t.Fatalf("exit code = %d, want 0; stderr=%q", code, stderr)
		}
		assertEqual(t, "stderr", stderr, "")
		names := readDirNames(t, dest)
		sortStrings(names)
		want := make([]string, 0, 10)
		for i := 1; i <= 10; i++ {
			want = append(want, fmt.Sprintf("%03d - Title id%02d.m4a", i, i))
		}
		if strings.Join(names, "\n") != strings.Join(want, "\n") {
			t.Errorf("dest files = %q, want %q", names, want)
		}
		if !strings.Contains(stdout, "summary ok=10 failed=0 skipped=0 total=10\n") {
			t.Errorf("summary mismatch: %q", stdout)
		}
	})

	t.Run("indices unchanged by pre-existing skip", func(t *testing.T) {
		f := newFake(t)
		f.setEnum(t, "a", "b")
		dest := filepath.Join(t.TempDir(), "dest")
		if err := os.MkdirAll(dest, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dest, "001 - Already.m4a"), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "u", dest)
		if code != 0 {
			t.Fatalf("exit code = %d, want 0; stderr=%q", code, stderr)
		}
		assertStdout(t, stdout, []string{
			"skip  1/2 a",
			"start 2/2 b",
			"done  2/2 b {S}",
			"summary ok=1 failed=0 skipped=1 total=2",
		})
		names := readDirNames(t, dest)
		sortStrings(names)
		want := []string{"001 - Already.m4a", "002 - Title b.m4a"}
		if strings.Join(names, "\n") != strings.Join(want, "\n") {
			t.Errorf("dest files = %q, want %q", names, want)
		}
	})
}

func TestS6ResumeFromFiles(t *testing.T) {
	t.Run("existing index prefix skips with zero spawns", func(t *testing.T) {
		f := newFake(t)
		f.setEnum(t, "a", "b")
		dest := filepath.Join(t.TempDir(), "dest")
		if err := os.MkdirAll(dest, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dest, "001 - Whatever.m4a"), []byte("old"), 0o644); err != nil {
			t.Fatal(err)
		}
		stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "u", dest)
		if code != 0 {
			t.Fatalf("exit code = %d, want 0; stderr=%q", code, stderr)
		}
		assertEqual(t, "stderr", stderr, "")
		if got := f.itemIDs(t); strings.Join(got, ",") != "b" {
			t.Errorf("spawned items = %v, want only b (no child for a)", got)
		}
		if f.attempts(t, "a") != 0 {
			t.Errorf("attempts(a) = %d, want 0", f.attempts(t, "a"))
		}
		assertStdout(t, stdout, []string{
			"skip  1/2 a",
			"start 2/2 b",
			"done  2/2 b {S}",
			"summary ok=1 failed=0 skipped=1 total=2",
		})
	})

	t.Run("all pre-existing spawns nothing", func(t *testing.T) {
		f := newFake(t)
		f.setEnum(t, "a", "b")
		dest := filepath.Join(t.TempDir(), "dest")
		if err := os.MkdirAll(dest, 0o755); err != nil {
			t.Fatal(err)
		}
		for _, n := range []string{"001 - One.m4a", "002 - Two.opus"} {
			if err := os.WriteFile(filepath.Join(dest, n), []byte("x"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "u", dest)
		if code != 0 {
			t.Fatalf("exit code = %d, want 0; stderr=%q", code, stderr)
		}
		assertEqual(t, "stderr", stderr, "")
		if got := f.itemIDs(t); len(got) != 0 {
			t.Errorf("spawned items = %v, want none", got)
		}
		assertStdout(t, stdout, []string{
			"skip  1/2 a",
			"skip  2/2 b",
			"summary ok=0 failed=0 skipped=2 total=2",
		})
	})

	t.Run("full run leaves only audio files", func(t *testing.T) {
		f := newFake(t)
		f.setEnum(t, "a", "b")
		dest := filepath.Join(t.TempDir(), "dest")
		stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "-j", "2", "u", dest)
		if code != 0 {
			t.Fatalf("exit code = %d, want 0; stdout=%q stderr=%q", code, stdout, stderr)
		}
		assertEqual(t, "stderr", stderr, "")
		names := readDirNames(t, dest)
		sortStrings(names)
		want := []string{"001 - Title a.m4a", "002 - Title b.m4a"}
		if strings.Join(names, "\n") != strings.Join(want, "\n") {
			t.Errorf("dest files = %q, want %q", names, want)
		}
		for _, n := range names {
			if strings.HasSuffix(n, ".txt") || strings.HasPrefix(n, ".") {
				t.Errorf("unexpected state file in dest: %q", n)
			}
		}
	})
}

func TestS8ArgvAndS4S7(t *testing.T) {
	f := newFake(t)
	f.setEnum(t, "abc123")
	dest := filepath.Join(t.TempDir(), "dest")
	_, stderr, code := f.run(t, "--yt-dlp", f.script, "-j", "1", "u", dest)
	if code != 0 {
		t.Fatalf("exit code = %d, want 0; stderr=%q", code, stderr)
	}
	got := f.argv(t, "abc123")
	want := []string{
		"--no-overwrites",
		"--newline",
		"--no-playlist",
		"-f",
		"bestaudio[ext=m4a]/bestaudio",
		"-P",
		dest,
		"-o",
		"001 - %(title)s.%(ext)s",
		"--",
		"https://www.youtube.com/watch?v=abc123",
	}
	if strings.Join(got, "\x00") != strings.Join(want, "\x00") {
		t.Errorf("item argv mismatch:\n got: %q\nwant: %q", got, want)
	}
	for _, a := range got {
		switch a {
		case "-x", "--extract-audio", "--audio-format", "--recode-video",
			"--merge-output-format", "--remux-video", "--download-archive",
			"--concurrent-fragments", "--no-archive":
			t.Errorf("forbidden flag present: %s", a)
		}
	}
}

func TestS9OutputAndExit(t *testing.T) {
	t.Run("success", func(t *testing.T) {
		f := newFake(t)
		f.setEnum(t, "a", "b")
		dest := filepath.Join(t.TempDir(), "dest")
		stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "-j", "1", "u", dest)
		if code != 0 {
			t.Errorf("exit code = %d, want 0", code)
		}
		assertEqual(t, "stderr", stderr, "")
		assertStdout(t, stdout, []string{
			"start 1/2 a",
			"done  1/2 a {S}",
			"start 2/2 b",
			"done  2/2 b {S}",
			"summary ok=2 failed=0 skipped=0 total=2",
		})
		if strings.Contains(stdout, "[download]") {
			t.Errorf("yt-dlp progress leaked to stdout: %q", stdout)
		}
	})

	t.Run("mixed skip fail summary exit 1", func(t *testing.T) {
		f := newFake(t)
		f.setEnum(t, "a", "b", "c", "d")
		f.setBehavior(t, "a", "ok 0")
		f.setBehavior(t, "b", "already")
		f.setBehavior(t, "c", "archive")
		f.setBehavior(t, "d", "perm ERROR: Private video")
		dest := filepath.Join(t.TempDir(), "dest")
		stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "-j", "1", "u", dest)
		if code != 1 {
			t.Errorf("exit code = %d, want 1", code)
		}
		assertEqual(t, "stderr", stderr, "")
		assertStdout(t, stdout, []string{
			"start 1/4 a",
			"done  1/4 a {S}",
			"start 2/4 b",
			"skip  2/4 b",
			"start 3/4 c",
			"skip  3/4 c",
			"start 4/4 d",
			"fail  4/4 d ERROR: Private video",
			"summary ok=1 failed=1 skipped=2 total=4",
		})
	})
}

func TestS10Retries(t *testing.T) {
	t.Run("permanent failure not retried", func(t *testing.T) {
		f := newFake(t)
		f.setEnum(t, "a")
		f.setBehavior(t, "a", "perm ERROR: Video unavailable")
		dest := filepath.Join(t.TempDir(), "dest")
		stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "-j", "1", "u", dest)
		if code != 1 {
			t.Errorf("exit code = %d, want 1", code)
		}
		assertEqual(t, "stderr", stderr, "")
		if got := f.attempts(t, "a"); got != 1 {
			t.Errorf("attempts = %d, want 1", got)
		}
		assertStdout(t, stdout, []string{
			"start 1/1 a",
			"fail  1/1 a ERROR: Video unavailable",
			"summary ok=0 failed=1 skipped=0 total=1",
		})
	})

	t.Run("transient succeeds on attempt 2", func(t *testing.T) {
		f := newFake(t)
		f.setEnum(t, "a")
		f.setBehavior(t, "a", "trans ERROR: temporary network failure", "ok 0")
		dest := filepath.Join(t.TempDir(), "dest")
		start := time.Now()
		stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "-j", "1", "u", dest)
		elapsed := time.Since(start)
		if code != 0 {
			t.Errorf("exit code = %d, want 0; stdout=%q stderr=%q", code, stdout, stderr)
		}
		assertEqual(t, "stderr", stderr, "")
		if got := f.attempts(t, "a"); got != 2 {
			t.Errorf("attempts = %d, want 2", got)
		}
		if elapsed < 900*time.Millisecond {
			t.Errorf("elapsed = %v, want >= 1s retry delay", elapsed)
		}
		assertStdout(t, stdout, []string{
			"start 1/1 a",
			"done  1/1 a {S}",
			"summary ok=1 failed=0 skipped=0 total=1",
		})
	})

	t.Run("persistent transient retried exactly twice", func(t *testing.T) {
		f := newFake(t)
		f.setEnum(t, "a")
		f.setBehavior(t, "a",
			"trans ERROR: temporary failure 1",
			"trans ERROR: temporary failure 2",
			"trans ERROR: temporary failure 3",
		)
		dest := filepath.Join(t.TempDir(), "dest")
		start := time.Now()
		stdout, stderr, code := f.run(t, "--yt-dlp", f.script, "-j", "1", "u", dest)
		elapsed := time.Since(start)
		if code != 1 {
			t.Errorf("exit code = %d, want 1", code)
		}
		assertEqual(t, "stderr", stderr, "")
		if got := f.attempts(t, "a"); got != 3 {
			t.Errorf("attempts = %d, want 3", got)
		}
		if elapsed < 3900*time.Millisecond {
			t.Errorf("elapsed = %v, want >= 4s (1s+3s delays)", elapsed)
		}
		assertStdout(t, stdout, []string{
			"start 1/1 a",
			"fail  1/1 a ERROR: temporary failure 3",
			"summary ok=0 failed=1 skipped=0 total=1",
		})
	})
}

func waitForPidFile(t *testing.T, path string, timeout time.Duration) int {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		b, err := os.ReadFile(path)
		if err == nil {
			s := strings.TrimSpace(string(b))
			if s != "" {
				pid, err := strconv.Atoi(s)
				if err == nil {
					return pid
				}
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for pid file %s", path)
	return 0
}

func waitProcGone(pid int, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(fmt.Sprintf("/proc/%d", pid)); os.IsNotExist(err) {
			return true
		}
		time.Sleep(10 * time.Millisecond)
	}
	return false
}

func TestS11Interruption(t *testing.T) {
	for _, tc := range []struct {
		name string
		sig  os.Signal
	}{
		{"SIGINT", os.Interrupt},
		{"SIGTERM", syscall.SIGTERM},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFake(t)
			f.setEnum(t, "a", "b")
			f.setBehavior(t, "a", "long")
			f.setBehavior(t, "b", "ok 0")
			dest := filepath.Join(t.TempDir(), "dest")
			cmd := exec.Command(binPath, "--yt-dlp", f.script, "-j", "1", "u", dest)
			cmd.Env = f.env()
			var stdout, stderr bytes.Buffer
			cmd.Stdout = &stdout
			cmd.Stderr = &stderr
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			waitCh := make(chan error, 1)
			go func() { waitCh <- cmd.Wait() }()

			grandchildPID := waitForPidFile(t, filepath.Join(f.dir, "grandchild_pid"), 5*time.Second)
			childPID := waitForPidFile(t, filepath.Join(f.dir, "child_pid"), 5*time.Second)
			if err := cmd.Process.Signal(tc.sig); err != nil {
				t.Fatal(err)
			}
			select {
			case <-waitCh:
			case <-time.After(5 * time.Second):
				_ = cmd.Process.Kill()
				t.Fatal("CLI did not exit after signal")
			}
			code := cmd.ProcessState.ExitCode()
			if code != 130 {
				t.Errorf("exit code = %d, want 130", code)
			}
			assertEqual(t, "stderr", stderr.String(), "interrupted\n")
			if strings.Contains(stdout.String(), "summary") {
				t.Errorf("stdout contains summary after interrupt: %q", stdout.String())
			}
			if strings.Contains(stdout.String(), "done") || strings.Contains(stdout.String(), "fail") {
				t.Errorf("stdout contains terminal event after interrupt: %q", stdout.String())
			}
			if got := f.itemIDs(t); !(len(got) == 1 && got[0] == "a") {
				t.Errorf("spawned items = %v, want only a", got)
			}
			if !waitProcGone(childPID, 2*time.Second) {
				t.Errorf("child process %d still alive", childPID)
			}
			if !waitProcGone(grandchildPID, 2*time.Second) {
				t.Errorf("grandchild process %d still alive", grandchildPID)
			}
		})
	}
}

func sortStrings(s []string) {
	for i := 1; i < len(s); i++ {
		for j := i; j > 0 && s[j] < s[j-1]; j-- {
			s[j], s[j-1] = s[j-1], s[j]
		}
	}
}
