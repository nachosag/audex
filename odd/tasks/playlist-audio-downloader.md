# audex (playlist-audio-downloader)

CLI that downloads the audio of every item of a YouTube playlist into a destination directory.
Two independent implementations of the same contract: `go/` (the one the user runs) and `ts/` (Bun/TypeScript, for reading).
Engine: `yt-dlp`, pinned for this project in `mise.toml` (`pipx:yt-dlp = 2026.12.12`). No reimplementation of YouTube's client.

## Specs

### S1 — Invocation contract
`audex [flags] <playlist-url> <dest-dir>`

Flags:
- `-j, --jobs N` — max concurrent `yt-dlp` child processes. Default `4`. `N >= 1`.
- `--limit N` — process only the first N playlist entries. Default `0` = all. `N >= 1` when given.
- `--yt-dlp PATH` — path or name of the `yt-dlp` executable. Default `yt-dlp` (resolved via PATH lookup).
- `-h, --help` — usage text to stdout, exit 0.

Errors:
- Usage errors (missing args, unknown flag, bad numeric value): `error: <message>` to stderr, exit **2**.
- Runtime errors (enumeration failed, yt-dlp not found, dest not creatable): `error: <message>` to stderr, exit **1**.
- `dest-dir` is created (`mkdir -p`) when missing; if it cannot be created, runtime error.

Reference inputs, verbatim from the user:
- playlist: `https://www.youtube.com/playlist?list=PLEE2S2FTugSA`
- destination: `/media/nachosag/C052-0E64/`

### S2 — Single enumeration pass
The playlist is enumerated **once**, before any download:
`<yt-dlp> --flat-playlist -J -- <playlist-url>`
Parse stdout JSON: entries in order, each contributing `id`; total = number of entries.
Empty entries / non-zero exit / unparseable JSON → runtime error `error: could not read playlist: <first stderr line>`.
Entry URL used for downloads: `https://www.youtube.com/watch?v=<id>`.

### S3 — Bounded parallel workers, dynamic queue
The pending items form one shared queue. At most `--jobs` child processes are alive at any instant
(never `jobs+1`). A worker takes the next pending item as soon as it becomes free (no static partitioning:
durations differ). Items are independent; one item's failure never stops the others.

### S4 — Audio only, no transcode, no ffmpeg
Per-item format selection: `-f bestaudio[ext=m4a]/bestaudio`.
Never pass `-x`, `--extract-audio`, `--audio-format`, `--recode-video`, `--merge-output-format`, `--remux-video`
or any post-processing flag: the native container is kept (`.m4a` for AAC, `.opus`/`.webm` when that is all
YouTube offers). `ffmpeg` is not used at all.

### S5 — Naming and output location
Every audio file lands directly in `dest-dir` (no temp directory, no cross-filesystem copy).
Per-item `-o` template: `<NNN> - %(title)s.%(ext)s`, where `NNN` is the 1-based position in the enumeration,
zero-padded to 3 digits (e.g. `007`). The position is the **playlist** position, unaffected by `--limit`.
Title sanitization and container choice are yt-dlp's.

### S6 — No archive file; resume from existing audio files
**No state file of any kind is ever created.** `--download-archive` is never passed and no `.txt` is read or written;
the only files the tool leaves in `dest-dir` are the audio files.
Resume works from the files themselves: before spawning a child, the CLI lists `dest-dir` and, if any file name starts
with the item's zero-padded index prefix `<NNN> - `, reports that item as `skip` **without spawning a child**.
For everything it does spawn, `--no-overwrites` (S8) makes yt-dlp skip an already-present final file on its own.

### S7 — Single sequential write per item
One HTTP stream → one file, written by yt-dlp itself, in large sequential chunks. No temp file, no second pass,
no remux. Sequential fragments (default yt-dlp behaviour; no `--concurrent-fragments` override).

### S8 — Per-item argv
Exactly these arguments, in this order, with no shell interpolation:
```
<yt-dlp> --no-overwrites --newline --no-playlist -f bestaudio[ext=m4a]/bestaudio
         -P <dest-dir> -o <NNN> - %(title)s.%(ext)s
         -- <entry-url>
```

### S9 — Progress and final output (stdout)
Exact line shapes, one per event, flushed as they happen:
```
start <i>/<total> <id>
done  <i>/<total> <id> <seconds>s
skip  <i>/<total> <id>
fail  <i>/<total> <id> <reason>
summary ok=<n> failed=<n> skipped=<n> total=<n>
```
`<i>` is the 1-based sequential counter of items being processed, `<total>` the number of items after `--limit`.
`<seconds>` has one decimal. `<reason>` is the first non-empty line of the child's output that carries the failure,
single line, truncated to 200 characters.
yt-dlp's own progress output is never forwarded. After `summary`: exit 0 when `failed=0`, exit **1** when `failed>0`.
`skip` (archive hit) counts as not failed.

### S10 — Retries and classification
Combined child output is classified:
- exit 0 and output contains `has already been downloaded` or `has already been recorded in the archive` → `skip`.
- exit 0 otherwise → `done`.
- non-zero exit and output matches (case-insensitive) any of `video unavailable`, `private video`, `members-only`,
  `has been removed`, `copyright`, `sign in to confirm your age`, `not available in your country`,
  `requested format is not available` → permanent: `fail` immediately, no retry.
- non-zero exit otherwise → transient: retry the same item, up to 2 retries (3 attempts total) with 1s then 3s
  delay between attempts. Each attempt kills nothing else; the worker stays on that item while retrying.

### S11 — Interruption
SIGINT/SIGTERM: stop taking new items, send SIGKILL to the whole process group of every live child
(each child runs in its own process group, so no grandchild survives), wait for them to exit,
print `interrupted` to stderr, exit **130**. No `summary` line, no orphan `yt-dlp` process left behind.

### S12 — Tests (both implementations)
Test through the public interface (the built binary / entrypoint), never internal state, with a **fake yt-dlp**
executable created in a temp dir by the test and injected with `--yt-dlp`. The fake covers: enumeration JSON,
per-item success writing a file into `-P`, archive-hit output, permanent failure, transient failure that succeeds
on attempt 2, a long-running item that also spawns a grandchild (for S11), and overlap markers to observe
concurrency. Each test asserts every observable effect of the rule it covers: exit code, exact stdout lines,
exact stderr, and that a rejected run writes nothing. Required cases: S1 (usage exit 2, help exit 0, bad flag),
S2 (enumeration called exactly once, empty playlist error), S3 (observed max concurrency == jobs, never exceeds),
S5 (zero-padded index, `--limit` keeps playlist indices), S6 (existing audio file for that index prefix → `skip` with no child spawned; a full run leaves no file other than the audio files, no `.txt`),
S9 (line shapes + summary + exit codes), S10 (permanent not retried, transient retried exactly twice),
S11 (no orphan process left).

## Tasks

- T1 | S1–S12 | route: gentle-ai-worker (Go) | commit: 0496c6a
- T2 | S1–S12 | route: gentle-ai-worker (Bun/TypeScript) | commit: 0496c6a

Repo: https://github.com/nachosag/audex (public, `main` = 0496c6a). `nachosag/music-downloader-cli` deleted.
Live check: `./audex --limit 1 --jobs 1 <playlist> /tmp/audex-smoke` → `start/done/summary ok=1 failed=0 skipped=0 total=1`, exit 0, one 3.6M `.m4a` written, 6.4s.

## Log

L1 (user, verbatim):
> quiero una herramienta de CLI que reciba por parámetros una playlist de youtube como por ejemplo https://www.youtube.com/playlist?list=PLEE2S2FTugSA y un path a un directorio como por ejemplo /media/nachosag/C052-0E64/ y descargue cada elemento de la playlist y lo guarde dentro del path recibido
>
> Quiero que sea una herramienta **ultra eficiente** en el manejo de recursos y super rápida, con qué stack conviene hacerla? y qué técnicas de optimizacion pensas utilizar?
>
> todavía no comiences

L2 (user, verbatim): "me interesa descargarme el audio, no el video"

L3 (user, verbatim): "bueno, hacelo con go y con bun, aprovechando todos los chiches de la última version y lo testeamos. El que voy a usar va a ser el de go, pero el de bun en typescript me va a quedar para poder leerlo y entenderlo"

L4 (user, verbatim): "qué carajos es ese .txt? quiero el audio de los elementos de la playlist te dije" → decision: the `.txt` is the archive ledger, not audio; audio files only in `dest-dir`; archive kept as default and can be disabled with `--no-archive` (S6).

L5 (user, verbatim): "pero hacer una escritura por elemento no es mas lento? no nos conviene escribir por lotes?" → decision: verified as not slower; one sequential write pass per item is the minimum possible I/O, the OS page cache already batches chunks, and buffering whole files in RAM to "write in batches" only adds memory and loss on failure (S7).

L6 (user, verbatim): "yo borro el yt-dlp de apt y vos usa el de mise" → decision: the system apt yt-dlp is removed by the user; the CLI resolves `yt-dlp` from PATH, which in this project is the mise-pinned 2026.12.12 (S1, `--yt-dlp` override).

L7 (user, verbatim): "no quiero el archivo .txt" → decision: the download archive is removed entirely, not made opt-in. No state file is ever written (S6); resume uses the audio files already in `dest-dir` via the `<NNN> - ` index prefix, plus yt-dlp's own `--no-overwrites`. The `--no-archive` flag is gone.

L8 (user, verbatim): "voy con audex y el repo music-downloader-cli tiene que morir, este lo reemplaza. El nombre de este directorio tambien tiene que cambiar a audex asi como tambien el nombre del binario." → decision: binary and CLI name are `audex` (S1); the project directory is renamed to `audex`; the GitHub repo `music-downloader-cli` is retired and this project replaces it.

Dropped from the earlier proposal, with reason: batching several URLs per yt-dlp process (saves ~300ms startup per item but turns a batch into an indivisible unit, hurting load balance; dynamic queue over single items wins for audio-only, where an item takes seconds) and remux/merge (would add a second write pass; unnecessary for audio-only).
