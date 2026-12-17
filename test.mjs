import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { apply, readSettings, digestFromChecksums, resolveLatestRelease, FASTSH_LATEST_URL, FASTSH_DOWNLOAD_BASE } from './index.js'

function harness(opts = {}) {
  const tools = new Map()
  const guards = []
  const spawns = []
  const effects = []
  const logs = []
  const listeners = new Map()
  const agentScopes = []
  const state = { mode: opts.mode ?? 'danger-full-access' }
  const liveAgents = [...(opts.agents ?? [])]
  const emit = (event, ...args) => {
    for (const listener of listeners.get(event) ?? []) listener(...args)
  }
  const createAgentScope = () => {
    const scope = {
      agents: { list: () => [...liveAgents], get: (id) => liveAgents.find((agent) => agent.session.id === id) },
      effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
      on(event, listener) { (listeners.get(event) ?? listeners.set(event, []).get(event)).push(listener); return () => {} },
    }
    agentScopes.push(scope)
    return scope
  }
  const logsObject = { info: (...x) => logs.push(['info', ...x]), warn: (...x) => logs.push(['warn', ...x]), error: (...x) => logs.push(['error', ...x]), debug: () => {} }
  const ctx = {
    get(service) { return service in ctx ? ctx[service] : undefined },
    logger() { return logsObject },
    effect(fn) { effects.push(fn()) },
    inject(dependencies, fn) {
      assert.deepEqual(dependencies, ['agents'])
      if (opts.agents === undefined) return
      return fn(createAgentScope())
    },
    tools: {
      register(def) { tools.set(def.name, def); return () => tools.delete(def.name) },
      guard(fn) { guards.push(fn); return () => {} },
    },
    workingDirectory: { async ensure() { return 'C:\\ws' } },
    sandboxPolicy: { resolve() { return { mode: state.mode } } },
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
  return { ctx, tools, guards, spawns, effects, logs, state, liveAgents, emit, agentScopes }
}

function agentWithRestrictions(id = 'session-1') {
  const restrictions = []
  const agent = {
    session: { id },
    ctx: { tools: { restrict(filter) {
      const item = { filter, disposed: false, dispose() {
        if (item.disposed) return
        item.disposed = true
        restrictions.splice(restrictions.indexOf(item), 1)
      } }
      restrictions.push(item)
      return item.dispose
    } } },
  }
  return { agent, restrictions }
}

async function whenReady() {
  // fs.stat is promise-backed for the configured test executable.
  await new Promise((resolve) => setTimeout(resolve, 25))
}


const settle = () => new Promise((resolve) => setTimeout(resolve, 25))

test('full-access: hides native pwsh for each Agent once fastsh is runnable; leaves other utilities alone', async () => {
  const first = agentWithRestrictions('session-a')
  const second = agentWithRestrictions('session-b')
  const h = harness({ agents: [first.agent, second.agent] })
  await settle()
  assert.deepEqual(first.restrictions.map((r) => r.filter), [{ deny: ['pwsh'] }])
  assert.deepEqual(second.restrictions.map((r) => r.filter), [{ deny: ['pwsh'] }])
  assert.deepEqual([...h.tools.keys()].sort(), ['fastsh_run', 'fastsh_run_batch'])
  // Tool calls still work after adding the mask.
  const value = await h.tools.get('fastsh_run').execute({ cmd: 'echo hello' }, SESSION)
  assert.equal(value.exitCode, 0)
  assert.equal(second.restrictions.length, 1, 're-sync does not duplicate the mask')
})

test('sandboxed sessions: hides fastsh but leaves native pwsh visible for confined work', async () => {
  const { agent, restrictions } = agentWithRestrictions()
  const h = harness({ agents: [agent], mode: 'workspace-write' })
  await settle()
  assert.deepEqual(restrictions.map((r) => r.filter), [{ deny: ['fastsh_run', 'fastsh_run_batch'] }])
  assert.equal(h.guards[0]({ name: 'fastsh_run', agent }), 'fastsh runs outside the DSH file sandbox. Use the built-in grep, glob, or read in this session.')
  assert.equal(h.guards[0]({ name: 'pwsh', agent }), undefined)
})

test('mode switches replace the mask and stale native calls are rejected in both directions', async () => {
  const { agent, restrictions } = agentWithRestrictions()
  const h = harness({ agents: [agent] })
  await settle()
  assert.deepEqual(restrictions.map((r) => r.filter), [{ deny: ['pwsh'] }])
  assert.match(h.guards[0]({ name: 'pwsh', agent }), /fastsh is the default shell in this full-access session/)
  assert.equal(h.guards[0]({ name: 'fastsh_run', agent }), undefined)
  h.state.mode = 'workspace-write'
  h.emit('session/event', agent.session, { type: 'sandbox/mode' })
  assert.deepEqual(restrictions.map((r) => r.filter), [{ deny: ['fastsh_run', 'fastsh_run_batch'] }])
  assert.match(h.guards[0]({ name: 'fastsh_run', agent }), /outside the DSH file sandbox/)
  assert.equal(h.guards[0]({ name: 'pwsh', agent }), undefined)
  h.state.mode = 'danger-full-access'
  h.emit('session/event', agent.session, { type: 'sandbox/mode' })
  assert.deepEqual(restrictions.map((r) => r.filter), [{ deny: ['pwsh'] }])
})

test('agent disposal and plugin unload release the masks without touching real tools', async () => {
  const { agent, restrictions } = agentWithRestrictions()
  const h = harness({ agents: [agent] })
  await settle()
  assert.equal(restrictions.length, 1)
  h.emit('agent/disposed', { agent })
  assert.equal(restrictions.length, 0)
  const fresh = agentWithRestrictions('session-fresh')
  h.liveAgents.push(fresh.agent)
  h.emit('agent/created', { agent: fresh.agent })
  assert.equal(fresh.restrictions.length, 1)
  for (const dispose of h.effects) if (typeof dispose === 'function') dispose()
  assert.equal(fresh.restrictions.length, 0)
})

test('an unavailable fastsh executable never hides the last working shell', async () => {
  const { agent, restrictions } = agentWithRestrictions()
  const h = harness({ agents: [agent], config: { executable: 'C:\\missing-fastsh-for-test\\fastsh.exe' } })
  await settle()
  assert.equal(restrictions.length, 0)
  assert.equal(h.guards[0]({ name: 'pwsh', agent }), undefined)
  await assert.rejects(h.tools.get('fastsh_run').execute({ cmd: 'echo x' }, SESSION), /binary is not available/)
  assert.equal(restrictions.length, 0)
})

test('restores native pwsh if a previously working fastsh binary disappears', async () => {
  const { mkdtemp, rm, copyFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fastsh-missing-'))
  try {
    const executable = join(dir, 'fastsh.exe')
    await copyFile(process.env.SystemRoot + '\\System32\\choice.exe', executable)
    const { agent, restrictions } = agentWithRestrictions()
    const h = harness({ agents: [agent], config: { executable } })
    await settle()
    assert.deepEqual(restrictions.map((r) => r.filter), [{ deny: ['pwsh'] }])
    await rm(executable)
    await assert.rejects(h.tools.get('fastsh_run').execute({ cmd: 'echo x' }, SESSION), /binary is not available/)
    assert.equal(restrictions.length, 0)
    assert.equal(h.guards[0]({ name: 'pwsh', agent }), undefined)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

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

test('advertises fastsh as the default Windows shell without hijacking PowerShell-specific work', () => {
  const h = harness()
  for (const def of h.tools.values()) {
    assert.equal(def.guidance.section, 'tool:fastsh')
    assert.equal(def.guidance.order, 'TOOL_PWSH')
    assert.ok(def.guidance.retirement.length > 0)
    assert.match(def.description, /default Windows shell tool/i)
  }
  assert.equal(h.tools.get('fastsh_run').guidance, h.tools.get('fastsh_run_batch').guidance)
  assert.match(h.tools.get('fastsh_run').guidance.text, /^fastsh_run is the default shell tool on Windows\./)
  assert.match(h.tools.get('fastsh_run').guidance.text, /invoke pwsh through fastsh_run, for example pwsh -NoProfile -Command/)
  assert.match(h.tools.get('fastsh_run').guidance.text, /native pwsh tool is hidden while fastsh is active in a full-access session/)
  assert.match(h.tools.get('fastsh_run').guidance.text, /fastsh_run_batch for several independent commands/)
})

test('regression: native registration still includes shell-preference guidance after a plugin reload', () => {
  for (let i = 0; i < 2; i++) {
    const h = harness()
    assert.equal(h.tools.get('fastsh_run').guidance.section, 'tool:fastsh')
    assert.ok(h.tools.get('fastsh_run').guidance.text.includes('fastsh_run is the default shell tool'))
    for (const dispose of h.effects) dispose()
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

function validResponse(url, release, bytes) {
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (url === FASTSH_LATEST_URL) return new Response(null, { status: 302, headers: { location: `/QwinkleTee/fastsh/releases/tag/${release}` } })
  if (url === `${FASTSH_DOWNLOAD_BASE}/${release}/SHA256SUMS.txt`) return new Response(`${digest}  fastsh-windows-x86_64.exe\n`)
  if (url === `${FASTSH_DOWNLOAD_BASE}/${release}/fastsh-windows-x86_64.exe`) return new Response(bytes)
  return new Response('missing', { status: 404 })
}

test('latest release comes from GitHub redirect; checksum parsing accepts only the named asset', async () => {
  const signal = new AbortController().signal
  const realFetch = globalThis.fetch
  try {
    globalThis.fetch = async (url, options) => {
      assert.equal(url, FASTSH_LATEST_URL)
      assert.equal(options.method, 'HEAD')
      return new Response(null, { status: 302, headers: { location: '/QwinkleTee/fastsh/releases/tag/v9.8.7' } })
    }
    assert.equal(await resolveLatestRelease(signal), 'v9.8.7')
    for (const location of ['https://evil.example/QwinkleTee/fastsh/releases/tag/v9.8.7', 'https://github.com/other/repo/releases/tag/v9.8.7', 'https://github.com/QwinkleTee/fastsh/releases/tag/v9.8.7/extra', 'https://github.com/QwinkleTee/fastsh/releases/tag/%2e%2e', undefined]) {
      globalThis.fetch = async () => new Response(null, { status: 302, headers: location === undefined ? {} : { location } })
      await assert.rejects(resolveLatestRelease(signal), /latest-release|no redirect location/)
    }
    globalThis.fetch = async () => new Response('', { status: 200 })
    await assert.rejects(resolveLatestRelease(signal), /HTTP 200/)
    assert.equal(digestFromChecksums('A'.repeat(64) + ' *fastsh-windows-x86_64.exe\n', 'fastsh-windows-x86_64.exe'), 'a'.repeat(64))
    assert.equal(digestFromChecksums('A'.repeat(64) + '  fastsh-windows-arm64.exe\n', 'fastsh-windows-x86_64.exe'), undefined)
  } finally { globalThis.fetch = realFetch }
})

test('a newer release is downloaded from the latest tag, verified against its checksum, and becomes the active binary', async () => {
  const { mkdtemp, rm, readFile, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fastsh-update-'))
  const realFetch = globalThis.fetch
  try {
    await writeFile(join(dir, 'fastsh.exe'), 'old-release')
    await writeFile(join(dir, 'release.json'), JSON.stringify({ release: 'v1.0.0', sha256: createHash('sha256').update('old-release').digest('hex') }))
    const bytes = Buffer.from('new-release')
    const seen = []
    globalThis.fetch = async (url, options) => {
      seen.push([String(url), options.method])
      return validResponse(String(url), 'v2.0.0', bytes)
    }
    const h = harness({ config: { installDir: dir } })
    const value = await h.tools.get('fastsh_run').execute({ cmd: 'echo x' }, SESSION)
    assert.equal(value.exitCode, 0)
    assert.equal(h.spawns[0].argv[0], join(dir, 'fastsh.exe'))
    assert.equal((await readFile(h.spawns[0].argv[0])).toString(), 'new-release')
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'release.json'), 'utf8')), { release: 'v2.0.0', sha256: createHash('sha256').update(bytes).digest('hex') })
    assert.deepEqual(seen[0], [FASTSH_LATEST_URL, 'HEAD'])
  } finally { globalThis.fetch = realFetch; await rm(dir, { recursive: true, force: true }) }
})

test('same digest on a newer tag is reused and no binary download is made', async () => {
  const { mkdtemp, rm, readFile, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fastsh-same-'))
  const realFetch = globalThis.fetch
  try {
    const bytes = Buffer.from('release-bytes')
    await writeFile(join(dir, 'fastsh.exe'), bytes)
    const seen = []
    globalThis.fetch = async (url, options) => { seen.push(String(url)); return validResponse(String(url), 'v3.0.0', bytes) }
    const h = harness({ config: { installDir: dir } })
    await h.tools.get('fastsh_run').execute({ cmd: 'echo x' }, SESSION)
    assert.equal(seen.filter(x => x.endsWith('fastsh-windows-x86_64.exe')).length, 0)
    assert.equal(JSON.parse(await readFile(join(dir, 'release.json'), 'utf8')).release, 'v3.0.0')
  } finally { globalThis.fetch = realFetch; await rm(dir, { recursive: true, force: true }) }
})

test('a version change can be rolled back to the verified previous binary when the latest check fails', async () => {
  const { mkdtemp, rm, readFile, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fastsh-fallback-'))
  const realFetch = globalThis.fetch
  try {
    const bytes = Buffer.from('last-known-good')
    const digest = createHash('sha256').update(bytes).digest('hex')
    await writeFile(join(dir, 'fastsh.exe'), bytes)
    await writeFile(join(dir, 'release.json'), JSON.stringify({ release: 'v2.0.0', sha256: digest }))
    let calls = 0
    globalThis.fetch = async (url, options) => { calls++; if (calls === 1) return validResponse(String(url), 'v4.0.0', bytes); throw new Error('network down') }
    const h = harness({ config: { installDir: dir } })
    await h.tools.get('fastsh_run').execute({ cmd: 'echo x' }, SESSION)
    assert.equal((await readFile(join(dir, 'fastsh.exe'))).toString(), bytes.toString())
    assert.equal(calls, 2)
  } finally { globalThis.fetch = realFetch; await rm(dir, { recursive: true, force: true }) }
})

test('a binary with no verified release state is never used when the latest check is unavailable', async () => {
  const { mkdtemp, rm, writeFile, readdir } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fastsh-unverified-'))
  const realFetch = globalThis.fetch
  try {
    await writeFile(join(dir, 'fastsh.exe'), 'unknown')
    globalThis.fetch = async () => { throw new Error('network down') }
    const h = harness({ config: { installDir: dir } })
    await assert.rejects(h.tools.get('fastsh_run').execute({ cmd: 'echo x' }, SESSION), /network down/)
    assert.deepEqual(await readdir(dir), ['fastsh.exe'])
    assert.equal(h.spawns.length, 0)
  } finally { globalThis.fetch = realFetch; await rm(dir, { recursive: true, force: true }) }
})

test('a mismatched latest download never replaces the previously verified executable', async () => {
  const { mkdtemp, rm, readFile, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fastsh-baddigest-'))
  const realFetch = globalThis.fetch
  try {
    const bytes = Buffer.from('old-verified')
    const digest = createHash('sha256').update(bytes).digest('hex')
    await writeFile(join(dir, 'fastsh.exe'), bytes)
    await writeFile(join(dir, 'release.json'), JSON.stringify({ release: 'v1.0.0', sha256: digest }))
    globalThis.fetch = async (url) => {
      if (String(url) === FASTSH_LATEST_URL) return new Response(null, { status: 302, headers: { location: '/QwinkleTee/fastsh/releases/tag/v9.0.0' } })
      if (String(url).endsWith('SHA256SUMS.txt')) return new Response(`${'0'.repeat(64)}  fastsh-windows-x86_64.exe\n`)
      return new Response('unexpected-update')
    }
    const h = harness({ config: { installDir: dir } })
    await h.tools.get('fastsh_run').execute({ cmd: 'echo x' }, SESSION)
    assert.equal((await readFile(h.spawns[0].argv[0])).toString(), 'old-verified')
    assert.equal(JSON.parse(await readFile(join(dir, 'release.json'), 'utf8')).release, 'v1.0.0')
  } finally { globalThis.fetch = realFetch; await rm(dir, { recursive: true, force: true }) }
})

test('a failed latest check is retried on the next call instead of staying rejected', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fastsh-retry-'))
  const realFetch = globalThis.fetch
  try {
    let attempts = 0
    globalThis.fetch = async () => { attempts++; throw new Error('temporarily unavailable') }
    const h = harness({ config: { installDir: dir } })
    await assert.rejects(h.tools.get('fastsh_run').execute({ cmd: 'echo x' }, SESSION), /temporarily unavailable/)
    await assert.rejects(h.tools.get('fastsh_run').execute({ cmd: 'echo x' }, SESSION), /temporarily unavailable/)
    assert.equal(attempts, 2)
  } finally { globalThis.fetch = realFetch; await rm(dir, { recursive: true, force: true }) }
})
