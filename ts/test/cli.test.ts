import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { fakeSource } from './fake-yt-dlp-source'

const ENTRY = resolve(import.meta.dir, '../src/index.ts')
const PLAYLIST_URL = 'https://www.youtube.com/playlist?list=PLEE2S2FTugSA'

const HELP_TEXT = `Usage: audex [flags] <playlist-url> <dest-dir>

Downloads the audio of every entry in a YouTube playlist into <dest-dir>.

Flags:
  -j, --jobs N      Max concurrent yt-dlp processes (default 4, N >= 1)
      --limit N     Process only the first N playlist entries (default 0 = all)
      --yt-dlp PATH Path or name of the yt-dlp executable (default: yt-dlp)
  -h, --help        Show this help and exit
`

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

interface ItemBehavior {
  type: 'ok' | 'archive' | 'downloaded' | 'permanent' | 'transient' | 'long'
  sleep?: number
  title?: string
  ext?: string
  stderr?: string
  stderr2?: string
  failUntil?: number
  exitCode?: number
}

interface FakeConfig {
  entries?: string[]
  enumerate?: {
    entries?: string[]
    rawStdout?: string
    stderr?: string
    exit?: number
  }
  items?: Record<string, ItemBehavior>
}

interface Scenario {
  root: string
  dest: string
  fake: string
  state: string
  configure: (config: FakeConfig) => void
  calls: () => { argv: string[]; time: number }[]
  events: () => {
    event: string
    id: string
    attempt: number
    time: number
    code?: number
  }[]
  attempts: (id: string) => number
  attemptTimes: (id: string) => number[]
  updateConfig: (config: FakeConfig) => void
}

interface CliResult {
  code: number
  stdout: string
  stderr: string
}

function makeScenario(config: FakeConfig = {}): Scenario {
  const root = mkdtempSync(join(tmpdir(), 'audex-test-'))
  tempDirs.push(root)
  const state = join(root, 'state')
  mkdirSync(state, { recursive: true })
  const dest = join(root, 'dest')
  const fake = join(root, 'fake-yt-dlp')
  const configPath = join(state, 'config.json')

  const writeConfig = (cfg: FakeConfig): void =>
    writeFileSync(configPath, JSON.stringify(cfg, null, 2))

  writeFileSync(fake, fakeSource(process.execPath))
  chmodSync(fake, 0o755)
  writeConfig(config)

  const readLines = <T>(name: string): T[] => {
    const p = join(state, name)
    if (!existsSync(p)) return []
    return readFileSync(p, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as T)
  }

  return {
    root,
    dest,
    fake,
    state,
    configure: writeConfig,
    updateConfig: writeConfig,
    calls: () => readLines<{ argv: string[]; time: number }>('calls.log'),
    events: () =>
      readLines<{
        event: string
        id: string
        attempt: number
        time: number
        code?: number
      }>('events.log'),
    attempts: (id: string) => {
      const p = join(state, 'attempts', `${id}.txt`)
      return existsSync(p) ? Math.trunc(Number(readFileSync(p, 'utf8'))) : 0
    },
    attemptTimes: (id: string) =>
      readLines<{ id: string; attempt: number; time: number }>('attempts.log')
        .filter((entry) => entry.id === id)
        .map((entry) => entry.time),
  }
}

async function runCli(
  args: string[],
  env: Record<string, string> = {},
): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, ENTRY, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

function runScenario(
  s: Scenario,
  extraArgs: string[] = [],
  env: Record<string, string> = {},
): Promise<CliResult> {
  return runCli(['--yt-dlp', s.fake, ...extraArgs, PLAYLIST_URL, s.dest], {
    FAKE_DIR: s.state,
    ...env,
  })
}

function lines(stdout: string): string[] {
  expect(stdout.endsWith('\n')).toBe(true)
  return stdout.slice(0, -1).split('\n')
}

function expectLineMatch(actual: string, pattern: RegExp): void {
  expect(actual).toMatch(pattern)
}

function donePattern(i: number, total: number, id: string): RegExp {
  return new RegExp(`^done  ${i}/${total} ${id} \\d+\\.\\d+s$`, 'u')
}

function itemCalls(s: Scenario): { argv: string[]; time: number }[] {
  return s.calls().filter((c) => !c.argv.includes('--flat-playlist'))
}

function enumCalls(s: Scenario): { argv: string[]; time: number }[] {
  return s.calls().filter((c) => c.argv.includes('--flat-playlist'))
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const close = stat.lastIndexOf(')')
    const state = stat.slice(close + 2, close + 3)
    if (state === 'Z') return false
  } catch {
    // no /proc entry: treat as gone
    return false
  }
  return true
}

async function waitFor(
  check: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    // eslint-disable-next-line no-await-in-loop -- polling waits between checks
    await new Promise((r) => {
      setTimeout(r, 25)
    })
  }
  throw new Error(`timed out waiting for ${label}`)
}

describe('S1 invocation contract', () => {
  test('missing arguments is a usage error and writes nothing', async () => {
    const s = makeScenario({ entries: ['a'] })
    const noArgs = await runCli(['--yt-dlp', s.fake])
    expect(noArgs.code).toBe(2)
    expect(noArgs.stdout).toBe('')
    expect(noArgs.stderr).toBe(
      'error: missing required arguments: <playlist-url> <dest-dir>\n',
    )

    const oneArg = await runCli(['--yt-dlp', s.fake, PLAYLIST_URL])
    expect(oneArg.code).toBe(2)
    expect(oneArg.stdout).toBe('')
    expect(oneArg.stderr).toBe('error: missing required argument: <dest-dir>\n')

    const tooMany = await runCli([
      '--yt-dlp',
      s.fake,
      PLAYLIST_URL,
      s.dest,
      'extra',
    ])
    expect(tooMany.code).toBe(2)
    expect(tooMany.stdout).toBe('')
    expect(tooMany.stderr).toBe('error: unexpected argument: extra\n')

    expect(existsSync(s.dest)).toBe(false)
    expect(s.calls()).toEqual([])
  })

  test('help flags print usage to stdout and exit 0', async () => {
    const s = makeScenario()
    for (const flag of ['--help', '-h']) {
      // eslint-disable-next-line no-await-in-loop -- CLI runs are sequential
      const res = await runCli([flag])
      expect(res.code).toBe(0)
      expect(res.stdout).toBe(HELP_TEXT)
      expect(res.stderr).toBe('')
    }
    expect(s.calls()).toEqual([])
  })

  test('bad flags and bad numeric values are usage errors', async () => {
    const s = makeScenario({ entries: ['a'] })
    const cases: { args: string[]; stderr: string }[] = [
      { args: ['--bogus'], stderr: 'error: unknown flag: --bogus\n' },
      { args: ['--no-archive'], stderr: 'error: unknown flag: --no-archive\n' },
      { args: ['--jobs', '0'], stderr: 'error: invalid value for --jobs: 0\n' },
      { args: ['-j', 'abc'], stderr: 'error: invalid value for -j: abc\n' },
      {
        args: ['--jobs=1.5'],
        stderr: 'error: invalid value for --jobs: 1.5\n',
      },
      {
        args: ['--limit', '0'],
        stderr: 'error: invalid value for --limit: 0\n',
      },
      {
        args: ['--limit', '-2'],
        stderr: 'error: invalid value for --limit: -2\n',
      },
    ]
    for (const c of cases) {
      // eslint-disable-next-line no-await-in-loop -- CLI runs are sequential
      const res = await runCli([
        ...c.args,
        '--yt-dlp',
        s.fake,
        PLAYLIST_URL,
        s.dest,
      ])
      expect(res.code).toBe(2)
      expect(res.stdout).toBe('')
      expect(res.stderr).toBe(c.stderr)
    }
    const missingValue = await runCli([
      '--yt-dlp',
      s.fake,
      PLAYLIST_URL,
      s.dest,
      '--jobs',
    ])
    expect(missingValue.code).toBe(2)
    expect(missingValue.stdout).toBe('')
    expect(missingValue.stderr).toBe('error: flag --jobs requires a value\n')
    expect(existsSync(s.dest)).toBe(false)
    expect(s.calls()).toEqual([])
  })

  test('runtime errors exit 1: yt-dlp not found and dest not creatable', async () => {
    const s = makeScenario({ entries: ['a'] })
    const missingBin = await runCli([
      '--yt-dlp',
      '/nonexistent/yt-dlp',
      PLAYLIST_URL,
      s.dest,
    ])
    expect(missingBin.code).toBe(1)
    expect(missingBin.stdout).toBe('')
    expect(missingBin.stderr).toBe(
      'error: yt-dlp not found: /nonexistent/yt-dlp\n',
    )
    expect(existsSync(s.dest)).toBe(false)

    // A file where the dest dir should be makes mkdir fail.
    writeFileSync(s.dest, 'not a directory')
    const badDest = await runScenario(s)
    expect(badDest.code).toBe(1)
    expect(badDest.stdout).toBe('')
    expect(
      badDest.stderr.startsWith(
        'error: could not create destination directory:',
      ),
    ).toBe(true)
    expect(itemCalls(s)).toEqual([])
  })
})

describe('S2 single enumeration pass', () => {
  test('enumerates playlist exactly once with exact argv and downloads entries in order', async () => {
    const s = makeScenario({
      entries: ['a', 'b', 'c'],
      items: {
        a: { type: 'ok', title: 'Alpha' },
        b: { type: 'ok', title: 'Beta' },
        c: { type: 'ok', title: 'Gamma' },
      },
    })
    const res = await runScenario(s, ['--jobs', '1'])
    expect(res.code).toBe(0)
    expect(res.stderr).toBe('')
    const enums = enumCalls(s)
    expect(enums.length).toBe(1)
    expect(enums[0]!.argv).toEqual([
      '--flat-playlist',
      '-J',
      '--',
      PLAYLIST_URL,
    ])
    const items = itemCalls(s)
    expect(items.length).toBe(3)
    expect(items.map((c) => c.argv.at(-1))).toEqual([
      'https://www.youtube.com/watch?v=a',
      'https://www.youtube.com/watch?v=b',
      'https://www.youtube.com/watch?v=c',
    ])
  })

  test('empty playlist is a runtime error and writes nothing', async () => {
    const s = makeScenario({
      entries: [],
      enumerate: { entries: [], stderr: 'ERROR: playlist is empty\n' },
    })
    const res = await runScenario(s)
    expect(res.code).toBe(1)
    expect(res.stdout).toBe('')
    expect(res.stderr).toBe(
      'error: could not read playlist: ERROR: playlist is empty\n',
    )
    expect(existsSync(s.dest)).toBe(false)
    expect(itemCalls(s)).toEqual([])
    expect(enumCalls(s).length).toBe(1)
  })

  test('non-zero enumeration exit and unreadable JSON are runtime errors', async () => {
    const failed = makeScenario({
      enumerate: {
        exit: 1,
        rawStdout: '',
        stderr: '\nERROR: request failed\nsecond line\n',
      },
    })
    const res1 = await runScenario(failed)
    expect(res1.code).toBe(1)
    expect(res1.stdout).toBe('')
    expect(res1.stderr).toBe(
      'error: could not read playlist: ERROR: request failed\n',
    )
    expect(existsSync(failed.dest)).toBe(false)

    const badJson = makeScenario({
      enumerate: { rawStdout: 'not json', stderr: 'ERROR: weird output\n' },
    })
    const res2 = await runScenario(badJson)
    expect(res2.code).toBe(1)
    expect(res2.stdout).toBe('')
    expect(res2.stderr).toBe(
      'error: could not read playlist: ERROR: weird output\n',
    )
    expect(existsSync(badJson.dest)).toBe(false)
  })
})

describe('S3 bounded parallel workers and dynamic queue', () => {
  test('observed max concurrency equals jobs and never exceeds it', async () => {
    const entries = ['a', 'b', 'c', 'd', 'e', 'f']
    const items: Record<string, ItemBehavior> = {}
    for (const id of entries) items[id] = { type: 'ok', sleep: 150 }
    const s = makeScenario({ entries, items })

    const res = await runScenario(s, ['--jobs', '3'])
    expect(res.code).toBe(0)
    expect(res.stderr).toBe('')
    expect(res.stdout.trim().split('\n').at(-1)).toBe(
      'summary ok=6 failed=0 skipped=0 total=6',
    )

    const events = s.events()
    let active = 0
    let max = 0
    for (const e of events) {
      if (e.event === 'start') {
        active++
        max = Math.max(max, active)
      } else if (e.event === 'end') {
        active--
      }
    }
    expect(active).toBe(0)
    expect(max).toBe(3)
  })

  test('free worker takes next item immediately (dynamic queue)', async () => {
    const s = makeScenario({
      entries: ['long', 'short1', 'short2'],
      items: {
        long: { type: 'ok', sleep: 500 },
        short1: { type: 'ok', sleep: 20 },
        short2: { type: 'ok', sleep: 20 },
      },
    })
    const res = await runScenario(s, ['--jobs', '2'])
    expect(res.code).toBe(0)
    const events = s.events()
    const longEnd = events.find(
      (e) => e.event === 'end' && e.id === 'long',
    )!.time
    const short2Start = events.find(
      (e) => e.event === 'start' && e.id === 'short2',
    )!.time
    expect(short2Start).toBeLessThan(longEnd)
  })
})

describe('S5 naming and output location', () => {
  test('zero-padded playlist index and --limit keep playlist positions', async () => {
    const entries = Array.from({ length: 10 }, (_, i) => `id${i + 1}`)
    const items: Record<string, ItemBehavior> = {}
    entries.forEach(
      (id, i) => (items[id] = { type: 'ok', title: `Song ${i + 1}` }),
    )
    const s = makeScenario({ entries, items })

    const res = await runScenario(s, ['--limit', '7', '--jobs', '1'])
    expect(res.code).toBe(0)
    expect(res.stderr).toBe('')
    expect(readdirSync(s.dest).toSorted()).toEqual(
      Array.from(
        { length: 7 },
        (_, i) => `${String(i + 1).padStart(3, '0')} - Song ${i + 1}.m4a`,
      ).toSorted(),
    )
    const itemsCalls = itemCalls(s)
    expect(itemsCalls.length).toBe(7)
    expect(itemsCalls[6]!.argv[itemsCalls[6]!.argv.indexOf('-o') + 1]).toBe(
      '007 - %(title)s.%(ext)s',
    )
    expect(res.stdout.trim().split('\n').at(-1)).toBe(
      'summary ok=7 failed=0 skipped=0 total=7',
    )
  })

  test('skipped index still numbers the following downloads by playlist position', async () => {
    const s = makeScenario({
      entries: ['a', 'b'],
      items: { a: { type: 'ok', title: 'A' }, b: { type: 'ok', title: 'B' } },
    })
    // Existing audio for index 1 makes item 1 a skip before spawning.
    mkdirSync(s.dest, { recursive: true })
    writeFileSync(join(s.dest, '001 - A.m4a'), 'existing')

    const res = await runScenario(s, ['--jobs', '1'])
    expect(res.code).toBe(0)
    const out = lines(res.stdout)
    expect(out[0]).toBe('skip  1/2 a')
    expect(out[1]).toBe('start 2/2 b')
    expectLineMatch(out[2]!, donePattern(2, 2, 'b'))
    expect(out[3]).toBe('summary ok=1 failed=0 skipped=1 total=2')
    expect(readdirSync(s.dest).toSorted()).toEqual([
      '001 - A.m4a',
      '002 - B.m4a',
    ])
  })
})

describe('S6 resume from audio files, no state file', () => {
  test('pre-existing <NNN> - file skips item with zero item children spawned', async () => {
    const s = makeScenario({
      entries: ['a', 'b', 'c'],
      items: {
        a: { type: 'ok', title: 'A' },
        b: { type: 'ok', title: 'B' },
        c: { type: 'ok', title: 'C' },
      },
    })
    mkdirSync(s.dest, { recursive: true })
    writeFileSync(join(s.dest, '002 - Whatever title.m4a'), 'existing audio')

    const res = await runScenario(s, ['--jobs', '1'])
    expect(res.code).toBe(0)
    expect(res.stderr).toBe('')
    const out = lines(res.stdout)
    expect(out.length).toBe(6)
    expect(out[0]).toBe('skip  2/3 b')
    expect(out[1]).toBe('start 1/3 a')
    expectLineMatch(out[2]!, donePattern(1, 3, 'a'))
    expect(out[3]).toBe('start 3/3 c')
    expectLineMatch(out[4]!, donePattern(3, 3, 'c'))
    expect(out[5]).toBe('summary ok=2 failed=0 skipped=1 total=3')

    const itemArgs = itemCalls(s).map((c) => c.argv.at(-1))
    expect(itemArgs).toEqual([
      'https://www.youtube.com/watch?v=a',
      'https://www.youtube.com/watch?v=c',
    ])
  })

  test('run with only pre-existing files spawns no item child at all', async () => {
    const s = makeScenario({
      entries: ['a', 'b'],
      items: { a: { type: 'ok' }, b: { type: 'ok' } },
    })
    mkdirSync(s.dest, { recursive: true })
    writeFileSync(join(s.dest, '001 - A.m4a'), 'existing')
    writeFileSync(join(s.dest, '002 - B.m4a'), 'existing')

    const res = await runScenario(s)
    expect(res.code).toBe(0)
    expect(res.stderr).toBe('')
    expect(lines(res.stdout)).toEqual([
      'skip  1/2 a',
      'skip  2/2 b',
      'summary ok=0 failed=0 skipped=2 total=2',
    ])
    expect(itemCalls(s)).toEqual([])
    expect(enumCalls(s).length).toBe(1)
  })

  test('a full run leaves only audio files in dest-dir (no .txt or state file)', async () => {
    const s = makeScenario({
      entries: ['a', 'b'],
      items: {
        a: { type: 'ok', title: 'One' },
        b: { type: 'ok', title: 'Two' },
      },
    })
    const res = await runScenario(s, ['--jobs', '1'])
    expect(res.code).toBe(0)
    const names = readdirSync(s.dest).toSorted()
    expect(names).toEqual(['001 - One.m4a', '002 - Two.m4a'])
    expect(names.some((n) => n.endsWith('.txt'))).toBe(false)
  })
})

describe('S8 per-item argv', () => {
  test('exact argv order, no archive flag, no shell interpolation', async () => {
    const s = makeScenario({ entries: ['abc'], items: { abc: { type: 'ok' } } })
    const res = await runScenario(s, ['--jobs', '1'])
    expect(res.code).toBe(0)
    const calls = itemCalls(s)
    expect(calls.length).toBe(1)
    expect(calls[0]!.argv).toEqual([
      '--no-overwrites',
      '--newline',
      '--no-playlist',
      '-f',
      'bestaudio[ext=m4a]/bestaudio',
      '-P',
      s.dest,
      '-o',
      '001 - %(title)s.%(ext)s',
      '--',
      'https://www.youtube.com/watch?v=abc',
    ])
    const forbidden = [
      '-x',
      '--extract-audio',
      '--audio-format',
      '--recode-video',
      '--merge-output-format',
      '--remux-video',
      '--download-archive',
      '--concurrent-fragments',
    ]
    for (const flag of forbidden) {
      expect(calls[0]!.argv).not.toContain(flag)
    }
  })
})

describe('S9 progress and final output', () => {
  test('exact line shapes, summary and exit 1 when any item failed', async () => {
    const s = makeScenario({
      entries: ['ok1', 'skip1', 'fail1'],
      items: {
        ok1: { type: 'ok', title: 'Ok' },
        skip1: { type: 'archive' },
        fail1: { type: 'permanent', stderr: 'ERROR: Video unavailable' },
      },
    })
    const res = await runScenario(s, ['--jobs', '1'])
    expect(res.code).toBe(1)
    expect(res.stderr).toBe('')
    const out = lines(res.stdout)
    expect(out.length).toBe(7)
    expect(out[0]).toBe('start 1/3 ok1')
    expectLineMatch(out[1]!, donePattern(1, 3, 'ok1'))
    expect(out[2]).toBe('start 2/3 skip1')
    expect(out[3]).toBe('skip  2/3 skip1')
    expect(out[4]).toBe('start 3/3 fail1')
    expect(out[5]).toBe('fail  3/3 fail1 ERROR: Video unavailable')
    expect(out[6]).toBe('summary ok=1 failed=1 skipped=1 total=3')
  })

  test('exit 0 when failed=0, and already-downloaded output is skip', async () => {
    const s = makeScenario({
      entries: ['a', 'b'],
      items: { a: { type: 'ok', title: 'A' }, b: { type: 'downloaded' } },
    })
    const res = await runScenario(s, ['--jobs', '1'])
    expect(res.code).toBe(0)
    expect(res.stderr).toBe('')
    const out = lines(res.stdout)
    expect(out[0]).toBe('start 1/2 a')
    expectLineMatch(out[1]!, donePattern(1, 2, 'a'))
    expect(out[2]).toBe('start 2/2 b')
    expect(out[3]).toBe('skip  2/2 b')
    expect(out[4]).toBe('summary ok=1 failed=0 skipped=1 total=2')
  })

  test('failure reason is first non-empty line and truncated to 200 chars', async () => {
    const longLine = 'ERROR: Video unavailable ' + 'x'.repeat(240)
    const s = makeScenario({
      entries: ['p1', 'p2'],
      items: {
        p1: {
          type: 'permanent',
          stderr: '\n\nERROR: Video unavailable\nsecond line',
        },
        p2: { type: 'permanent', stderr: longLine },
      },
    })
    const res = await runScenario(s, ['--jobs', '1'])
    expect(res.code).toBe(1)
    const out = lines(res.stdout)
    expect(out[0]).toBe('start 1/2 p1')
    expect(out[1]).toBe('fail  1/2 p1 ERROR: Video unavailable')
    expect(out[2]).toBe('start 2/2 p2')
    expect(out[3]).toBe(`fail  2/2 p2 ${longLine.slice(0, 200)}`)
    expect(out[3]!.slice('fail  2/2 p2 '.length).length).toBe(200)
    expect(out[4]).toBe('summary ok=0 failed=2 skipped=0 total=2')
  })

  test('yt-dlp progress output is never forwarded', async () => {
    const s = makeScenario({
      entries: ['a'],
      items: { a: { type: 'archive' } },
    })
    const res = await runScenario(s, ['--jobs', '1'])
    expect(res.stdout).not.toContain('[download]')
    expect(res.stdout).toBe(
      'start 1/1 a\nskip  1/1 a\nsummary ok=0 failed=0 skipped=1 total=1\n',
    )
  })
})

describe('S10 retries and classification', () => {
  test('all permanent failure patterns fail immediately without retry (case-insensitive)', async () => {
    const patterns = [
      'Video Unavailable',
      'PRIVATE VIDEO',
      'members-only',
      'This video has been removed',
      'copyright strike',
      'Sign in to confirm your age',
      'Not available in your country',
      'Requested format is not available',
    ]
    const entries = patterns.map((_, i) => `p${i + 1}`)
    const items: Record<string, ItemBehavior> = {}
    patterns.forEach((pattern, i) => {
      items[`p${i + 1}`] = { type: 'permanent', stderr: `ERROR: ${pattern}` }
    })
    const s = makeScenario({ entries, items })
    const res = await runScenario(s, ['--jobs', '1'])
    expect(res.code).toBe(1)
    expect(res.stderr).toBe('')
    for (let i = 0; i < patterns.length; i++) {
      const id = `p${i + 1}`
      expect(s.attempts(id)).toBe(1)
    }
    const out = lines(res.stdout)
    expect(out.length).toBe(entries.length * 2 + 1)
    expect(out.at(-1)).toBe(
      `summary ok=0 failed=${entries.length} skipped=0 total=${entries.length}`,
    )
    for (let i = 0; i < patterns.length; i++) {
      expect(out[i * 2]).toBe(`start ${i + 1}/${entries.length} p${i + 1}`)
      expect(out[i * 2 + 1]).toBe(
        `fail  ${i + 1}/${entries.length} p${i + 1} ERROR: ${patterns[i]}`,
      )
    }
  })

  test('transient failure succeeds on attempt 2 after 1s delay', async () => {
    const s = makeScenario({
      entries: ['t'],
      items: {
        t: {
          type: 'transient',
          failUntil: 1,
          title: 'T',
          stderr: 'ERROR: network timeout',
        },
      },
    })
    const started = Date.now()
    const res = await runScenario(s, ['--jobs', '1'])
    const elapsed = Date.now() - started
    expect(res.code).toBe(0)
    expect(res.stderr).toBe('')
    expect(s.attempts('t')).toBe(2)
    const out = lines(res.stdout)
    expect(out[0]).toBe('start 1/1 t')
    expectLineMatch(out[1]!, donePattern(1, 1, 't'))
    const seconds = Number(out[1]!.split(' ').at(-1)!.slice(0, -1))
    expect(seconds).toBeGreaterThanOrEqual(1.0)
    expect(out[2]).toBe('summary ok=1 failed=0 skipped=0 total=1')
    expect(elapsed).toBeGreaterThanOrEqual(950)
    const times = s.attemptTimes('t')
    expect(times.length).toBe(2)
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(950)
  })

  test('transient failure is retried exactly twice (3 attempts) with 1s then 3s', async () => {
    const s = makeScenario({
      entries: ['tt'],
      items: {
        tt: {
          type: 'transient',
          failUntil: 99,
          stderr: 'ERROR: transient boom',
        },
      },
    })
    const started = Date.now()
    const res = await runScenario(s, ['--jobs', '1'])
    const elapsed = Date.now() - started
    expect(res.code).toBe(1)
    expect(res.stderr).toBe('')
    expect(s.attempts('tt')).toBe(3)
    const out = lines(res.stdout)
    expect(out[0]).toBe('start 1/1 tt')
    expect(out[1]).toBe('fail  1/1 tt ERROR: transient boom')
    expect(out[2]).toBe('summary ok=0 failed=1 skipped=0 total=1')
    expect(elapsed).toBeGreaterThanOrEqual(4000)
    const times = s.attemptTimes('tt')
    expect(times.length).toBe(3)
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(950)
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(2950)
  }, 20000)

  test('permanent error on retry fails immediately without a third attempt', async () => {
    const s = makeScenario({
      entries: ['mix'],
      items: {
        mix: {
          type: 'transient',
          failUntil: 99,
          stderr: 'ERROR: network timeout',
          stderr2: 'ERROR: Private video',
        },
      },
    })
    const res = await runScenario(s, ['--jobs', '1'])
    expect(res.code).toBe(1)
    expect(res.stderr).toBe('')
    expect(s.attempts('mix')).toBe(2)
    const out = lines(res.stdout)
    expect(out[1]).toBe('fail  1/1 mix ERROR: Private video')
  })

  test("one item's failure does not stop the others", async () => {
    const s = makeScenario({
      entries: ['bad', 'good'],
      items: {
        bad: { type: 'permanent', stderr: 'ERROR: Video unavailable' },
        good: { type: 'ok', title: 'Good' },
      },
    })
    const res = await runScenario(s, ['--jobs', '1'])
    expect(res.code).toBe(1)
    expect(s.attempts('bad')).toBe(1)
    expect(s.attempts('good')).toBe(1)
    expect(readdirSync(s.dest)).toEqual(['002 - Good.m4a'])
    expect(res.stdout.trim().split('\n').at(-1)).toBe(
      'summary ok=1 failed=1 skipped=0 total=2',
    )
  })
})

describe('S11 interruption', () => {
  test('SIGINT kills child and grandchild, stops new items, prints interrupted, exits 130', async () => {
    const s = makeScenario({
      entries: ['long', 'after'],
      items: { long: { type: 'long' }, after: { type: 'ok' } },
    })
    const proc = Bun.spawn(
      [
        process.execPath,
        ENTRY,
        '--yt-dlp',
        s.fake,
        '--jobs',
        '1',
        PLAYLIST_URL,
        s.dest,
      ],
      {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, FAKE_DIR: s.state },
      },
    )
    const readyPath = join(s.state, 'ready-long.json')
    await waitFor(() => existsSync(readyPath), 5000, 'long item ready')
    const ready = JSON.parse(readFileSync(readyPath, 'utf8')) as {
      childPid: number
      grandchildPid: number
    }
    expect(isAlive(ready.childPid)).toBe(true)
    expect(isAlive(ready.grandchildPid)).toBe(true)

    process.kill(proc.pid, 'SIGINT')
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(code).toBe(130)
    expect(stderr).toBe('interrupted\n')
    expect(stdout).toBe('start 1/2 long\n')
    expect(stdout).not.toContain('summary')
    expect(itemCalls(s).length).toBe(1)
    expect(itemCalls(s)[0]!.argv.at(-1)).toBe(
      'https://www.youtube.com/watch?v=long',
    )

    await waitFor(
      () => !isAlive(ready.childPid) && !isAlive(ready.grandchildPid),
      2000,
      'processes gone',
    )
  }, 15000)

  test('SIGTERM kills every live child group and leaves no grandchild behind', async () => {
    const s = makeScenario({
      entries: ['long1', 'long2', 'after'],
      items: {
        long1: { type: 'long' },
        long2: { type: 'long' },
        after: { type: 'ok' },
      },
    })
    const proc = Bun.spawn(
      [
        process.execPath,
        ENTRY,
        '--yt-dlp',
        s.fake,
        '--jobs',
        '2',
        PLAYLIST_URL,
        s.dest,
      ],
      {
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, FAKE_DIR: s.state },
      },
    )
    const ready1 = join(s.state, 'ready-long1.json')
    const ready2 = join(s.state, 'ready-long2.json')
    await waitFor(
      () => existsSync(ready1) && existsSync(ready2),
      5000,
      'both long items ready',
    )
    const pids = [
      JSON.parse(readFileSync(ready1, 'utf8')),
      JSON.parse(readFileSync(ready2, 'utf8')),
    ] as { childPid: number; grandchildPid: number }[]
    for (const p of pids) {
      expect(isAlive(p.childPid)).toBe(true)
      expect(isAlive(p.grandchildPid)).toBe(true)
    }

    process.kill(proc.pid, 'SIGTERM')
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(code).toBe(130)
    expect(stderr).toBe('interrupted\n')
    expect(stdout).not.toContain('summary')
    expect(
      stdout
        .split('\n')
        .filter((l) => l.startsWith('start '))
        .toSorted(),
    ).toEqual(['start 1/3 long1', 'start 2/3 long2'])
    expect(stdout).not.toContain('after')
    expect(
      itemCalls(s)
        .map((c) => c.argv.at(-1))
        .toSorted(),
    ).toEqual([
      'https://www.youtube.com/watch?v=long1',
      'https://www.youtube.com/watch?v=long2',
    ])

    for (const p of pids) {
      // eslint-disable-next-line no-await-in-loop -- wait for each process tree in turn
      await waitFor(
        () => !isAlive(p.childPid) && !isAlive(p.grandchildPid),
        2000,
        `pids ${p.childPid}/${p.grandchildPid} gone`,
      )
    }
  }, 15000)
})
