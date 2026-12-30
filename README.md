# audex

CLI that downloads the audio of every item of a YouTube playlist into a destination directory.

```sh
audex [flags] <playlist-url> <dest-dir>
```

Example (run from the repo root; `yt-dlp` comes from mise in this project):

```sh
cd go && mise exec -- ./audex "https://www.youtube.com/playlist?list=PLEE2S2FTugSA&si=H4FFE2BzzfJ6v4OL" /media/nachosag/C052-0E64/
```

**Quote the URL.** YouTube playlist URLs often carry `&si=...`; an unquoted `&` makes the shell
background the command and hand `audex` only part of the URL. The symptom is
`error: missing required arguments`.

Instead of the `mise exec --` wrapper you can activate mise once
(`eval "$(mise env -s bash)"` or `mise activate`) and then run `cd go && ./audex "..." /path/` directly.
The examples below assume that activated environment (prefix with `mise exec --` otherwise):

```sh
./audex --jobs 4 --limit 10 "https://www.youtube.com/playlist?list=PLEE2S2FTugSA&si=H4FFE2BzzfJ6v4OL" /media/nachosag/C052-0E64/
./audex --yt-dlp /path/to/yt-dlp "https://www.youtube.com/playlist?list=PLEE2S2FTugSA" /media/nachosag/C052-0E64/
./audex --help
```

## Requirements

- `yt-dlp` on `PATH`. This project pins it in `mise.toml` as `pipx:yt-dlp`, so run through
  `mise exec --` or an activated mise environment. Override the executable with `--yt-dlp PATH`.
- No `ffmpeg` needed: audio only, no transcoding.

## Usage

```
Usage: audex [flags] <playlist-url> <dest-dir>

Download the audio of every item of a YouTube playlist into dest-dir.

Flags:
  -j, --jobs N     max concurrent yt-dlp child processes (default 4)
      --limit N    process only the first N playlist entries (default 0 = all)
      --yt-dlp PATH path or name of the yt-dlp executable (default yt-dlp)
  -h, --help       show this help
```

Exit codes:

- `0` — all processed without failures (or `--help`).
- `1` — runtime error, or at least one item failed.
- `2` — usage error (missing arguments, unknown flag, bad numeric value).
- `130` — interrupted by `SIGINT`/`SIGTERM`.

## Behavior

- One enumeration pass of the playlist before any download.
- Bounded parallel workers (`--jobs`, default `4`) pulling from one shared queue; at most
  `--jobs` child processes alive at once.
- Audio only in yt-dlp's native container (no transcode, no remux, no ffmpeg).
- One sequential write per item directly into `dest-dir`, named `<NNN> - <title>.<ext>`
  where `<NNN>` is the 1-based playlist position.
- No temp or state files: resume skips entries whose `<NNN> - ` file is already present in
  `dest-dir`, without spawning `yt-dlp`.
- `Ctrl-C` (`SIGINT`/`SIGTERM`) stops new work, kills the whole process tree of every live
  `yt-dlp` child (`SIGKILL` to each child's process group), prints `interrupted` to stderr and
  exits `130`.

## Tasks

Run from the repo root with `mise run <task>`:

- `build` / `build:go` / `build:ts` — build both or one implementation (`go/audex`, `ts/audex`).
- `test` / `test:go` / `test:ts` — run both or one test suite.
- `lint` / `lint:go` / `lint:ts` — Go `go vet` + `gofmt -l` check; TS `bun lint` (`ts/src`, `ts/test`, `bench/*.ts`).
- `fmt` / `fmt:go` / `fmt:ts` — format Go (`gofmt -w`) and TS (`bun fmt` on `ts/` TS files only); writes files.
- `type:ts` — type-check TS with `bun check`.
- `check` — lint + type check + tests.
- `bench` — pass-through to `bench/run.ts` (`run|sweep|real|report`).
- `bench:sweep` — full deterministic sweep.
- `bench:real` — real playlist rounds (limit 10, jobs 4, 5 rounds).
- `bench:report` — print the latest benchmark report.
- `bench:all` — deterministic sweep then real rounds, sequentially (~10 min).

## Layout

- `go/` — Go implementation, the one to use.
  - Build: `cd go && go build -o audex .`
  - Test: `go test ./...`
- `ts/` — Bun/TypeScript reference implementation of the same contract, for reading.
  - Build: `cd ts && bun run build`
  - Test: `bun test`
- `bench/` — Go vs Bun comparison harness, see `bench/README.md`, results in `bench/results/`.
  Tasks: `mise run bench:sweep` / `bench:real` / `bench:report`.

See `go/README.md`, `ts/README.md` and `odd/tasks/playlist-audio-downloader.md` for details and
the full spec.
