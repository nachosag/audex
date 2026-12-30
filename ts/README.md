# audex (Bun/TypeScript reference implementation)

CLI that downloads the audio of every entry of a YouTube playlist into a
destination directory. This is the readable reference implementation of
`odd/tasks/playlist-audio-downloader.md`; the Go implementation lives in `go/`.
The only external engine is `yt-dlp`.

## Build

```sh
cd ts
bun run build        # bun build --compile --outfile audex ./src/index.ts
./audex --help
```

Requires Bun 1.5+ (uses `Bun.which`, `import.meta.main`, `Bun.spawn` in tests,
`bun build --compile`). No dependencies to install.

## Usage

```sh
./audex [flags] <playlist-url> <dest-dir>
```

Flags:

- `-j, --jobs N` — max concurrent `yt-dlp` child processes (default `4`, `N >= 1`).
- `--limit N` — process only the first N playlist entries (default `0` = all).
- `--yt-dlp PATH` — path or name of the `yt-dlp` executable (default: `yt-dlp` from `PATH`).
- `-h, --help` — usage text to stdout, exit 0.

Example (run from `ts/`; `yt-dlp` must be on `PATH`, or pass `--yt-dlp /path/to/yt-dlp`):

```sh
./audex -j 4 \
  "https://www.youtube.com/playlist?list=PLEE2S2FTugSA&si=H4FFE2BzzfJ6v4OL" \
  /media/nachosag/C052-0E64/
```

**Quote the URL.** YouTube playlist URLs often carry `&si=...`; an unquoted `&` makes the shell
background the command and hand `audex` only part of the URL. The symptom is
`error: missing required arguments`.

More examples:

```sh
./audex --jobs 4 --limit 10 "https://www.youtube.com/playlist?list=PLEE2S2FTugSA&si=H4FFE2BzzfJ6v4OL" /media/nachosag/C052-0E64/
./audex --yt-dlp /path/to/yt-dlp "https://www.youtube.com/playlist?list=PLEE2S2FTugSA" /media/nachosag/C052-0E64/
./audex --help
```

Audio files are written directly into `<dest-dir>` as
`<NNN> - <title>.<ext>` (`NNN` is the 1-based playlist position, e.g. `007`).
No state file is ever created: to resume, drop the finished audio files back in
`<dest-dir>` — any existing file starting with `<NNN> - ` marks that entry as
already downloaded and it is skipped without spawning `yt-dlp`.

Stdout events:

```text
start <i>/<total> <id>
done  <i>/<total> <id> <seconds>s
skip  <i>/<total> <id>
fail  <i>/<total> <id> <reason>
summary ok=<n> failed=<n> skipped=<n> total=<n>
```

Exit codes: `0` success, `1` runtime error or any item failed, `2` usage error,
`130` interrupted (`SIGINT`/`SIGTERM`).

## Tests

```sh
cd ts
bun test
```

Tests drive the entrypoint (`bun src/index.ts`) through its public interface
with a fake `yt-dlp` created in a temp directory and injected with `--yt-dlp`.
The fake simulates enumeration JSON, per-item audio writes, "already
downloaded" output, permanent and transient failures, a long-running item that
spawns a grandchild for interruption tests, and overlap markers for concurrency.

## Map to the spec

- **S1** `parseArgs` / `main` in `src/index.ts`: flags, usage errors exit 2,
  runtime errors exit 1, `mkdir -p` for `dest-dir`, `yt-dlp` resolved with
  `Bun.which` (or `--yt-dlp` override).
- **S2** `enumeratePlaylist`: one
  `yt-dlp --flat-playlist -J -- <playlist-url>` call before any download;
  errors use the first stderr line.
- **S3** `worker` loop in `main`: one shared `pending` queue, at most `--jobs`
  workers, each takes the next item as soon as it finishes.
- **S4 / S7** `itemArgs` / `processItem`: `-f bestaudio[ext=m4a]/bestaudio`,
  no transcode, no ffmpeg, no temp files, one sequential download per item.
- **S5** `itemArgs`: `-o "<NNN> - %(title)s.%(ext)s"` with `NNN` zero-padded to
  3 digits from the playlist position.
- **S6** `listDestinationFiles` + pre-scan loop in `main`: existing
  `<NNN> - ` files cause `skip` without spawning; `--no-overwrites` stays in
  argv; no state file is read or written.
- **S8** `itemArgs`: exact per-item argv order, arguments passed as an array
  (no shell).
- **S9** `process.stdout` writes in `processItem` and `main`: exact event lines,
  seconds with one decimal, reason trimmed to 200 chars, final summary and exit
  code.
- **S10** `isPermanentFailure` / `failureReason` and the retry loop in
  `processItem`: exit 0 with "has already been downloaded"/"has already been
  recorded in the archive" is `skip`; permanent patterns fail immediately;
  transient failures retry after 1s then 3s (3 attempts total).
- **S11** `runProcess` spawns with `node:child_process` `detached: true` (each
  child is its own process group); `handleInterrupt` sends `SIGKILL` to the
  whole group (`process.kill(-pid, "SIGKILL")`), waits for exit, prints
  `interrupted` to stderr and exits 130 without a summary line.
- **S12** `test/cli.test.ts`: one test group per spec section using the fake
  `yt-dlp`; every test asserts exit code, exact stdout/stderr and that rejected
  runs write nothing.
