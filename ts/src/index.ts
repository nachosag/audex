// audex — download the audio of every entry of a YouTube playlist.
//
// Readable reference implementation of odd/tasks/playlist-audio-downloader.md.
// Sections S1..S11 from the spec are marked in the comments.
//
// Design in one sentence: enumerate the playlist once with yt-dlp, then feed
// a shared queue of single-item yt-dlp downloads to at most N workers.

import { type ChildProcess, spawn } from 'node:child_process'
import { accessSync, constants, mkdirSync, readdirSync } from 'node:fs'

// ---------------------------------------------------------------------------
// S1 — Invocation contract and usage text
// ---------------------------------------------------------------------------

const HELP_TEXT = `Usage: audex [flags] <playlist-url> <dest-dir>

Downloads the audio of every entry in a YouTube playlist into <dest-dir>.

Flags:
  -j, --jobs N      Max concurrent yt-dlp processes (default 4, N >= 1)
      --limit N     Process only the first N playlist entries (default 0 = all)
      --yt-dlp PATH Path or name of the yt-dlp executable (default: yt-dlp)
  -h, --help        Show this help and exit
`

interface Options {
  jobs: number
  limit: number
  ytdlp: string
  playlistUrl: string
  destDir: string
}

type ParseResult =
  | { kind: 'help' }
  | { kind: 'error'; message: string }
  | { kind: 'ok'; options: Options }

function parsePositiveInt(value: string): number | null {
  if (!/^[0-9]+$/u.test(value)) return null
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 1) return null
  return n
}

const error = (message: string): ParseResult => ({ kind: 'error', message })

function parseArgs(argv: string[]): ParseResult {
  let jobs = 4
  let limit = 0
  let ytdlp = 'yt-dlp'
  const positional: string[] = []
  let endOfFlags = false

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === undefined) continue

    if (endOfFlags) {
      positional.push(token)
      continue
    }
    if (token === '--') {
      endOfFlags = true
      continue
    }
    if (token === '-h' || token === '--help') {
      return { kind: 'help' }
    }

    // Flags taking a value: support both "--flag value" and "--flag=value".
    let flag = token
    let inlineValue: string | undefined
    if (token.startsWith('--') && token.includes('=')) {
      const eq = token.indexOf('=')
      flag = token.slice(0, eq)
      inlineValue = token.slice(eq + 1)
    }

    if (
      flag === '-j' ||
      flag === '--jobs' ||
      flag === '--limit' ||
      flag === '--yt-dlp'
    ) {
      let value: string
      if (inlineValue === undefined) {
        const next = argv[i + 1]
        if (next === undefined) return error(`flag ${flag} requires a value`)
        i++
        value = next
      } else {
        if (flag === '-j') return error(`unknown flag: ${token}`)
        value = inlineValue
      }
      if (flag === '-j' || flag === '--jobs') {
        const n = parsePositiveInt(value)
        if (n === null) return error(`invalid value for ${flag}: ${value}`)
        jobs = n
      } else if (flag === '--limit') {
        const n = parsePositiveInt(value)
        if (n === null) return error(`invalid value for ${flag}: ${value}`)
        limit = n
      } else {
        if (value === '') return error(`flag ${flag} requires a value`)
        ytdlp = value
      }
      continue
    }

    if (token.startsWith('-') && token !== '-') {
      return error(`unknown flag: ${token}`)
    }
    positional.push(token)
  }

  const [playlistUrl, destDir, ...rest] = positional
  if (playlistUrl === undefined) {
    return error('missing required arguments: <playlist-url> <dest-dir>')
  }
  if (destDir === undefined) {
    return error('missing required argument: <dest-dir>')
  }
  const extra = rest[0]
  if (extra !== undefined) {
    return error(`unexpected argument: ${extra}`)
  }

  return {
    kind: 'ok',
    options: {
      jobs,
      limit,
      ytdlp,
      playlistUrl,
      destDir,
    },
  }
}

function resolveYtDlp(input: string): string | null {
  if (input.includes('/')) {
    try {
      accessSync(input, constants.X_OK)
      return input
    } catch {
      return null
    }
  }
  return Bun.which(input)
}

// ---------------------------------------------------------------------------
// Child processes and S11 interruption
// ---------------------------------------------------------------------------

class RuntimeError extends Error {}
class InterruptedError extends Error {}

let interrupted = false
const activeChildren = new Set<ChildProcess>()
const retrySleepResolvers = new Set<() => void>()

function killProcessGroup(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) return
  // Every child is spawned detached, so its pid is also its process-group id.
  // Killing the negative pid kills the child AND every grandchild in that group.
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // Fall back to killing just the child if the group is already gone.
    try {
      child.kill('SIGKILL')
    } catch {
      // already exited
    }
  }
}

function handleInterrupt(): void {
  if (interrupted) return
  interrupted = true
  for (const wake of retrySleepResolvers) wake()
  retrySleepResolvers.clear()
  for (const child of activeChildren) killProcessGroup(child)
}

function sleepInterruptible(ms: number): Promise<void> {
  if (interrupted) return Promise.resolve()
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      retrySleepResolvers.delete(done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    retrySleepResolvers.add(done)
  })
}

interface ProcessResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  combined: string
  spawnError?: Error
}

function runProcess(file: string, args: string[]): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(file, args, {
        // Own process group, required by S11.
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      resolve({
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        combined: '',
        spawnError: err as Error,
      })
      return
    }

    activeChildren.add(child)
    let stdout = ''
    let stderr = ''
    let combined = ''
    let settled = false
    const finish = (result: ProcessResult): void => {
      if (settled) return
      settled = true
      activeChildren.delete(child)
      resolve(result)
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
      combined += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
      combined += chunk
    })
    child.on('error', (err) => {
      finish({
        code: null,
        signal: null,
        stdout,
        stderr,
        combined,
        spawnError: err,
      })
    })
    child.on('close', (code, signal) => {
      finish({ code, signal, stdout, stderr, combined })
    })
  })
}

// ---------------------------------------------------------------------------
// S2 — Single enumeration pass
// ---------------------------------------------------------------------------

function firstNonEmptyLine(text: string): string | undefined {
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim()
    if (line !== '') return line
  }
  return undefined
}

async function enumeratePlaylist(
  ytdlp: string,
  playlistUrl: string,
): Promise<string[]> {
  const res = await runProcess(ytdlp, [
    '--flat-playlist',
    '-J',
    '--',
    playlistUrl,
  ])
  if (interrupted) throw new InterruptedError()

  if (res.spawnError) {
    throw new RuntimeError(`could not run yt-dlp: ${res.spawnError.message}`)
  }

  const stderrLine = firstNonEmptyLine(res.stderr)

  if (res.code !== 0) {
    const fallback =
      res.code === null
        ? `yt-dlp killed by ${res.signal ?? 'signal'}`
        : `yt-dlp exited with status ${res.code}`
    throw new RuntimeError(`could not read playlist: ${stderrLine ?? fallback}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(res.stdout)
  } catch {
    throw new RuntimeError(
      `could not read playlist: ${stderrLine ?? 'invalid playlist JSON'}`,
    )
  }

  const entries = (parsed as { entries?: unknown } | null)?.entries
  if (!Array.isArray(entries)) {
    throw new RuntimeError(
      `could not read playlist: ${stderrLine ?? 'invalid playlist JSON'}`,
    )
  }
  if (entries.length === 0) {
    throw new RuntimeError(
      `could not read playlist: ${stderrLine ?? 'empty playlist'}`,
    )
  }

  const ids: string[] = []
  for (const entry of entries) {
    const id =
      entry !== null &&
      typeof entry === 'object' &&
      typeof (entry as { id?: unknown }).id === 'string'
        ? (entry as { id: string }).id.trim()
        : ''
    if (id === '') {
      throw new RuntimeError(
        `could not read playlist: ${stderrLine ?? 'playlist entry without id'}`,
      )
    }
    ids.push(id)
  }
  return ids
}

// ---------------------------------------------------------------------------
// S9/S10 — Classification, failure reason, retries
// ---------------------------------------------------------------------------

const PERMANENT_PATTERNS = [
  'video unavailable',
  'private video',
  'members-only',
  'has been removed',
  'copyright',
  'sign in to confirm your age',
  'not available in your country',
  'requested format is not available',
]

function isPermanentFailure(output: string): boolean {
  const lower = output.toLowerCase()
  return PERMANENT_PATTERNS.some((pattern) => lower.includes(pattern))
}

function failureReason(output: string): string {
  const lines = output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const matchingLine = lines.find((line) =>
    PERMANENT_PATTERNS.some((pattern) => line.toLowerCase().includes(pattern)),
  )
  const line = matchingLine ?? lines[0] ?? 'yt-dlp failed'
  return line.slice(0, 200)
}

interface QueueItem {
  // 1-based playlist position within the (possibly limited) list.
  index: number
  id: string
  // Zero-padded index + " - ".
  prefix: string
}

type Outcome = 'done' | 'failed' | 'skipped' | 'interrupted'

// S4, S6, S7, S8 — exact per-item argv; no ffmpeg, no archive, no batching.
function itemArgs(opts: Options, item: QueueItem): string[] {
  return [
    '--no-overwrites',
    '--newline',
    '--no-playlist',
    '-f',
    'bestaudio[ext=m4a]/bestaudio',
    '-P',
    opts.destDir,
    '-o',
    `${item.prefix}%(title)s.%(ext)s`,
    '--',
    `https://www.youtube.com/watch?v=${item.id}`,
  ]
}

async function processItem(
  ytdlp: string,
  opts: Options,
  item: QueueItem,
  total: number,
): Promise<Outcome> {
  const startedAt = Date.now()
  process.stdout.write(`start ${item.index}/${total} ${item.id}\n`)

  const args = itemArgs(opts, item)
  const retryDelays = [1000, 3000]

  for (let attempt = 0; attempt < 3; attempt++) {
    if (interrupted) return 'interrupted'

    // eslint-disable-next-line no-await-in-loop -- retry attempts must be sequential
    const result = await runProcess(ytdlp, args)
    if (interrupted) return 'interrupted'

    if (result.spawnError) {
      const reason =
        result.spawnError.message.trim().slice(0, 200) || 'yt-dlp failed'
      process.stdout.write(
        `fail  ${item.index}/${total} ${item.id} ${reason}\n`,
      )
      return 'failed'
    }

    if (result.code === 0) {
      if (
        result.combined.includes('has already been downloaded') ||
        result.combined.includes('has already been recorded in the archive')
      ) {
        process.stdout.write(`skip  ${item.index}/${total} ${item.id}\n`)
        return 'skipped'
      }
      const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
      process.stdout.write(
        `done  ${item.index}/${total} ${item.id} ${seconds}s\n`,
      )
      return 'done'
    }

    if (isPermanentFailure(result.combined)) {
      process.stdout.write(
        `fail  ${item.index}/${total} ${item.id} ${failureReason(result.combined)}\n`,
      )
      return 'failed'
    }

    const delay = retryDelays[attempt]
    if (delay === undefined) {
      process.stdout.write(
        `fail  ${item.index}/${total} ${item.id} ${failureReason(result.combined)}\n`,
      )
      return 'failed'
    }
    // eslint-disable-next-line no-await-in-loop -- retry backoff is intentionally sequential
    await sleepInterruptible(delay)
    if (interrupted) return 'interrupted'
  }
  // Unreachable: the loop always returns above.
  return 'interrupted'
}

// ---------------------------------------------------------------------------
// S5/S6 — Destination files and resume from existing audio files
// ---------------------------------------------------------------------------

function listDestinationFiles(destDir: string): string[] {
  try {
    return readdirSync(destDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() || entry.isSymbolicLink())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

function finishInterrupted(): number {
  process.stderr.write('interrupted\n')
  return 130
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------

async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv)
  if (parsed.kind === 'help') {
    process.stdout.write(HELP_TEXT)
    return 0
  }
  if (parsed.kind === 'error') {
    process.stderr.write(`error: ${parsed.message}\n`)
    return 2
  }

  const opts = parsed.options

  const ytdlp = resolveYtDlp(opts.ytdlp)
  if (!ytdlp) {
    process.stderr.write(`error: yt-dlp not found: ${opts.ytdlp}\n`)
    return 1
  }

  // S2 — enumerate once, before creating/spawning anything else.
  let ids: string[]
  try {
    ids = await enumeratePlaylist(ytdlp, opts.playlistUrl)
  } catch (err) {
    if (err instanceof InterruptedError) return finishInterrupted()
    if (err instanceof RuntimeError) {
      process.stderr.write(`error: ${err.message}\n`)
      return 1
    }
    throw err
  }

  const entries = opts.limit > 0 ? ids.slice(0, opts.limit) : ids
  const total = entries.length

  // S1 — dest-dir is created (mkdir -p) when missing.
  try {
    mkdirSync(opts.destDir, { recursive: true })
  } catch (err) {
    process.stderr.write(
      `error: could not create destination directory: ${(err as Error).message}\n`,
    )
    return 1
  }

  // S6 — resume from the files themselves: any existing file whose name starts
  // with "<NNN> - " marks that playlist index as already downloaded.
  const existingNames = listDestinationFiles(opts.destDir)
  const pending: QueueItem[] = []
  let ok = 0
  let failed = 0
  let skipped = 0

  for (const [i, id] of entries.entries()) {
    const index = i + 1
    const prefix = `${String(index).padStart(3, '0')} - `
    if (existingNames.some((name) => name.startsWith(prefix))) {
      process.stdout.write(`skip  ${index}/${total} ${id}\n`)
      skipped++
    } else {
      pending.push({ index, id, prefix })
    }
  }

  if (interrupted) return finishInterrupted()

  // S3 — one shared dynamic queue, at most --jobs live child processes.
  let next = 0
  const workerCount = Math.min(opts.jobs, pending.length)
  const worker = async (): Promise<void> => {
    while (true) {
      if (interrupted) break
      const item = pending[next]
      if (!item) break
      // No await between reading and advancing: atomic in JS.
      next++
      // eslint-disable-next-line no-await-in-loop -- each worker processes one item at a time
      const outcome = await processItem(ytdlp, opts, item, total)
      if (interrupted) break
      if (outcome === 'done') ok++
      else if (outcome === 'failed') failed++
      else if (outcome === 'skipped') skipped++
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()))

  // S11 — interrupted: no summary line.
  if (interrupted) return finishInterrupted()

  process.stdout.write(
    `summary ok=${ok} failed=${failed} skipped=${skipped} total=${total}\n`,
  )
  return failed > 0 ? 1 : 0
}

process.on('SIGINT', handleInterrupt)
process.on('SIGTERM', handleInterrupt)

if (import.meta.main) {
  const code = await main(process.argv.slice(2))
  process.exitCode = code
}
