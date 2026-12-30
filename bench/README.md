# audex benchmark harness

Black-box comparison of `go/audex` (Go) and `ts/audex` (Bun/TypeScript) through the same CLI
contract. No production code is touched. Every executed batch writes a durable pair of files:

```
bench/results/<track>-<timestamp>.jsonl   raw one-JSON-line-per-run records
bench/results/<track>-<timestamp>.md      human-readable setup + tables + verdict
```

`bench/results/` is tracked on purpose (S5); only the generated `bench/fake-yt-dlp` is ignored.

## Requirements

- Linux with cgroup v2 and a running user systemd manager (`systemd-run --user --scope`) for
  process-tree peak memory. If accounting is unavailable the driver falls back to
  `/usr/bin/time -v` max RSS and records `memory_source: "time_max_rss"` in every record and in the
  markdown setup section.
- `/usr/bin/time` (GNU time, `-v` output) for wall time and user+system CPU.
- Toolchain pinned by `mise.toml`; the driver resolves `go`, `bun` and `yt-dlp` via `mise exec --`.
- `bun` to run the driver and generate the fake `yt-dlp`.

## Commands

`bun`, `go` and `yt-dlp` come from `mise.toml`: from a cold shell use the `mise run` tasks below, or
prefix raw driver commands with `mise exec --` (or run `eval "$(mise env -s bash)"` once). The
`mise exec -- bun bench/run.ts ...` form is for arbitrary flags or machines not using the task
runner. Run everything from the repo root.

```sh
# Pass-through task: any driver subcommand/flags (run|sweep|real|report)
mise run bench -- run --n 4 --jobs 2 --t 50 --s 0 --binary both
mise run bench -- report bench/results/deterministic-<timestamp>.jsonl --out /tmp/report.md

# Named tasks
mise run bench:sweep    # full deterministic sweep (S1)
mise run bench:real     # 5 real-playlist rounds, limit 10, jobs 4 (S2)
mise run bench:report   # print markdown for the latest results file
mise run bench:all      # both tracks sequentially: sweep then real rounds (~10 min)

# Raw driver form (same commands without the task runner)
mise exec -- bun bench/run.ts run --n 4 --jobs 2 --t 50 --s 0 --binary both
mise exec -- bun bench/run.ts sweep
mise exec -- bun bench/run.ts real --playlist 'https://www.youtube.com/playlist?list=PLEE2S2FTugSA' --limit 10 --jobs 4 --rounds 5
mise exec -- bun bench/run.ts report
```

`mise run bench:all` runs both tracks sequentially in one task (deterministic sweep first, then
the real playlist rounds; ~10 min), so the measurements never overlap.

`run`, `sweep` and `real` build `ts/audex` when missing (or when `--build` is passed), generate
`bench/fake-yt-dlp` when missing or stale, and render the markdown report at the end of the batch.
`--out FILE.jsonl` overrides the default `bench/results/<track>-<timestamp>.jsonl`; the sibling
`.md` is written next to it. `--yt-dlp PATH` on `run` overrides the deterministic fake executable
(used to test failure capture).

The markdown report includes a **Caveats** section (what `memory.peak` does and does not measure,
plus the known ceiling/upgrade path) and a **Failed runs** subsection showing the captured
`stderr_tail` / `stdout_tail` for every run with a non-zero exit code (`not captured` for older
records that predate these fields).

## Tracks

### Deterministic track (`run` / `sweep`) — S1

`bench/fake-yt-dlp-source.ts` generates `bench/fake-yt-dlp` (same contract as the test fake). It
answers `--flat-playlist -J -- <url>` with `{"entries":[{"id":"item-001"},...]}` for `FAKE_N`
entries, and for each item URL sleeps `FAKE_T` ms and writes a file of `FAKE_S` MB into the `-P`
destination using the `-o` template. Every invocation appends a line to `$FAKE_DIR/calls.log`, which
is the spawn count. Zero network.

Sweep parameters: `N ∈ {10, 100, 500} × jobs ∈ {1, 4, 8} × T ∈ {0, 50ms} × S ∈ {0, 5MB}` for both
binaries. Measures startup, spawn overhead, real concurrency and per-job memory.

### Real track (`real`) — S2

Same playlist (`https://www.youtube.com/playlist?list=PLEE2S2FTugSA`), same `--limit` (default 10),
same `--jobs` (default 4), a fresh (wiped) destination dir per run, 5 rounds alternating go/ts
(A/B/A/B...). The report shows median plus min/max per binary per metric and reports **"no
difference"** whenever the median gap is smaller than the observed spread (min..max range across
the runs of both binaries).

## Metrics

| Metric | Source | Meaning |
| --- | --- | --- |
| `wall_s` | `/usr/bin/time -v` Elapsed | End-to-end wall clock of the audex process tree. |
| `user_s`, `sys_s`, `cpu_s` | `/usr/bin/time -v` User/System | CPU of audex plus all waited children; `cpu_s = user + sys`. |
| `memory_peak_bytes` | cgroup v2 `memory.peak` (fallback: `/usr/bin/time` max RSS × 1024) | Peak memory of the whole process tree (all yt-dlp children at once), not just the largest child. `memory_source` records which method was used. |
| `max_rss_kb` | `/usr/bin/time -v` | Largest single-process RSS, kept for reference only. |
| `exit_code` | process status | audex exit code (0 ok, 1 runtime/item failure, 2 usage, 130 interrupted). |
| `spawn_count` | fake `calls.log` lines | Total fake `yt-dlp` invocations (1 enumeration + one per processed item). `null` on the real track. |
| `stderr_tail`, `stdout_tail` | last 2000 chars of child output | Failure cause for non-zero exits, rendered in the markdown **Failed runs** subsection. |

## Hygiene rules (S4)

- Destination dir lives under a fresh local SSD temp dir (`mktemp -d` under `BENCH_TMP_BASE`,
  default `/tmp`); the driver refuses `/media/...` (USB variance) and deletes each run's dest
  immediately after measuring.
- Toolchain resolved through `mise exec --` (`mise.toml` pins Go, Bun and yt-dlp); measured
  processes do not include the `mise` wrapper itself.
- `cd ts && bun run build` runs before any benchmark batch if `ts/audex` is missing (or pass
  `--build`).
- Same machine, nothing else downloading during a batch.
- Results markdown + JSONL are written to `bench/results/` and tracked; a run without a markdown
  file counts as undocumented.

## Layout

- `bench/fake-yt-dlp-source.ts` — generator for `bench/fake-yt-dlp`.
- `bench/run.ts` — driver (`run`, `sweep`, `real`, `report`).
- `bench/results/` — durable records (tracked).
- `bench/.gitignore` — ignores only the generated fake binary.
