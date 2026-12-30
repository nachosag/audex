# audex (Go)

Downloads the audio of every item of a YouTube playlist into a destination directory.
Engine: the project's mise-pinned `yt-dlp` (`pipx:yt-dlp = 2026.12.12` in `../mise.toml`).
No reimplementation of YouTube's client; no ffmpeg, no remux, no archive/state file.

## Build

```sh
cd go && go build -o audex .
```

Produces one static binary, `go/audex`.

## Run

In this project `yt-dlp` comes from mise, so either run through `mise exec`:

```sh
cd go
mise exec -- ./audex https://www.youtube.com/playlist?list=PLEE2S2FTugSA /media/nachosag/C052-0E64/
```

or activate the mise environment first (`mise activate` / `eval "$(mise env -s bash)"`) and run `./audex ...` directly.
`audex` resolves `yt-dlp` from `PATH` by default; `--yt-dlp PATH` overrides it.

## Usage

```
audex [flags] <playlist-url> <dest-dir>

Flags:
  -j, --jobs N     max concurrent yt-dlp child processes (default 4)
      --limit N    process only the first N playlist entries (default 0 = all)
      --yt-dlp PATH path or name of the yt-dlp executable (default yt-dlp)
  -h, --help       show this help
```

Audio files are written directly into `dest-dir` as `<NNN> - <title>.<ext>` (yt-dlp's native container, no transcode).
Resume is file-based: entries whose `<NNN> - ` prefix already exists in `dest-dir` are reported as `skip`
without spawning a child, and yt-dlp runs with `--no-overwrites`. No state or archive file is ever created.

Progress lines go to stdout (`start`, `done`, `skip`, `fail`, then `summary`); `yt-dlp`'s own output is never forwarded.
Exit codes: `0` all processed without failures, `1` runtime error or at least one failed item, `2` usage error,
`130` interrupted by SIGINT/SIGTERM.

## Tests

```sh
cd go && go test ./...
```

Tests drive the built binary through its public interface with a fake `yt-dlp` injected via `--yt-dlp`.
