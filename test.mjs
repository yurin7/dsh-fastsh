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
  const policyRequests = []
  const state = { mode: opts.mode ?? 'danger-full-access' }
  const liveAgents = [...(opts.agents ?? [])]
  const emit = (event, ...args) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
  }
  const createAgentScope = () => {
    const scope = {
      agents: { list: () => [...liveAgents], get: (id) => liveAgents.find((agent) => agent.session.id === id) },
      effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
      on(event, listener) {
        const list = listeners.get(event) ?? listeners.set(event, []).get(event)
        list.push(listener)
        const off = () => { const index = list.indexOf(listener); if (index >= 0) list.splice(index, 1) }
        effects.push(off)
        return off
      },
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
      register(def) {
        tools.set(def.name, def)
        const dispose = () => { if (tools.get(def.name) === def) tools.delete(def.name) }
        effects.push(dispose)
        return dispose
      },
      guard(fn) {
        guards.push(fn)
        const dispose = () => { const index = guards.indexOf(fn); if (index >= 0) guards.splice(index, 1) }
        effects.push(dispose)
        return dispose
      },
    },
    workingDirectory: { async ensure() { return 'C:\\ws' } },
    sandboxPolicy: { resolve(request = {}) { policyRequests.push(request); return { mode: state.mode } } },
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
  const dispose = () => { for (const cleanup of effects.splice(0).reverse()) if (typeof cleanup === 'function') cleanup() }
  return { ctx, tools, guards, spawns, effects, logs, state, liveAgents, emit, agentScopes, policyRequests, dispose }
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

function agentWithShadowedPwsh(id = 'session-shadow', opts = {}) {
  const own = new Map([
    ['pwsh', { name: 'pwsh', description: 'shadowed' }],
    ['read', { name: 'read', description: 'shadowed' }],
  ])
  const inherited = new Map([
    ['pwsh', { name: 'pwsh', description: 'preset' }],
    ['read', { name: 'read', description: 'preset' }],
    ['fastsh_run', { name: 'fastsh_run' }],
    ['fastsh_run_batch', { name: 'fastsh_run_batch' }],
  ])
  const restrictions = []
  let hosts
  const visible = () => {
    const names = new Map(inherited)
    for (const { filter } of restrictions) for (const name of filter.deny ?? []) if (!own.has(name)) names.delete(name)
    for (const [name, def] of own) names.set(name, def)
    return names
  }
  const source = { get: (name) => visible().get(name), getAll: () => [...visible().values()] }
  const tools = {
    restrict(filter) {
      const item = { filter, disposed: false, dispose() {
        if (item.disposed) return
        item.disposed = true
        restrictions.splice(restrictions.indexOf(item), 1)
      } }
      restrictions.push(item)
      return item.dispose
    },
    setHosts(registry) {
      if (opts.hostRegistryTaken === true) throw new Error('Only one tool host registry may be set in each scope')
      if (hosts !== undefined) throw new Error('Only one tool host registry may be set in each scope')
      const remove = registry.include(source)
      const entry = { registry }
      hosts = entry
      return () => {
        if (hosts !== entry) return
        hosts = undefined
        remove()
      }
    },
    get(name, scope) { return hosts === undefined ? source.get(name) : hosts.registry.get(name, scope) },
    getAll(scope) { return hosts === undefined ? source.getAll() : hosts.registry.getAll(scope) },
  }
  const services = opts.services ?? {}
  const agent = {
    session: { id },
    ctx: {
      tools,
      get(service) { return services[service] },
    },
  }
  return { agent, restrictions, tools, visible: () => tools.getAll(agent).map((tool) => tool.name).sort(), hostRegistry: () => hosts?.registry }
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

test('sandboxed sessions: hides native pwsh and runs fastsh directly without calling the sandbox', async () => {
  for (const mode of ['read-only', 'workspace-write']) {
    const { agent, restrictions } = agentWithRestrictions()
    const h = harness({ agents: [agent], mode })
    await settle()
    assert.deepEqual(restrictions.map((r) => r.filter), [{ deny: ['pwsh'] }])
    assert.match(h.guards[0]({ name: 'pwsh', agent }), /fastsh is the default shell in this session/)
    assert.equal(h.guards[0]({ name: 'fastsh_run', agent }), undefined)
    assert.equal(h.guards[0]({ name: 'fastsh_run', agent: undefined }), undefined)
    const value = await h.tools.get('fastsh_run').execute({ cmd: 'echo hello' }, SESSION)
    assert.equal(value.exitCode, 0)
    assert.equal(value.sandbox, undefined)
    assert.equal(h.spawns.length, 1)
    assert.equal(h.spawns[0].argv[0], process.env.SystemRoot + '\\System32\\choice.exe')
    assert.equal(h.spawns[0].argv[1], 'run')
    assert.equal(h.policyRequests.length, 0, 'the plugin does not resolve a sandbox policy')
    assert.equal(h.ctx.sandbox, undefined, 'the plugin has no sandbox provider or confinement call')
    h.dispose()
  }
})

test('changing sandbox mode leaves fastsh visible and the pwsh restriction in place without another tool call', async () => {
  const { agent, restrictions } = agentWithRestrictions()
  const h = harness({ agents: [agent], mode: 'read-only' })
  await settle()
  for (const mode of ['workspace-write', 'danger-full-access', 'read-only']) {
    h.state.mode = mode
    h.emit('session/event', agent.session, { type: 'sandbox/mode' })
    assert.deepEqual(restrictions.map((r) => r.filter), [{ deny: ['pwsh'] }])
    assert.equal(h.tools.has('fastsh_run'), true)
  }
  await h.tools.get('fastsh_run').execute({ cmd: 'echo hello' }, SESSION)
  assert.equal(h.spawns[0].argv[1], 'run')
})

test('agent disposal and plugin unload release restrictions and guards so native pwsh can work again', async () => {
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
  h.dispose()
  assert.equal(fresh.restrictions.length, 0)
  assert.equal(h.tools.size, 0)
  assert.equal(h.guards.length, 0)
})

test('hides a pwsh registration shadowed into the Agent scope while keeping other tools and the restriction', async () => {
  const s = agentWithShadowedPwsh()
  const h = harness({ agents: [s.agent] })
  await settle()
  assert.deepEqual(s.restrictions.map((r) => r.filter), [{ deny: ['pwsh'] }])
  assert.equal(s.hostRegistry() !== undefined, true)
  assert.deepEqual(s.visible(), ['fastsh_run', 'fastsh_run_batch', 'read'])
  assert.equal(s.tools.get('pwsh', s.agent), undefined)
  assert.equal(s.tools.get('read', s.agent).name, 'read')
  assert.throws(() => s.hostRegistry().register({ name: 'x' }), /read-only/)
  // Tool calls still work while the filter is installed.
  const value = await h.tools.get('fastsh_run').execute({ cmd: 'echo hello' }, SESSION)
  assert.equal(value.exitCode, 0)
  // Disposing the Agent restores the shadowed registration.
  h.emit('agent/disposed', { agent: s.agent })
  assert.equal(s.hostRegistry(), undefined)
  assert.equal(s.restrictions.length, 0)
  assert.equal(s.visible().includes('pwsh'), true)
})

test('plugin unload removes the Agent-scoped filter and restores pwsh', async () => {
  const s = agentWithShadowedPwsh()
  const h = harness({ agents: [s.agent] })
  await settle()
  assert.equal(s.visible().includes('pwsh'), false)
  h.dispose()
  assert.equal(s.hostRegistry(), undefined)
  assert.equal(s.restrictions.length, 0)
  assert.equal(s.visible().includes('pwsh'), true)
})

test('keeps the restriction alone when another host registry already occupies the Agent scope', async () => {
  const s = agentWithShadowedPwsh('session-taken', { hostRegistryTaken: true })
  const h = harness({ agents: [s.agent] })
  await settle()
  assert.deepEqual(s.restrictions.map((r) => r.filter), [{ deny: ['pwsh'] }])
  assert.equal(s.hostRegistry(), undefined)
  assert.ok(h.logs.some(([level, message]) => level === 'warn' && /could not hide the Agent-scoped pwsh registration/.test(message)))
  const value = await h.tools.get('fastsh_run').execute({ cmd: 'echo hello' }, SESSION)
  assert.equal(value.exitCode, 0)
  h.dispose()
  assert.equal(s.restrictions.length, 0)
})

test('does not replace the execution-host tool registry when exec-host-policy is active', async () => {
  const s = agentWithShadowedPwsh('session-hosts', { services: { execHostPolicy: {} } })
  const h = harness({ agents: [s.agent] })
  await settle()
  assert.deepEqual(s.restrictions.map((r) => r.filter), [{ deny: ['pwsh'] }])
  assert.equal(s.hostRegistry(), undefined)
  h.dispose()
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

test('advertises fastsh as the default Windows shell in every mode without repeating the sandbox policy', () => {
  const h = harness()
  for (const def of h.tools.values()) {
    assert.equal(def.guidance.section, 'tool:fastsh')
    assert.equal(def.guidance.order, 'TOOL_PWSH')
    assert.ok(def.guidance.retirement.length > 0)
    assert.match(def.description, /default Windows shell tool/i)
  }
  assert.equal(h.tools.get('fastsh_run').guidance, h.tools.get('fastsh_run_batch').guidance)
  assert.match(h.tools.get('fastsh_run').guidance.text, /^fastsh_run is the default Windows shell tool\./)
  assert.match(h.tools.get('fastsh_run').guidance.text, /invoke pwsh through fastsh_run, for example pwsh -NoProfile -Command/)
  assert.match(h.tools.get('fastsh_run').guidance.text, /native pwsh tool is hidden while fastsh is available/)
  assert.doesNotMatch(h.tools.get('fastsh_run').guidance.text, /token|sandbox|confine/i)
  assert.match(h.tools.get('fastsh_run').guidance.text, /fastsh_run_batch for several independent commands/)
})

test('regression: native registration still includes shell-preference guidance after a plugin reload', () => {
  for (let i = 0; i < 2; i++) {
    const h = harness()
    assert.equal(h.tools.get('fastsh_run').guidance.section, 'tool:fastsh')
    assert.ok(h.tools.get('fastsh_run').guidance.text.includes('default Windows shell tool'))
    h.dispose()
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

test('a sandboxed session can run both fastsh tools directly; only stale pwsh calls are denied', async () => {
  const h = harness({ mode: 'workspace-write' })
  assert.equal(h.guards[0]({ name: 'fastsh_run', agent: { session: {} } }), undefined)
  assert.equal(h.guards[0]({ name: 'fastsh_run', agent: undefined }), undefined)
  const single = await h.tools.get('fastsh_run').execute({ cmd: 'echo x' }, SESSION)
  const batch = await h.tools.get('fastsh_run_batch').execute({ cmds: ['echo a', 'echo b'] }, SESSION)
  assert.equal(single.exitCode, 0)
  assert.equal(batch.exitCode, 0)
  assert.equal(h.spawns.length, 2)
  assert.equal(h.spawns[0].argv[1], 'run')
  assert.equal(h.spawns[1].argv[1], 'batch')
  assert.match(h.guards[0]({ name: 'pwsh', agent: undefined }), /fastsh is the default shell/)
})

test('non-zero exits are returned as values, not thrown', async () => {
  const h = harness({ outcome: { exitCode: 1, signal: null }, stderr: 'rg: invalid pattern' })
  const value = await h.tools.get('fastsh_run').execute({ cmd: 'rg x' }, SESSION)
  assert.equal(value.exitCode, 1)
  assert.equal(h.tools.get('fastsh_run').output.render({}, value)[0].text.includes('[exit code: 1]'), true)
})

test('accepts PowerShell-style command and workdir aliases for fastsh_run', async () => {
  const h = harness({ stdout: 'aliased\n' })
  const value = await h.tools.get('fastsh_run').execute({ command: 'echo aliased', workdir: 'sub/dir', timeout_ms: 30000, timeoutMs: 99999 }, SESSION)
  assert.equal(value.stdout, 'aliased\n')
  assert.equal(h.spawns[0].argv.at(-1), 'echo aliased')
  assert.equal(h.spawns[0].argv.includes('C:\\ws\\sub\\dir'), true)
  assert.equal(h.spawns[0].argv[h.spawns[0].argv.indexOf('--timeout-ms') + 1], '30000')
  assert.equal(h.spawns[0].argv.every((part) => typeof part === 'string'), true)
})

test('rejects a missing or non-string fastsh_run command before spawning', async () => {
  const h = harness()
  await assert.rejects(h.tools.get('fastsh_run').execute({ command_name: 'echo x' }, SESSION), /cmd must be a non-empty string/)
  await assert.rejects(h.tools.get('fastsh_run').execute({ cmd: '' }, SESSION), /cmd must be a non-empty string/)
  await assert.rejects(h.tools.get('fastsh_run').execute({ cmd: 42 }, SESSION), /cmd must be a non-empty string/)
  assert.equal(h.spawns.length, 0)
})

test('accepts commands, workdir, timeoutMs and maxConcurrency aliases for fastsh_run_batch', async () => {
  const h = harness()
  await h.tools.get('fastsh_run_batch').execute({ commands: ['echo A', 'echo B'], workdir: 'sub', timeoutMs: 5000, maxConcurrency: 2 }, SESSION)
  const argv = h.spawns[0].argv
  assert.deepEqual(JSON.parse(h.spawns[0].stdio.stdin.data), ['echo A', 'echo B'])
  assert.equal(argv[argv.indexOf('--timeout-ms') + 1], '5000')
  assert.equal(argv[argv.indexOf('--max-concurrency') + 1], '2')
  assert.equal(argv.includes('C:\\ws\\sub'), true)
})

test('rejects malformed batch arguments before spawning', async () => {
  const h = harness()
  await assert.rejects(h.tools.get('fastsh_run_batch').execute({}, SESSION), /cmds must be an array/)
  await assert.rejects(h.tools.get('fastsh_run_batch').execute({ cmds: 'echo x' }, SESSION), /cmds must be an array/)
  await assert.rejects(h.tools.get('fastsh_run_batch').execute({ cmds: ['echo ok', undefined] }, SESSION), /non-empty command strings/)
  await assert.rejects(h.tools.get('fastsh_run_batch').execute({ cmds: ['echo ok', '  '] }, SESSION), /non-empty command strings/)
  assert.equal(h.spawns.length, 0)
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
