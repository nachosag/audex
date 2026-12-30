#!/usr/bin/env bun
// audex benchmark driver.
//
// Subcommands:
//   run   --n N --jobs J --t MS --s MB [--binary go|ts|both] [--out FILE] [--build]
//   sweep [--out FILE] [--build]
//   real  [--playlist URL] [--limit N] [--jobs N] [--rounds N] [--out FILE] [--build]
//   report [FILE] [--out OUT.md]
//
// Deterministic track uses the generated fake yt-dlp (zero network).
// Real track alternates go/ts over N rounds with a fresh dest dir per run.
// Every batch writes raw JSONL plus a readable markdown report under bench/results/.
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const BENCH = import.meta.dir
const ROOT = resolve(BENCH, '..')
const RESULTS_DIR = join(BENCH, 'results')
const FAKE = join(BENCH, 'fake-yt-dlp')
const FAKE_SRC = join(BENCH, 'fake-yt-dlp-source.ts')
const DEFAULT_PLAYLIST = 'https://www.youtube.com/playlist?list=PLEE2S2FTugSA'
const DETERMINISTIC_PLAYLIST = 'https://www.youtube.com/playlist?list=BENCH'
const GO_BIN = join(ROOT, 'go', 'audex')
const TS_BIN = join(ROOT, 'ts', 'audex')
const MISE = Bun.which('mise')

type Binary = 'go' | 'ts'
type Track = 'deterministic' | 'real'

interface BenchRecord {
  track: Track
  binary: Binary
  run_id: number
  round: number | null
  n: number | null
  jobs: number
  t_ms: number | null
  s_mb: number | null
  limit: number | null
  playlist: string | null
  wall_s: number
  user_s: number
  sys_s: number
  cpu_s: number
  memory_peak_bytes: number
  memory_source: string
  max_rss_kb: number
  exit_code: number
  signal: string | null
  spawn_count: number | null
  stderr_tail?: string
  stdout_tail?: string
  timestamp: string
  host: string
  os: string
  binary_path: string
  binary_size_bytes: number
  go_version: string
  bun_version: string
  ytdlp_version: string
}

function die(msg: string): never {
  console.error(`error: ${msg}`)
  process.exit(1)
}

function runTool(
  cmd: string,
  args: string[],
  opts: { cwd?: string; stdio?: 'inherit' | 'pipe' } = {},
): ReturnType<typeof spawnSync> {
  const cwd = opts.cwd ?? ROOT
  if (MISE)
    return spawnSync(MISE, ['exec', '--', cmd, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: opts.stdio ?? 'pipe',
    })
  return spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: opts.stdio ?? 'pipe',
  })
}

function stdoutText(r: ReturnType<typeof spawnSync>): string {
  return typeof r.stdout === 'string' ? r.stdout : ''
}

function stderrText(r: ReturnType<typeof spawnSync>): string {
  return typeof r.stderr === 'string' ? r.stderr : ''
}

function toolVersion(cmd: string, args: string[]): string {
  const r = runTool(cmd, args)
  const out = stdoutText(r).trim()
  if (r.status === 0 && out) return out.split('\n')[0] ?? 'unavailable'
  return 'unavailable'
}

function ensureFake(): void {
  const stale =
    !existsSync(FAKE) || statSync(FAKE_SRC).mtimeMs > statSync(FAKE).mtimeMs
  if (!stale) return
  const r = runTool('bun', [FAKE_SRC, FAKE], { cwd: ROOT, stdio: 'inherit' })
  if (r.status !== 0) die(`could not generate fake yt-dlp (exit ${r.status})`)
}

function buildTs(): void {
  const r = runTool('bun', ['run', 'build'], {
    cwd: join(ROOT, 'ts'),
    stdio: 'inherit',
  })
  if (r.status !== 0) die(`could not build ts/audex (exit ${r.status})`)
}

function ensureBinaries(forceBuild: boolean): void {
  if (forceBuild || !existsSync(TS_BIN)) buildTs()
  if (!existsSync(GO_BIN))
    die('go/audex is missing; build it with: cd go && go build -o audex .')
}

function resolveYtDlp(): string {
  const r = runTool('which', ['yt-dlp'], { cwd: ROOT })
  const out = stdoutText(r).trim()
  if (r.status === 0 && out) return out
  const found = Bun.which('yt-dlp')
  if (found) return found
  die('yt-dlp not found (run through mise or install it)')
}

function tail(text: string | null | undefined, max = 2000): string {
  if (!text) return ''
  const trimmed = text.replace(/\s+$/u, '')
  return trimmed.length > max ? trimmed.slice(trimmed.length - max) : trimmed
}

function parseElapsed(s: string): number {
  const parts = s.trim().split(':').map(Number)
  if (parts.some((x) => Number.isNaN(x))) return NaN
  if (parts.length === 3)
    return (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0)
  if (parts.length === 2) return (parts[0] ?? 0) * 60 + (parts[1] ?? 0)
  return parts[0] ?? 0
}

interface TimeMetrics {
  user_s: number
  sys_s: number
  wall_s: number
  max_rss_kb: number
}

function parseTimeV(text: string): TimeMetrics {
  const grab = (re: RegExp): string | null => {
    const m = text.match(re)
    return m ? m[1]!.trim() : null
  }
  const user = grab(/^[ \t]*User time \(seconds\):\s*([0-9.]+)/mu)
  const sys = grab(/^[ \t]*System time \(seconds\):\s*([0-9.]+)/mu)
  const wall = grab(/^[ \t]*Elapsed \(wall clock\) time .*:\s*(\S+)/mu)
  const maxrss = grab(/^[ \t]*Maximum resident set size \(kbytes\):\s*(\d+)/mu)
  if (user === null || sys === null || wall === null || maxrss === null) {
    die('could not parse /usr/bin/time -v output')
  }
  return {
    user_s: Number(user),
    sys_s: Number(sys),
    wall_s: parseElapsed(wall),
    max_rss_kb: Math.trunc(Number(maxrss)),
  }
}

interface EnvInfo {
  host: string
  os: string
  go_version: string
  bun_version: string
  ytdlp_version: string
}

interface Context {
  tmpRoot: string
  wrapperPath: string
  memoryMode: 'cgroup_v2' | 'time_max_rss'
  envInfo: EnvInfo
}

function captureEnvInfo(): EnvInfo {
  const uname = spawnSync('uname', ['-srm'], { encoding: 'utf8' })
  return {
    host: hostname(),
    os: uname.status === 0 ? stdoutText(uname).trim() : 'unknown',
    go_version: toolVersion('go', ['version']),
    bun_version: toolVersion('bun', ['--version']),
    ytdlp_version: toolVersion('yt-dlp', ['--version']),
  }
}

function setupContext(): Context {
  const tmpBase = process.env['BENCH_TMP_BASE'] || '/tmp'
  if (tmpBase.startsWith('/media/')) {
    die(
      'BENCH_TMP_BASE must not be under /media (USB variance); use a local SSD path',
    )
  }
  const tmpRoot = mkdtempSync(join(tmpBase, 'audex-bench.'))
  const wrapperPath = join(tmpRoot, 'measure.sh')
  writeFileSync(
    wrapperPath,
    `#!/usr/bin/env bash
set -u
time_file=$1
peak_file=$2
shift 2
/usr/bin/time -v -o "$time_file" -- "$@"
ec=$?
cg=$(awk -F: '{print $3}' /proc/self/cgroup)
if [ -n "$cg" ] && [ -r "/sys/fs/cgroup$cg/memory.peak" ]; then
  cat "/sys/fs/cgroup$cg/memory.peak" > "$peak_file"
fi
exit "$ec"
`,
  )
  chmodSync(wrapperPath, 0o755)

  let memoryMode: Context['memoryMode'] = 'time_max_rss'
  if (Bun.which('systemd-run')) {
    const probeDir = join(tmpRoot, 'probe')
    mkdirSync(probeDir, { recursive: true })
    const timeFile = join(probeDir, 'time.txt')
    const peakFile = join(probeDir, 'peak.txt')
    const r = spawnSync(
      'systemd-run',
      [
        '--user',
        '--quiet',
        '--scope',
        '-p',
        'MemoryAccounting=yes',
        '--',
        wrapperPath,
        timeFile,
        peakFile,
        '/bin/true',
      ],
      { cwd: ROOT, encoding: 'utf8' },
    )
    if (r.status === 0 && existsSync(peakFile)) {
      const peak = Math.trunc(Number(readFileSync(peakFile, 'utf8').trim()))
      if (Number.isFinite(peak) && peak > 0) memoryMode = 'cgroup_v2'
    }
  }
  return { tmpRoot, wrapperPath, memoryMode, envInfo: captureEnvInfo() }
}

interface RunSpec {
  track: Track
  binary: Binary
  out: string
  runId: number
  round?: number
  n?: number
  tMs?: number
  sMb?: number
  jobs: number
  limit?: number
  playlist: string
  ytdlpPath?: string
  fakePath?: string
}

function runOnce(ctx: Context, spec: RunSpec): BenchRecord {
  const runDir = join(ctx.tmpRoot, `run-${spec.track}-${spec.runId}`)
  const stateDir = join(runDir, 'state')
  const dest = join(runDir, 'dest')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(dest, { recursive: true })
  const timeFile = join(runDir, 'time.txt')
  const peakFile = join(runDir, 'peak.txt')

  const bin = spec.binary === 'go' ? GO_BIN : TS_BIN
  const binSize = statSync(bin).size
  const args: string[] = []
  const env: Record<string, string | undefined> = { ...process.env }
  if (spec.track === 'deterministic') {
    args.push(
      '--yt-dlp',
      spec.fakePath ?? FAKE,
      '--jobs',
      String(spec.jobs),
      spec.playlist,
      dest,
    )
    env['FAKE_DIR'] = stateDir
    env['FAKE_N'] = String(spec.n)
    env['FAKE_T'] = String(spec.tMs)
    env['FAKE_S'] = String(spec.sMb)
  } else {
    args.push(
      '--yt-dlp',
      spec.ytdlpPath!,
      '--jobs',
      String(spec.jobs),
      '--limit',
      String(spec.limit),
      spec.playlist,
      dest,
    )
  }

  let r
  if (ctx.memoryMode === 'cgroup_v2') {
    r = spawnSync(
      'systemd-run',
      [
        '--user',
        '--quiet',
        '--scope',
        '-p',
        'MemoryAccounting=yes',
        '--',
        ctx.wrapperPath,
        timeFile,
        peakFile,
        bin,
        ...args,
      ],
      { cwd: ROOT, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    )
  } else {
    r = spawnSync('/usr/bin/time', ['-v', '-o', timeFile, '--', bin, ...args], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
  }

  if (r.error) die(`failed to run ${bin}: ${r.error.message}`)
  if (!existsSync(timeFile))
    die(`no /usr/bin/time output for ${bin} (stderr: ${r.stderr})`)
  const t = parseTimeV(readFileSync(timeFile, 'utf8'))

  let memoryPeakBytes = t.max_rss_kb * 1024
  let memorySource = 'time_max_rss'
  if (ctx.memoryMode === 'cgroup_v2' && existsSync(peakFile)) {
    const peak = Math.trunc(Number(readFileSync(peakFile, 'utf8').trim()))
    if (Number.isFinite(peak) && peak > 0) {
      memoryPeakBytes = peak
      memorySource = 'cgroup_v2'
    }
  }

  let spawnCount: number | null = null
  if (spec.track === 'deterministic') {
    const log = join(stateDir, 'calls.log')
    if (existsSync(log)) {
      spawnCount = readFileSync(log, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '').length
    } else {
      spawnCount = 0
    }
  }

  const rec: BenchRecord = {
    track: spec.track,
    binary: spec.binary,
    run_id: spec.runId,
    round: spec.round ?? null,
    n: spec.n ?? null,
    jobs: spec.jobs,
    t_ms: spec.tMs ?? null,
    s_mb: spec.sMb ?? null,
    limit: spec.limit ?? null,
    playlist: spec.playlist,
    wall_s: t.wall_s,
    user_s: t.user_s,
    sys_s: t.sys_s,
    cpu_s: Number((t.user_s + t.sys_s).toFixed(3)),
    memory_peak_bytes: memoryPeakBytes,
    memory_source: memorySource,
    max_rss_kb: t.max_rss_kb,
    exit_code: r.status ?? -1,
    signal: r.signal ?? null,
    spawn_count: spawnCount,
    stderr_tail: tail(stderrText(r)),
    stdout_tail: tail(stdoutText(r)),
    timestamp: new Date().toISOString(),
    host: ctx.envInfo.host,
    os: ctx.envInfo.os,
    binary_path: bin,
    binary_size_bytes: binSize,
    go_version: ctx.envInfo.go_version,
    bun_version: ctx.envInfo.bun_version,
    ytdlp_version: ctx.envInfo.ytdlp_version,
  }

  mkdirSync(dirname(spec.out), { recursive: true })
  appendFileSync(spec.out, JSON.stringify(rec) + '\n')
  console.log(JSON.stringify(rec))

  // Free the run's dest/state immediately so the full sweep does not fill the disk.
  rmSync(runDir, { recursive: true, force: true })
  return rec
}

function parseFlags(argv: string[]): {
  flags: Record<string, string>
  positional: string[]
} {
  const flags: Record<string, string> = {}
  const positional: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === undefined) continue
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next
        i++
      } else {
        flags[key] = 'true'
      }
    } else {
      positional.push(a)
    }
  }
  return { flags, positional }
}

function numFlag(
  flags: Record<string, string>,
  name: string,
  fallback: number,
): number {
  const raw = flags[name]
  if (raw === undefined) return fallback
  const v = Number(raw)
  if (!Number.isFinite(v)) die(`--${name} must be a number, got: ${raw}`)
  return v
}

function timestamp(): string {
  return new Date().toISOString().replaceAll(/[:.]/gu, '-')
}

function batchOutPath(flags: Record<string, string>, track: Track): string {
  if (flags['out']) return resolve(process.cwd(), flags['out'])
  mkdirSync(RESULTS_DIR, { recursive: true })
  return join(RESULTS_DIR, `${track}-${timestamp()}.jsonl`)
}

function mdPathFor(jsonlPath: string): string {
  return jsonlPath.endsWith('.jsonl')
    ? jsonlPath.slice(0, -'.jsonl'.length) + '.md'
    : jsonlPath + '.md'
}

function parseBinaries(flags: Record<string, string>): Binary[] {
  const v = flags['binary'] ?? 'both'
  if (v === 'both') return ['go', 'ts']
  if (v === 'go' || v === 'ts') return [v]
  die(`--binary must be go, ts or both, got: ${v}`)
}

function cmdRun(flags: Record<string, string>): void {
  const forceBuild = flags['build'] === 'true'
  ensureBinaries(forceBuild)
  ensureFake()
  const out = batchOutPath(flags, 'deterministic')
  const n = numFlag(flags, 'n', 4)
  const jobs = numFlag(flags, 'jobs', 2)
  const tMs = numFlag(flags, 't', 50)
  const sMb = numFlag(flags, 's', 0)
  const binaries = parseBinaries(flags)
  const fakePath = flags['yt-dlp']
    ? resolve(process.cwd(), flags['yt-dlp'])
    : FAKE
  const ctx = setupContext()
  console.error(`memory_source=${ctx.memoryMode} results=${out}`)
  try {
    let runId = 1
    for (const binary of binaries) {
      runOnce(ctx, {
        track: 'deterministic',
        binary,
        out,
        runId: runId++,
        n,
        tMs,
        sMb,
        jobs,
        playlist: DETERMINISTIC_PLAYLIST,
        fakePath,
      })
    }
  } finally {
    rmSync(ctx.tmpRoot, { recursive: true, force: true })
  }
  const md = mdPathFor(out)
  writeFileSync(md, renderMarkdown(loadRecords(out)))
  console.error(`wrote ${out} and ${md}`)
}

function cmdSweep(flags: Record<string, string>): void {
  const forceBuild = flags['build'] === 'true'
  ensureBinaries(forceBuild)
  ensureFake()
  const out = batchOutPath(flags, 'deterministic')
  const Ns = [10, 100, 500]
  const Js = [1, 4, 8]
  const Ts = [0, 50]
  const Ss = [0, 5]
  const ctx = setupContext()
  console.error(`memory_source=${ctx.memoryMode} results=${out}`)
  const combos = Ns.flatMap((n) =>
    Js.flatMap((jobs) =>
      Ts.flatMap((tMs) => Ss.map((sMb) => ({ n, jobs, tMs, sMb }))),
    ),
  )
  try {
    let runId = 1
    for (const { n, jobs, tMs, sMb } of combos) {
      for (const binary of ['go', 'ts'] as Binary[]) {
        runOnce(ctx, {
          track: 'deterministic',
          binary,
          out,
          runId: runId++,
          n,
          tMs,
          sMb,
          jobs,
          playlist: DETERMINISTIC_PLAYLIST,
        })
      }
    }
  } finally {
    rmSync(ctx.tmpRoot, { recursive: true, force: true })
  }
  const md = mdPathFor(out)
  writeFileSync(md, renderMarkdown(loadRecords(out)))
  console.error(`wrote ${out} and ${md}`)
}

function cmdReal(flags: Record<string, string>): void {
  const forceBuild = flags['build'] === 'true'
  ensureBinaries(forceBuild)
  const out = batchOutPath(flags, 'real')
  const playlist = flags['playlist'] ?? DEFAULT_PLAYLIST
  const limit = numFlag(flags, 'limit', 10)
  const jobs = numFlag(flags, 'jobs', 4)
  const rounds = numFlag(flags, 'rounds', 5)
  const ytdlpPath = resolveYtDlp()
  const ctx = setupContext()
  console.error(
    `memory_source=${ctx.memoryMode} yt-dlp=${ytdlpPath} results=${out}`,
  )
  try {
    let runId = 1
    for (let round = 1; round <= rounds; round++) {
      // Alternate A (go) / B (ts) within every round to cancel network drift.
      for (const binary of ['go', 'ts'] as Binary[]) {
        runOnce(ctx, {
          track: 'real',
          binary,
          out,
          runId: runId++,
          round,
          jobs,
          limit,
          playlist,
          ytdlpPath,
        })
      }
    }
  } finally {
    rmSync(ctx.tmpRoot, { recursive: true, force: true })
  }
  const md = mdPathFor(out)
  writeFileSync(md, renderMarkdown(loadRecords(out)))
  console.error(`wrote ${out} and ${md}`)
}

interface Stat {
  n: number
  min: number
  max: number
  median: number
}

function stats(values: number[]): Stat {
  const s = [...values].toSorted((a, b) => a - b)
  const n = s.length
  const median = n % 2 === 1 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2
  return { n, min: s[0]!, max: s[n - 1]!, median }
}

function loadRecords(file: string): BenchRecord[] {
  if (!existsSync(file)) die(`results file not found: ${file}`)
  const out: BenchRecord[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      out.push(JSON.parse(trimmed) as BenchRecord)
    } catch {
      die(`invalid JSON line in ${file}: ${trimmed.slice(0, 80)}`)
    }
  }
  return out
}

const esc = (s: string): string => s.replaceAll('|', '\\|')

function mdTable(headers: string[], rows: string[][]): string {
  const lines: string[] = [
    `| ${headers.map((h) => esc(h)).join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
  ]
  for (const row of rows)
    lines.push(`| ${row.map((c) => esc(c ?? '')).join(' | ')} |`)
  return lines.join('\n')
}

function fNum(v: number, digits: number): string {
  return v.toFixed(digits)
}

interface ConfigGroup {
  config: string
  records: BenchRecord[]
}

function groupRecords(records: BenchRecord[]): ConfigGroup[] {
  const map = new Map<string, BenchRecord[]>()
  for (const r of records) {
    const key =
      r.track === 'deterministic'
        ? `N=${r.n} jobs=${r.jobs} T=${r.t_ms} S=${r.s_mb}`
        : `playlist=${r.playlist} limit=${r.limit} jobs=${r.jobs}`
    const arr = map.get(key) ?? []
    arr.push(r)
    map.set(key, arr)
  }
  return [...map.entries()].map(([config, recs]) => ({ config, records: recs }))
}

function deriveRerun(records: BenchRecord[]): string {
  if (records.length === 0) return 'bun bench/run.ts <command>'
  const r = records[0]!
  if (r.track === 'deterministic') {
    const Ns = [...new Set(records.map((x) => x.n))].toSorted((a, b) => a! - b!)
    const Js = [...new Set(records.map((x) => x.jobs))].toSorted(
      (a, b) => a - b,
    )
    const Ts = [...new Set(records.map((x) => x.t_ms))].toSorted(
      (a, b) => a! - b!,
    )
    const Ss = [...new Set(records.map((x) => x.s_mb))].toSorted(
      (a, b) => a! - b!,
    )
    const isSweep =
      Ns.length > 1 || Js.length > 1 || Ts.length > 1 || Ss.length > 1
    if (isSweep) return 'bun bench/run.ts sweep'
    return `bun bench/run.ts run --n ${r.n} --jobs ${r.jobs} --t ${r.t_ms} --s ${r.s_mb} --binary both`
  }
  const rounds = Math.max(...records.map((x) => x.round ?? 0))
  return `bun bench/run.ts real --playlist '${r.playlist}' --limit ${r.limit} --jobs ${r.jobs} --rounds ${rounds}`
}

function renderMarkdown(records: BenchRecord[]): string {
  const out: string[] = []
  if (records.length === 0) {
    return '# audex benchmark results\n\nNo records.\n'
  }
  const first = records[0]!
  const track = first.track
  const binPaths = new Map<
    string,
    { binary: string; path: string; size: number }
  >()
  for (const r of records) {
    binPaths.set(r.binary, {
      binary: r.binary,
      path: r.binary_path,
      size: r.binary_size_bytes,
    })
  }
  const memorySources = [
    ...new Set(records.map((r) => r.memory_source)),
  ].toSorted()

  out.push(`# audex benchmark — ${track} track`)
  out.push('')
  out.push('## Setup')
  out.push('')
  const setupRows: string[][] = [
    ['track', track],
    ['host', first.host],
    ['OS/kernel', first.os],
    ['go', first.go_version],
    ['bun', first.bun_version],
    ['yt-dlp', first.ytdlp_version],
    [
      'accounting',
      memorySources.join(', ') +
        (memorySources.includes('time_max_rss')
          ? ' (cgroup v2 unavailable; peak is /usr/bin/time max RSS fallback)'
          : ' (cgroup v2 memory.peak)'),
    ],
  ]
  for (const b of [...binPaths.values()].toSorted((x, y) =>
    x.binary.localeCompare(y.binary),
  )) {
    setupRows.push([
      `binary ${b.binary}`,
      `${b.path} (${(b.size / 1048576).toFixed(2)} MB / ${b.size} bytes)`,
    ])
  }
  if (track === 'deterministic') {
    const Ns = [...new Set(records.map((r) => r.n))].toSorted((a, b) => a! - b!)
    const Js = [...new Set(records.map((r) => r.jobs))].toSorted(
      (a, b) => a - b,
    )
    const Ts = [...new Set(records.map((r) => r.t_ms))].toSorted(
      (a, b) => a! - b!,
    )
    const Ss = [...new Set(records.map((r) => r.s_mb))].toSorted(
      (a, b) => a! - b!,
    )
    setupRows.push([
      'sweep parameters',
      `N ∈ {${Ns.join(', ')}} × jobs ∈ {${Js.join(', ')}} × T(ms) ∈ {${Ts.join(', ')}} × S(MB) ∈ {${Ss.join(', ')}}`,
    ])
    setupRows.push([
      'flags',
      `playlist=${first.playlist} (fake yt-dlp, zero network)`,
    ])
  } else {
    const rounds = Math.max(...records.map((r) => r.round ?? 0))
    setupRows.push([
      'parameters',
      `playlist=${first.playlist} limit=${first.limit} jobs=${first.jobs} rounds=${rounds} (alternating go/ts)`,
    ])
  }
  const batches = [
    ...new Set(records.map((r) => r.timestamp.slice(0, 10))),
  ].toSorted()
  setupRows.push(['batch date(s)', batches.join(', ')])
  out.push(mdTable(['field', 'value'], setupRows))
  out.push('')

  out.push('## Caveats')
  out.push('')
  out.push(
    '- `memory.peak` is the whole cgroup: audex + every `yt-dlp`/fake-yt-dlp child + dirty page cache from written files.',
  )
  out.push(
    '- Deterministic track: rows with `S > 0` are dominated by page cache (hundreds of MB to ~1.4 GB in the recorded sweep) and do not measure process memory; only `S = 0` rows isolate the orchestrator.',
  )
  out.push(
    '- Real track: `memory.peak` is dominated by the `yt-dlp` children (~60 MB RSS each), not the audex orchestrator.',
  )
  out.push(
    '- Known ceiling / upgrade path: a per-process anon figure requires sampling `anon` from cgroup v2 `memory.stat` while the run is alive (not implemented).',
  )
  if (memorySources.includes('time_max_rss')) {
    out.push(
      '- Some runs used the `/usr/bin/time` max-RSS fallback (cgroup v2 unavailable): that is the largest single child, not the whole process tree.',
    )
  }
  out.push('')

  out.push('## Individual runs')
  out.push('')
  const runRows = [...records]
    .toSorted((a, b) => a.run_id - b.run_id)
    .map((r) => [
      String(r.run_id),
      r.round === null ? '-' : String(r.round),
      r.binary,
      r.n === null ? '-' : String(r.n),
      String(r.jobs),
      r.t_ms === null ? '-' : String(r.t_ms),
      r.s_mb === null ? '-' : String(r.s_mb),
      r.limit === null ? '-' : String(r.limit),
      fNum(r.wall_s * 1000, 1),
      fNum(r.cpu_s * 1000, 1),
      fNum(r.memory_peak_bytes / 1048576, 2),
      String(r.exit_code),
      r.spawn_count === null ? '-' : String(r.spawn_count),
    ])
  out.push(
    mdTable(
      [
        'run',
        'round',
        'binary',
        'N',
        'jobs',
        'T (ms)',
        'S (MB)',
        'limit',
        'wall (ms)',
        'user+sys (ms)',
        'memory.peak (MB)',
        'exit',
        'spawns',
      ],
      runRows,
    ),
  )
  out.push('')

  const failed = [...records]
    .filter((r) => r.exit_code !== 0)
    .toSorted((a, b) => a.run_id - b.run_id)
  if (failed.length > 0) {
    out.push('## Failed runs')
    out.push('')
    for (const r of failed) {
      const roundPart = r.round === null ? '' : ` round ${r.round}`
      out.push(
        `### run ${r.run_id} — ${r.binary}${roundPart} — exit ${r.exit_code}`,
      )
      out.push('')
      out.push('stderr:')
      out.push('')
      out.push('```')
      out.push(
        r.stderr_tail === undefined
          ? 'not captured'
          : r.stderr_tail || '(empty)',
      )
      out.push('```')
      out.push('')
      out.push('stdout:')
      out.push('')
      out.push('```')
      out.push(
        r.stdout_tail === undefined
          ? 'not captured'
          : r.stdout_tail || '(empty)',
      )
      out.push('```')
      out.push('')
    }
  }

  out.push('## Aggregated (median, min, max per binary)')
  out.push('')
  const aggRows: string[][] = []
  const verdicts: { config: string; go: BenchRecord[]; ts: BenchRecord[] }[] =
    []
  for (const group of groupRecords(records)) {
    const byBinary = new Map<Binary, BenchRecord[]>()
    for (const r of group.records) {
      const arr = byBinary.get(r.binary) ?? []
      arr.push(r)
      byBinary.set(r.binary, arr)
    }
    const go = byBinary.get('go') ?? []
    const ts = byBinary.get('ts') ?? []
    verdicts.push({ config: group.config, go, ts })
    for (const binary of ['go', 'ts'] as Binary[]) {
      const rs = byBinary.get(binary) ?? []
      if (rs.length === 0) continue
      const wall = stats(rs.map((r) => r.wall_s * 1000))
      const cpu = stats(rs.map((r) => r.cpu_s * 1000))
      const mem = stats(rs.map((r) => r.memory_peak_bytes / 1048576))
      const spawnVals = rs
        .map((r) => r.spawn_count)
        .filter((x): x is number => x !== null)
      const spawn = spawnVals.length > 0 ? stats(spawnVals) : null
      aggRows.push([
        group.config,
        binary,
        String(rs.length),
        fNum(wall.median, 1),
        fNum(wall.min, 1),
        fNum(wall.max, 1),
        fNum(cpu.median, 1),
        fNum(cpu.min, 1),
        fNum(cpu.max, 1),
        fNum(mem.median, 2),
        fNum(mem.min, 2),
        fNum(mem.max, 2),
        spawn ? fNum(spawn.median, 0) : '-',
        spawn ? fNum(spawn.min, 0) : '-',
        spawn ? fNum(spawn.max, 0) : '-',
      ])
    }
  }
  out.push(
    mdTable(
      [
        'config',
        'binary',
        'runs',
        'wall ms med',
        'wall ms min',
        'wall ms max',
        'cpu ms med',
        'cpu ms min',
        'cpu ms max',
        'mem MB med',
        'mem MB min',
        'mem MB max',
        'spawns med',
        'spawns min',
        'spawns max',
      ],
      aggRows,
    ),
  )
  out.push('')

  out.push('## Noise verdict')
  out.push('')
  const verdictRows: string[][] = []
  const metricDefs: {
    label: string
    pick: (r: BenchRecord) => number | null
    digits: number
    unit: string
  }[] = [
    { label: 'wall', pick: (r) => r.wall_s * 1000, digits: 1, unit: 'ms' },
    {
      label: 'cpu (user+sys)',
      pick: (r) => r.cpu_s * 1000,
      digits: 1,
      unit: 'ms',
    },
    {
      label: 'memory.peak',
      pick: (r) => r.memory_peak_bytes / 1048576,
      digits: 2,
      unit: 'MB',
    },
    { label: 'spawns', pick: (r) => r.spawn_count, digits: 0, unit: '' },
  ]
  for (const v of verdicts) {
    if (v.go.length === 0 || v.ts.length === 0) {
      verdictRows.push([
        v.config,
        'all',
        '-',
        '-',
        '-',
        '-',
        'missing one binary',
      ])
      continue
    }
    for (const m of metricDefs) {
      const aVals = v.go.map(m.pick).filter((x): x is number => x !== null)
      const bVals = v.ts.map(m.pick).filter((x): x is number => x !== null)
      if (aVals.length === 0 || bVals.length === 0) continue
      const a = stats(aVals)
      const b = stats(bVals)
      const gap = Math.abs(a.median - b.median)
      const spread = Math.max(a.max, b.max) - Math.min(a.min, b.min)
      let verdict: string
      if (gap === 0 || gap < spread) {
        verdict = 'no difference'
      } else {
        const lower = a.median < b.median ? 'go' : 'ts'
        verdict = `${lower} lower`
      }
      const unit = m.unit ? ` ${m.unit}` : ''
      verdictRows.push([
        v.config,
        m.label,
        `${fNum(a.median, m.digits)}${unit}`,
        `${fNum(b.median, m.digits)}${unit}`,
        `${fNum(gap, m.digits)}${unit}`,
        `${fNum(spread, m.digits)}${unit}`,
        verdict,
      ])
    }
  }
  out.push(
    mdTable(
      [
        'config',
        'metric',
        'go median',
        'ts median',
        'gap',
        'observed spread',
        'verdict',
      ],
      verdictRows,
    ),
  )
  out.push('')
  out.push(
    `_A gap smaller than the observed spread (min..max range across runs) is reported as "no difference"._`,
  )
  out.push('')
  out.push('## Re-run')
  out.push('')
  out.push('```sh')
  out.push(deriveRerun(records))
  out.push('```')
  out.push('')
  return out.join('\n')
}

function cmdReport(positional: string[], flags: Record<string, string>): void {
  const file = positional[0]
    ? resolve(process.cwd(), positional[0])
    : latestResultsFile()
  const records = loadRecords(file)
  const md = renderMarkdown(records)
  if (flags['out']) {
    const outFile = resolve(process.cwd(), flags['out'])
    mkdirSync(dirname(outFile), { recursive: true })
    writeFileSync(outFile, md)
    console.log(`wrote ${outFile}`)
  } else {
    process.stdout.write(md)
  }
}

function latestResultsFile(): string {
  if (!existsSync(RESULTS_DIR)) die(`no results directory: ${RESULTS_DIR}`)
  const jsonls = readdirSync(RESULTS_DIR)
    .filter((s) => s.endsWith('.jsonl'))
    .toSorted()
  const latest = jsonls.at(-1)
  if (latest === undefined) die(`no results JSONL files in ${RESULTS_DIR}`)
  return join(RESULTS_DIR, latest)
}

const HELP = `Usage: bun bench/run.ts <command> [flags]

Commands:
  run       Deterministic run (defaults: --n 4 --jobs 2 --t 50 --s 0 --binary both)
            Flags: --n N --jobs J --t MS --s MB --binary go|ts|both --out FILE --build --yt-dlp PATH
  sweep     Full deterministic S1 sweep: N={10,100,500} x jobs={1,4,8} x T={0,50} x S={0,5}
            Flags: --out FILE --build
  real      Real playlist rounds, alternating go/ts (defaults: --limit 10 --jobs 4 --rounds 5)
            Flags: --playlist URL --limit N --jobs N --rounds N --out FILE --build
  report    Render markdown comparison report from a results JSONL file
            Usage: report [FILE] [--out OUT.md]

Default output for run/sweep/real: bench/results/<track>-<timestamp>.jsonl (+ sibling .md).
`

function main(): void {
  const [cmd = 'help', ...rest] = process.argv.slice(2)
  const { flags, positional } = parseFlags(rest)
  switch (cmd) {
    case 'run':
    case 'deterministic':
      cmdRun(flags)
      break
    case 'sweep':
      cmdSweep(flags)
      break
    case 'real':
      cmdReal(flags)
      break
    case 'report':
      cmdReport(positional, flags)
      break
    case 'help':
    case '-h':
    case '--help':
      process.stdout.write(HELP)
      break
    default:
      die(`unknown command: ${cmd}\n\n${HELP}`)
  }
}

main()
