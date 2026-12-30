# audex-bench (Go vs Bun benchmark harness)

Comparison harness for the two implementations of the same contract: `go/audex` (Go) and `ts/audex`
(Bun/TypeScript, built with `cd ts && bun run build`). Both binaries are black boxes: the harness
invokes them through the identical CLI contract and measures wall time, CPU, peak memory of the
whole process tree, and spawn counts. No production code changes.

## Specs

### S1 — Deterministic track (fake yt-dlp)
A shared stub `yt-dlp` (generated, like `ts/test/fake-yt-dlp-source.ts`) answers `--flat-playlist -J`
with a playlist JSON of N entries and, per item, sleeps T ms and writes a file of S MB into the
dest dir. Sweep: N ∈ {10, 100, 500} × jobs ∈ {1, 4, 8} × T ∈ {0, 50ms} × S ∈ {0, 5MB}. Zero network.
Measures startup, spawn overhead, real concurrency, per-job RSS.

### S2 — Real track (real playlist)
Same playlist, same `--limit`, same `--jobs`, dest dir wiped between runs, 5 rounds alternating
A/B/A/B to cancel network drift and YouTube throttling. Report median plus min/max per binary per
metric. A difference smaller than the observed noise is reported as "no difference".

### S3 — Measurement mechanics
Wall time and CPU (user+sys, children included) from `/usr/bin/time -v`. Process-tree peak memory
from cgroup v2: run each invocation under `systemd-run --user --scope -p MemoryAccounting=yes` and
read `memory.peak` (a `/usr/bin/time` max-RSS figure only covers the largest single child, not the
sum of the tree). Every run writes one JSON/CSV record; a report step renders the comparison table.

### S4 — Hygiene
dest dir on local SSD (never `/media/...`, which adds USB variance), mise-pinned toolchain
(`mise exec --`), `cd ts && bun run build` before any run, same machine, nothing else downloading.

### S5 — Documented results, readable after the fact
Every test execution leaves a durable, human-readable record in the repository: one markdown file
per batch under `bench/results/<track>-<timestamp>.md` containing the setup (binaries, their sizes,
toolchain versions, host, flags, sweep parameters), a table of **every individual run**, the
aggregated median plus min/max per binary and metric, the noise verdict, and the raw machine
record next to it (`<track>-<timestamp>.jsonl`). `bench/results/` is tracked, never ignored. A run
with no markdown file counts as undocumented.

### S6 — Results state their own limits and failure causes
A recorded run whose exit code is non-zero must carry the cause in the record and in the markdown
(child stderr tail), and the markdown report must include a **Caveats** section naming what the
numbers do and do not measure: `memory.peak` is the whole cgroup (audex + every `yt-dlp` child +
dirty page cache from written files), so rows with `S > 0` are dominated by page cache and only
`S = 0` rows isolate the orchestrator, and the real track's memory is dominated by `yt-dlp`.

### S7 — Runnable by the human from a cold shell
Every command in `bench/README.md` must work in a fresh shell with no mise activation: the repo
pins `bun`, `go` and `yt-dlp` in `mise.toml`, so the documented form is `mise exec -- bun bench/run.ts ...`
(or an activated mise env), and the root `README.md` must point to `bench/` and its README.

### S8 — Common benchmark runs as mise tasks
The common commands live in `mise.toml` under `[tasks]`, so they run with `mise run <task>` from a
cold shell with no `mise exec --` prefix: a pass-through task for arbitrary driver flags, plus named
tasks for the full sweep, the real-playlist rounds, and the report. `bench/README.md` shows the
`mise run` form first.

### S9 — Project tasks beyond the benchmark
`mise.toml` carries the project's common tasks so they run from anywhere with `mise run <task>`:
build and test for both implementations, lint and format per language (Go: `go vet` + `gofmt`,
chosen by the user; TS: Bun's own `bun lint`, `bun fmt`, `bun check`, chosen by the user), aggregate
tasks (`build`, `test`, `lint`, `fmt`, `check`), and `bench:all` running the deterministic sweep
and then the real rounds sequentially (never in parallel — parallel work would pollute the
measurement). No task may rewrite repository docs or recorded results as a side effect of
formatting.

### S10 — TS in the green, with Bun's own toolchain
`ts/` and `bench/*.ts` pass `bun fmt --check`, `bun lint` and `bun check` (type check), and
`bun test` plus `bun run build` keep working. Tooling is Bun's built-in formatter, linter, compiler
and checker; the only added package is the official `@types/bun` devDependency (user decision), which
Bun's checker itself requires for the Bun/node globals. A `ts/tsconfig.json` comes from
`~/dev/templates/tsconfig` (bun preset). No third-party linter or formatter is installed.

### S11 — The bench code is TS too
The TypeScript the project owns is checked as a whole: `mise run type:ts` covers `bench/*.ts` as well
as `ts/src` and `ts/test`, and `mise run fmt:ts` formats exactly the same set it checks.

## Tasks

- T1 — bench harness: fake `yt-dlp` fixture generator, run driver with cgroup accounting and JSON/CSV
  records, report renderer, `bench/README.md`. (covers S1, S3, S4) — route: writer.
- T2 — execute the deterministic sweep and the real playlist rounds; produce the comparison table.
  (covers S1, S2, S3) — route: parent, after T1.
- T9 — bring `bench/*.ts` into `type:ts` and `fmt:ts` per S11, fixing the remaining strict type errors.
  (covers S11) — route: writer.
- T8 — make TS green per S10: `@types/bun` devDependency, tsconfig from the bun preset, `bun fmt` on
  `ts/` and `bench/*.ts`, fix every `bun lint` and `bun check` error, keep `bun test`/`bun run build`
  green. (covers S10) — route: writer.
- T7 — project tasks per S9 in `mise.toml` + docs (`bench/README.md`, `README.md`), with the observed
  pass/fail state of each task recorded. (covers S9) — route: writer.
- T6 — mise tasks per S8 in `mise.toml`, and `bench/README.md` pointing at them first.
  (covers S8) — route: writer.
- T5 — cold-shell runnability docs per S7: `bench/README.md` commands usable without an activated
  mise, root `README.md` pointer to `bench/`. (covers S7) — route: writer.
- T4 — report caveats + failure cause capture per S6; re-render the two already-recorded batches.
  (covers S6) — route: writer, then parent re-renders.
- T3 — results documentation per S5: each executed batch writes its `bench/results/<track>-<timestamp>.md`
  plus `.jsonl`. (covers S5) — route: writer (renderer), parent (runs).

## Log

- L1 (user, verbatim): "actualmente existen dos versiones, la de Go y la de Bun, me gustaría poder
  testearlas con ejemplos reales para poder compararlas en tiempo y uso de recursos. Cómo podemos
  hacer?"
- L4 (parent evidence, deterministic sweep 72 runs, bench/results/deterministic-2026-12-30T22-58-16-557Z.*):
  memory.peak of the whole cgroup counts dirty page cache from the files the fake yt-dlp writes, so
  the S=5MB rows report ~520MB-1.4GB regardless of binary; those rows do not measure process memory.
  Anon-only comparison needs anon from cgroup memory.stat (sampled while the run is alive) or the
  S=0 rows. Both binaries are affected identically, so the comparison stays fair, the absolute
  figure does not.
- L13 (parent evidence): `mise run type:ts` covers 3 files only; `cd ts && bun check -p tsconfig.json
  ../bench/run.ts` reports 27 strict errors in bench/run.ts, and `fmt:ts` did not include bench/*.ts.
- L11 (user, verbatim): "si, hay que dejar el TS en verde y como usamos bun, no hay que agregar
  dependencias. Bun trae un formateador, linter, compilador y checker usemos todo"
- L12 (user decision): `@types/bun` as a devDependency in `ts/` (resolved from the local bun cache);
  reason: `bun check` needs it for the Bun/node globals (51 of the 60 errors are TS2591/TS2304/TS2868).
- L9 (user, verbatim): "y si quiero un bench completo?\n\ny no solo agregues cosas referidas al benchmark,
  qué otras cosas podemos agregar? procesos de compilacion, linteo, formateo, etc."
- L10 (user decisions): TS lint/format = "los que trae bun en su última version" (bun lint / bun fmt /
  bun check, present in Bun 1.5.0); Go lint = go vet + gofmt.
- L8 (user, verbatim): "podríamos aprovechar el @mise.toml y dejar las tasks mas comunes ya escritas, no?"
- L6 (user, verbatim): "aun así, me gustaría poder ejecutar el benchmark por mi cuenta cuando se me de
  la gana, está documentado como puedo hacer esto?"
- L7 (parent evidence, S7): `bun bench/run.ts report` fails in a clean shell (`bun: command not found`);
  with `mise exec --` it works. bench/README.md now documents the cold-shell form and root README.md
  points to bench/.
- L5 (parent evidence, real track, bench/results/real-2026-12-30T23-06-19-851Z.*): 5 alternating rounds,
  limit 10, jobs 4. Median wall go 10.77s vs ts 10.56s with a 6.69s spread; cpu 14.14s vs 14.18s;
  memory.peak 214MB vs 214MB. Verdict: no difference on all three. ts run 10 exited 1 (one item
  failed) and the record does not say why, because child stderr is discarded.
- L3 (user, verbatim): "quiero que los resultados de cada test queden documentados para poder
  leerlos tranquilo"
- L2 (user decision): chose scope "Pista A + B" — deterministic fake-yt-dlp track plus real playlist
  rounds. Environment facts observed by the parent: `go/audex` exists (4.4M), `ts/audex` missing
  until `bun run build`; `hyperfine` missing, `/usr/bin/time`, `systemd-run`, cgroup v2 with user
  manager running are present; `yt-dlp` 2026.12.12, Go 1.27.5, Bun 1.5.0 pinned in `mise.toml`.
