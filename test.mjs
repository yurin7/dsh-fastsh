import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, readSettings, FASTSH_RELEASE, FASTSH_SHA256 } from './index.js'

function harness(opts = {}) {
  const tools = new Map()
  const guards = []
  const spawns = []
  const effects = []
  const logs = []
  const logsObject = { info: (...x) => logs.push(['info', ...x]), warn: (...x) => logs.push(['warn', ...x]), error: (...x) => logs.push(['error', ...x]), debug: () => {} }
  const ctx = {
    get(service) { return service in ctx ? ctx[service] : undefined },
    logger() { return logsObject },
    effect(fn) { effects.push(fn()) },
    tools: {
      register(def) { tools.set(def.name, def); return () => tools.delete(def.name) },
      guard(fn) { guards.push(fn); return () => {} },
    },
    workingDirectory: { async ensure() { return 'C:\\ws' } },
    sandboxPolicy: { resolve() { return { mode: opts.mode ?? 'danger-full-access' } } },
    subprocess: {
      spawn(spec) {
        spawns.push(spec)
        if (spec.argv[0] === opts.failExecutable) throw new Error('spawn boom')
        return {
          done: Promise.resolve(opts.outcome ?? { exitCode: 0, signal: null }),
          collected: {
            stdout: { readFrom() { return { text: opts.stdout ?? 'out', nextOffset: 3, lossy: false } } },
            stderr: { readFrom() { return { text: opts.stderr ?? '', nextOffset: 0, lossy: false } } },
          },
        }
      },
    },
  }
  apply(ctx, opts.config ?? { executable: process.env.SystemRoot + '\\System32\\choice.exe' })
  return { ctx, tools, guards, spawns, effects, logs }
}

const SIGNAL = new AbortController().signal
const SESSION = { signal: SIGNAL, agent: { session: {} } }

test('registers two native tools with schema-valid definitions', () => {
  const h = harness()
  assert.deepEqual([...h.tools.keys()].sort(), ['fastsh_run', 'fastsh_run_batch'])
  for (const def of h.tools.values()) {
    assert.equal(def.parameters.type, 'object')
    assert.ok(Array.isArray(def.parameters.required))
    assert.equal(typeof def.output.render, 'function')
    assert.equal(typeof def.execute, 'function')
  }
})

test('run defaults cwd to the session workspace and passes argv through', async () => {
  const h = harness({ stdout: 'hello\n' })
  const value = await h.tools.get('fastsh_run').execute({ cmd: 'echo hello' }, SESSION)
  assert.equal(value.stdout, 'hello\n')
  assert.equal(value.cwd, 'C:\\ws')
  assert.deepEqual(h.spawns[0].argv, [h.spawns[0].argv[0], 'run', '--quiet', '--cwd', 'C:\\ws', '--timeout-ms', '120000', '--', 'echo hello'])
  assert.equal(h.spawns[0].cwd, 'C:\\ws')
  assert.equal(h.spawns[0].stdio.stdin, 'ignore')
  assert.deepEqual(h.spawns[0].env, { FASTSH_NO_METRICS: '1' })
})

test('relative cwd resolves against session workspace for fastsh', async () => {
  const h = harness()
  await h.tools.get('fastsh_run').execute({ cmd: 'pwd', cwd: 'sub/dir' }, SESSION)
  assert.ok(h.spawns[0].argv.includes('C:\\ws\\sub\\dir'))
  assert.equal(h.spawns[0].cwd, 'C:\\ws')
})

test('batch sends cmds JSON on stdin and honors concurrency flag', async () => {
  const h = harness()
  await h.tools.get('fastsh_run_batch').execute({ cmds: ['echo A', 'echo B'], timeout_ms: 5000, max_concurrency: 2 }, SESSION)
  assert.equal(h.spawns[0].argv.includes('--stdin'), true)
  assert.deepEqual(JSON.parse(h.spawns[0].stdio.stdin.data), ['echo A', 'echo B'])
  assert.equal(h.spawns[0].argv.includes('--max-concurrency'), true)
  assert.equal(h.spawns[0].argv[h.spawns[0].argv.indexOf('--max-concurrency') + 1], '2')
})

test('non-full-access sessions are denied by the guard', () => {
  const h = harness({ mode: 'workspace-write' })
  const decision = h.guards[0]({ name: 'fastsh_run', agent: { session: {} } })
  assert.match(decision, /outside the DSH file sandbox/)
  assert.match(h.guards[0]({ name: 'fastsh_run', agent: undefined }), /outside the DSH file sandbox/)
})

test('non-zero exits are returned as values, not thrown', async () => {
  const h = harness({ outcome: { exitCode: 1, signal: null }, stderr: 'rg: invalid pattern' })
  const value = await h.tools.get('fastsh_run').execute({ cmd: 'rg x' }, SESSION)
  assert.equal(value.exitCode, 1)
  assert.equal(h.tools.get('fastsh_run').output.render({}, value)[0].text.includes('[exit code: 1]'), true)
})

test('empty cmds is rejected and invalid timeout is rejected', async () => {
  const h = harness()
  await assert.rejects(h.tools.get('fastsh_run_batch').execute({ cmds: [] }, SESSION), /at least one command/)
  await assert.rejects(h.tools.get('fastsh_run').execute({ cmd: 'x', timeout_ms: 0 }, SESSION), /positive integer/)
  await assert.rejects(h.tools.get('fastsh_run').execute({ cmd: 'x', timeout_ms: 600001 }, SESSION), /at most 600000/)
})

test('batch sends cmds JSON on stdin, per-command timeout is one flag, and spawn cwd stays session', async () => {
  const h = harness()
  await h.tools.get('fastsh_run_batch').execute({ cmds: ['echo A', 'sleep 2'], cwd: 'C:/Windows' }, SESSION)
  const argv = h.spawns[0].argv
  assert.equal(argv.filter((a) => a === '--timeout-ms').length, 1)
  assert.equal(h.spawns[0].cwd, 'C:\\ws')
  assert.ok(argv.includes('C:/Windows'))
})

test('configured binary is checked only when a tool is called', async () => {
  const h = harness({ config: { executable: 'C:\\not-installed\\fastsh.exe' } })
  assert.equal(h.tools.size, 2)
  assert.equal(h.spawns.length, 0)
  await assert.rejects(h.tools.get('fastsh_run').execute({ cmd: 'echo x' }, SESSION), /binary is not available/)
})

test('a binary with an unrecognised digest is not executed; the replacement is checked before publication', async () => {
  const { mkdtemp, rm, writeFile, readdir } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fastsh-provision-'))
  const original = globalThis.fetch
  try {
    await writeFile(join(dir, 'fastsh.exe'), 'tampered')
    globalThis.fetch = async () => new Response(`${"0".repeat(64)}  fastsh-windows-x86_64.exe\n`)
    const h = harness({ config: { installDir: dir } })
    await assert.rejects(h.tools.get('fastsh_run').execute({ cmd: 'echo x' }, SESSION), /reports 0{64} .* pins/)
    assert.deepEqual(await readdir(dir), ['fastsh.exe'])
    assert.equal(h.spawns.length, 0)
  } finally {
    globalThis.fetch = original
    await rm(dir, { recursive: true, force: true })
  }
})

test('an optional install directory must be absolute; an explicit executable still wins', () => {
  assert.throws(() => readSettings({ installDir: 'relative' }), /installDir must be an absolute directory/)
  assert.throws(() => readSettings({ executable: 'fastsh.exe' }), /executable must be an absolute path/)
  assert.equal(readSettings({ executable: process.env.SystemRoot + '\\System32\\choice.exe' }).executable.endsWith('choice.exe'), true)
})

test('a failed provision leaves no partial executable and retries on the next call', async () => {
  const { mkdtemp, rm, readdir } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fastsh-provision-'))
  const original = globalThis.fetch
  try {
    let requests = 0
    globalThis.fetch = async () => { requests++; throw new Error('network unavailable') }
    const h = harness({ config: { installDir: dir } })
    await assert.rejects(h.tools.get('fastsh_run').execute({ cmd: 'echo x' }, SESSION), /network unavailable/)
    await assert.rejects(h.tools.get('fastsh_run').execute({ cmd: 'echo x' }, SESSION), /network unavailable/)
    assert.equal(requests, 2)
    assert.deepEqual(await readdir(dir), [])
    for (const fn of h.effects) await fn()
  } finally {
    globalThis.fetch = original
    await rm(dir, { recursive: true, force: true })
  }
})
