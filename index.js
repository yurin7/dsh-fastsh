/** Run fastsh as two DSH native tools, provisioning the binary on first use. */

import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const name = 'fastsh-native'
export const inject = ['tools', 'workingDirectory', 'subprocess']

export const FASTSH_LATEST_URL = 'https://github.com/QwinkleTee/fastsh/releases/latest'
export const FASTSH_DOWNLOAD_BASE = 'https://github.com/QwinkleTee/fastsh/releases/download'
const REQUEST_TIMEOUT_MS = 120_000
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_TIMEOUT_MS = 600_000
const DEFAULT_MAX_OUTPUT_BYTES = 64_000
const DEFAULT_MAX_SPILL_BYTES = 8 * 1024 * 1024
const GRACE_MS = 5_000
const RUN = 'fastsh_run'
const RUN_BATCH = 'fastsh_run_batch'
const FASTSH_GUIDANCE = Object.freeze({
  section: 'tool:fastsh',
  order: 'TOOL_PWSH',
  text: 'fastsh_run is the default Windows shell tool. Use it for shell commands, source searches, and text processing. Use fastsh_run_batch for several independent commands. For PowerShell-specific operations, invoke pwsh through fastsh_run, for example pwsh -NoProfile -Command ... . The native pwsh tool is hidden while fastsh is available. Use the dedicated DSH file tools for reading and editing files.',
  retirement: 'The fastsh tools are no longer available. Use the installed DSH shell and file tools instead.',
})
const REQUIRED = ['tools', 'workingDirectory', 'subprocess']

const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    stdout: { type: 'string', description: 'Captured standard output; the tail when truncated is true.' },
    stderr: { type: 'string', description: 'Captured standard error; the tail when truncated is true.' },
    exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }], description: 'Process exit code, or null when a signal ended it.' },
    signal: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Terminating signal name, or null.' },
    cwd: { type: 'string', description: 'Working directory the commands ran in.' },
    truncated: { type: 'boolean', description: 'Whether either captured stream kept only its tail.' },
    spillPaths: { type: 'array', items: { type: 'string' }, description: 'Files holding complete streams that were truncated in the response.' },
  },
  required: ['stdout', 'stderr', 'exitCode', 'signal', 'cwd', 'truncated', 'spillPaths'],
  additionalProperties: false,
}

function positiveInteger(value, fallback, label, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0 || value > max) {
    throw new Error(`fastsh-native: ${label} must be a positive integer no greater than ${max}`)
  }
  return value
}

export function readSettings(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const timeoutMs = positiveInteger(raw.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs')
  const maxTimeoutMs = positiveInteger(raw.maxTimeoutMs, DEFAULT_MAX_TIMEOUT_MS, 'maxTimeoutMs')
  if (timeoutMs > maxTimeoutMs) throw new Error('fastsh-native: timeoutMs must not exceed maxTimeoutMs')
  let executable = raw.executable
  if (executable !== undefined && (typeof executable !== 'string' || executable.trim() === '' || !isAbsolute(executable))) {
    throw new Error('fastsh-native: executable must be an absolute path to fastsh.exe; omit it for automatic installation')
  }
  let installDir = raw.installDir
  if (installDir !== undefined && (typeof installDir !== 'string' || installDir.trim() === '' || !isAbsolute(installDir))) {
    throw new Error('fastsh-native: installDir must be an absolute directory path')
  }
  return {
    executable: executable === undefined ? undefined : resolve(executable),
    installDir: installDir === undefined ? undefined : resolve(installDir),
    timeoutMs, maxTimeoutMs,
    maxOutputBytes: positiveInteger(raw.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 'maxOutputBytes'),
    maxSpillBytes: positiveInteger(raw.maxSpillBytes, DEFAULT_MAX_SPILL_BYTES, 'maxSpillBytes'),
  }
}

function requestedTimeout(value, settings) {
  if (value === undefined) return settings.timeoutMs
  if (!Number.isInteger(value) || value <= 0) throw new Error('timeout_ms must be a positive integer')
  if (value > settings.maxTimeoutMs) throw new Error(`timeout_ms must be at most ${settings.maxTimeoutMs}`)
  return value
}

/** Render captured facts as the text the model and the chat card show. */
function renderResult(_args, value) {
  let body = value.stdout
  if (value.stderr.length > 0) {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += `[stderr]\n${value.stderr}`
  }
  if (body.length === 0) body = '(no output)'
  const markers = []
  if (value.truncated) {
    markers.push(value.spillPaths.length > 0
      ? `[output truncated: kept the tail; full streams: ${value.spillPaths.join(', ')}]`
      : '[output truncated: kept the tail]')
  }
  if (value.signal !== null) markers.push(`[killed by signal: ${value.signal}]`)
  else if (value.exitCode !== 0) markers.push(`[exit code: ${value.exitCode}]`)
  if (markers.length === 0) return [{ type: 'text', text: body }]
  if (!body.endsWith('\n')) body += '\n'
  return [{ type: 'text', text: body + markers.join('\n') }]
}

function fastshTarget() {
  if (process.platform !== 'win32') {
    throw new Error('fastsh-native currently supports Windows 10/11 only (x64 and ARM64).')
  }
  if (process.arch === 'x64') return 'x64'
  if (process.arch === 'arm64') return 'arm64'
  throw new Error(`fastsh-native does not support Windows ${process.arch}; only x64 and ARM64 builds exist.`)
}

function defaultInstallDir() {
  if (process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, 'dsh-fastsh')
  return join(homedir(), 'AppData', 'Local', 'dsh-fastsh')
}

function executableName(arch) {
  return arch === 'x64' ? 'fastsh-windows-x86_64.exe' : 'fastsh-windows-arm64.exe'
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function download(url, signal, maxBytes) {
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    headers: { 'user-agent': 'dsh-fastsh' },
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`)
  const expected = Number(response.headers.get('content-length'))
  if (Number.isFinite(expected) && expected > maxBytes) throw new Error(`download from ${url} exceeds ${maxBytes} bytes`)
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.byteLength
    if (total > maxBytes) throw new Error(`download from ${url} exceeds ${maxBytes} bytes`)
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

/** Extract one asset's digest from the publisher's SHA256SUMS.txt format. */
export function digestFromChecksums(text, file) {
  for (const raw of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(raw.trim())
    if (match !== null && match[2] === file) return match[1].toLowerCase()
  }
  return undefined
}

/** Resolve GitHub's latest stable release, following only its authoritative redirect. */
export async function resolveLatestRelease(signal) {
  let response
  try {
    response = await fetch(FASTSH_LATEST_URL, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      headers: { 'user-agent': 'dsh-fastsh' },
    })
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error
    throw new Error(`fastsh: could not check the latest release at ${FASTSH_LATEST_URL}. ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if (![301, 302, 303, 307, 308].includes(response.status)) {
    throw new Error(`fastsh: could not determine the latest release: GitHub returned HTTP ${response.status} from ${FASTSH_LATEST_URL}`)
  }
  const location = response.headers.get('location')
  if (!location) throw new Error('fastsh: GitHub\'s latest-release response has no redirect location')
  let url
  try { url = new URL(location, FASTSH_LATEST_URL) }
  catch { throw new Error(`fastsh: invalid latest-release redirect: ${location}`) }
  const prefix = '/QwinkleTee/fastsh/releases/tag/'
  if (url.origin !== 'https://github.com' || !url.pathname.startsWith(prefix) || url.pathname.indexOf('/', prefix.length) !== -1) {
    throw new Error(`fastsh: unexpected latest-release redirect: ${location}`)
  }
  let tag
  try { tag = decodeURIComponent(url.pathname.slice(prefix.length)) } catch { tag = '' }
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]{0,100}$/.test(tag)) throw new Error(`fastsh: invalid release tag in redirect: ${location}`)
  return tag
}

/** Read the publisher's checksum for a file from the same versioned release as that file. */
async function publisherChecksum(tag, file, signal) {
  const url = `${FASTSH_DOWNLOAD_BASE}/${encodeURIComponent(tag)}/SHA256SUMS.txt`
  let text
  try { text = (await download(url, signal, 64 * 1024)).toString('utf8') }
  catch (error) {
    if (signal.aborted) throw signal.reason ?? error
    throw new Error(`fastsh: could not download the checksum for ${tag}. ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  const digest = digestFromChecksums(text, file)
  if (digest === undefined) throw new Error(`fastsh: SHA256SUMS.txt for ${tag} has no valid entry for ${file}`)
  return digest
}

function stateFileFor(executable) {
  return join(dirname(executable), 'release.json')
}

/** Only a release recorded after a verified install may serve as an offline fallback. */
async function readVerifiedRelease(executable) {
  const stateFile = stateFileFor(executable)
  try {
    const saved = JSON.parse(await readFile(stateFile, 'utf8'))
    if (saved === null || typeof saved !== 'object' || !/^[0-9A-Za-z][0-9A-Za-z._-]{0,100}$/.test(saved.release) || !/^[0-9a-f]{64}$/.test(saved.sha256)) return undefined
    if (sha256(await readFile(executable)) !== saved.sha256) return undefined
    return { release: saved.release, sha256: saved.sha256 }
  } catch {
    return undefined
  }
}

async function saveVerifiedRelease(executable, release, digest) {
  const stateFile = stateFileFor(executable)
  const temporary = `${stateFile}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify({ release, sha256: digest }, null, 2) + '\n', { flag: 'wx' })
  try { await rename(temporary, stateFile) }
  catch (error) { await rm(temporary, { force: true }); throw error }
}

/** Resolve the latest stable release on each load; reuse it when installed, otherwise replace atomically. */
function provision(settings, logger) {
  const arch = fastshTarget()
  if (settings.executable !== undefined) {
    return Promise.resolve({ executable: settings.executable, source: 'configured' })
  }
  const executable = settings.installDir !== undefined
    ? join(settings.installDir, 'fastsh.exe')
    : join(defaultInstallDir(), arch, 'fastsh.exe')
  let pending
  async function installLatest(signal) {
    const file = executableName(arch)
    let installedDigest
    try { installedDigest = sha256(await readFile(executable)) }
    catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`fastsh: cannot read ${executable}: ${error.message}`, { cause: error })
    }
    const tag = await resolveLatestRelease(signal)
    const expected = await publisherChecksum(tag, file, signal)
    if (installedDigest === expected) {
      const saved = await readVerifiedRelease(executable)
      if (saved === undefined || saved.release !== tag) await saveVerifiedRelease(executable, tag, expected)
      logger.info('fastsh %s is already installed at %s', tag, executable)
      return { executable, version: tag, sha256: expected, source: 'ready' }
    }
    const url = `${FASTSH_DOWNLOAD_BASE}/${encodeURIComponent(tag)}/${file}`
    let bytes
    try { bytes = await download(url, signal, 32 * 1024 * 1024) }
    catch (error) {
      if (signal.aborted) throw signal.reason ?? error
      throw new Error(`fastsh: could not download ${tag} from ${url}. Check access to GitHub Releases and try again. ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    if (sha256(bytes) !== expected) {
      throw new Error(`fastsh: SHA-256 mismatch for ${url}; expected ${expected}. Nothing was installed.`)
    }
    await mkdir(dirname(executable), { recursive: true })
    const temporary = `${executable}.${process.pid}.${randomUUID()}.download`
    await writeFile(temporary, bytes, { flag: 'wx' })
    try {
      await chmod(temporary, 0o755)
      await rename(temporary, executable)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
    try { await saveVerifiedRelease(executable, tag, expected) }
    catch (error) { throw new Error(`fastsh: downloaded ${tag}, but could not record its verified release: ${error.message}`, { cause: error }) }
    logger.info('installed latest fastsh %s (%s) at %s', tag, arch, executable)
    return { executable, version: tag, sha256: expected, source: installedDigest === undefined ? 'downloaded' : 'updated' }
  }
  return async (signal) => {
    if (pending !== undefined) return pending
    pending = (async () => {
      try { return await installLatest(signal) }
      catch (error) {
        if (signal.aborted) throw signal.reason ?? error
        const previous = await readVerifiedRelease(executable)
        if (previous === undefined) throw error
        logger.warn('fastsh could not update to the latest release; using previously verified %s. %s', previous.release, error.message)
        return { executable, version: previous.release, sha256: previous.sha256, source: 'previous' }
      }
    })()
    pending.then(() => { pending = undefined }, () => { pending = undefined })
    return pending
  }
}

export function apply(ctx, config = {}) {
  for (const service of REQUIRED) {
    if (ctx.get(service) === undefined) throw new Error(`fastsh-native: DSH service ${service} is unavailable`)
  }
  const settings = readSettings(config)
  const logger = ctx.logger('fastsh-native')
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  const executable = settings.executable !== undefined
    ? async () => ({ executable: settings.executable, source: 'configured' })
    : provision(settings, logger)

  // Both shell tools visible leaves the choice to the model, and preference text
  // alone does not make fastsh the default. While fastsh is verified, remove
  // the inherited pwsh tool for that exact Agent in both native and PTC
  // presentations, in every sandbox mode. The restriction is owned by
  // agent.ctx and is restored on unavailability or disposal.
  const masks = new Map()
  let fastshReady = false
  let agentsScope
  const releaseMask = (agent) => {
    const dispose = masks.get(agent)
    if (dispose === undefined) return
    masks.delete(agent)
    dispose()
  }
  // A preset plugin may shadow pwsh into the Agent's own scope to rewrite its
  // description (dsh-claude-preset does this). tools.restrict() masks only
  // inherited tools, so that own registration stays visible. A read-only host
  // registry filters the scope's tool view without touching the registration,
  // and is dropped with the Agent or the plugin.
  const pwshHiddenRegistry = () => {
    let source
    return {
      register() { throw new Error('fastsh-native: the shell filter registry is read-only') },
      include(registry) { source = registry; return () => { if (source === registry) source = undefined } },
      get(name, scope) {
        if (name === 'pwsh' || source === undefined) return undefined
        return source.get(name, scope)
      },
      getAll(scope) {
        return source === undefined ? [] : source.getAll(scope).filter((tool) => tool.name !== 'pwsh')
      },
    }
  }
  const pwshVisible = (agent) => {
    try { return agent.ctx.tools.getAll(agent).some((tool) => tool.name === 'pwsh') }
    catch { return false }
  }
  const usesExecHosts = (agent) => typeof agent.ctx.get === 'function' && agent.ctx.get('execHostPolicy') !== undefined
  const syncMask = (agent) => {
    // A registered binary is not trusted until it is actually runnable. Until
    // then leave pwsh visible, so a failed download never removes both shells.
    if (!fastshReady) { releaseMask(agent); return }
    if (masks.has(agent)) return
    const disposers = [agent.ctx.tools.restrict({ deny: ['pwsh'] })]
    if (typeof agent.ctx.tools.setHosts === 'function' && pwshVisible(agent) && !usesExecHosts(agent)) {
      try {
        disposers.unshift(agent.ctx.tools.setHosts(pwshHiddenRegistry()))
      } catch (error) {
        logger.warn('fastsh-native: could not hide the Agent-scoped pwsh registration; native pwsh stays visible. %s', error instanceof Error ? error.message : String(error))
      }
    }
    let disposed = false
    masks.set(agent, () => {
      if (disposed) return
      disposed = true
      for (const dispose of disposers) {
        try { dispose() } catch (error) { logger.warn('fastsh-native: failed to release a shell tool mask. %s', error instanceof Error ? error.message : String(error)) }
      }
    })
  }
  const syncAgents = () => {
    if (agentsScope === undefined) return
    for (const agent of agentsScope.agents.list()) syncMask(agent)
  }
  ctx.inject(['agents'], (scope) => {
    agentsScope = scope
    const releaseAll = () => {
      if (agentsScope === scope) agentsScope = undefined
      for (const agent of [...masks.keys()]) releaseMask(agent)
    }
    scope.effect(() => releaseAll, 'fastsh-native: shell tool masks')
    scope.on('agent/created', ({ agent }) => { syncMask(agent) }, { global: true })
    scope.on('agent/disposed', ({ agent }) => { releaseMask(agent) }, { global: true })
    syncAgents()
  })

  // A stale native pwsh call can still reach the registry during the step
  // that installed the mask (notably from a PTC program). Deny it in every
  // mode while fastsh is ready. This guard is registered through ctx and is
  // removed with the plugin; native pwsh is then callable again.
  ctx.tools.guard(({ name }) => {
    if (name === 'pwsh' && fastshReady) {
      return 'fastsh is the default shell in this session. Use fastsh_run instead. Run a PowerShell-specific command through fastsh_run as pwsh -NoProfile -Command ... .'
    }
  })

  // Models frequently reuse the PowerShell tool's parameter names (`command`,
  // `workdir`) for these tools. Accept them as aliases and reject a missing
  // command here, instead of handing an undefined argv element to DSH.
  const readRunArgs = (args) => {
    const input = args !== null && typeof args === 'object' ? args : {}
    const command = input.cmd ?? input.command
    if (typeof command !== 'string' || command.trim() === '') {
      throw new Error('cmd must be a non-empty string (fastsh_run takes `cmd`; `command` is accepted as an alias)')
    }
    return { command, cwd: input.cwd ?? input.workdir, timeoutMs: input.timeout_ms ?? input.timeoutMs }
  }
  const readBatchArgs = (args) => {
    const input = args !== null && typeof args === 'object' ? args : {}
    const cmds = input.cmds ?? input.commands
    if (!Array.isArray(cmds)) throw new Error('cmds must be an array of command strings (fastsh_run_batch takes `cmds`; `commands` is accepted as an alias)')
    if (cmds.length === 0) throw new Error('cmds must contain at least one command')
    if (cmds.some((cmd) => typeof cmd !== 'string' || cmd.trim() === '')) throw new Error('cmds must contain only non-empty command strings')
    return { cmds, cwd: input.cwd ?? input.workdir, timeoutMs: input.timeout_ms ?? input.timeoutMs, maxConcurrency: input.max_concurrency ?? input.maxConcurrency }
  }

  const runParameters = {
    type: 'object',
    properties: {
      cmd: {
        type: 'string',
        description: 'POSIX/bash command string (supports &&, ||, |, redirects, globs, /dev/null, /f/... or F:\\... paths). fastsh has built-in rg, fd, find, ls, sed, awk, jq and more.',
      },
      cwd: {
        type: 'string',
        description: 'Working directory. Defaults to the session workspace; a relative path resolves against it.',
      },
      timeout_ms: {
        type: 'integer',
        description: `Timeout in milliseconds. Defaults to ${settings.timeoutMs}; maximum ${settings.maxTimeoutMs}. On expiry fastsh exits with code 124.`,
      },
    },
    required: ['cmd'],
    additionalProperties: false,
  }

  const batchParameters = {
    type: 'object',
    properties: {
      cmds: {
        type: 'array',
        items: { type: 'string' },
        description: 'Commands to run in parallel; each is a POSIX/bash command string sharing the top-level cwd.',
      },
      cwd: {
        type: 'string',
        description: 'Working directory for every command. Defaults to the session workspace; a relative path resolves against it.',
      },
      timeout_ms: {
        type: 'integer',
        description: `Per-command timeout in milliseconds. Defaults to ${settings.timeoutMs}; maximum ${settings.maxTimeoutMs}. On expiry fastsh exits with code 124.`,
      },
      max_concurrency: {
        type: 'integer',
        description: 'Maximum commands running at once; defaults to fastsh\'s CPU count (up to 32).',
      },
    },
    required: ['cmds'],
    additionalProperties: false,
  }

  /** Resolve the directory both the fastsh process and its --cwd flag use. */
  async function resolveCwd(argsCwd, exec) {
    const sessionCwd = exec.agent === undefined
      ? undefined
      : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
    const base = sessionCwd ?? process.cwd()
    if (argsCwd === undefined) return { target: base, spawn: base }
    if (typeof argsCwd !== 'string' || argsCwd.trim() === '') throw new Error('cwd must be a non-empty path')
    return { target: isAbsolute(argsCwd) ? argsCwd : resolve(base, argsCwd), spawn: base }
  }

  /** Spawn fastsh through DSH's managed subprocess service and collect its streams. */
  async function spawnFastsh(path, argv, stdin, cwd, targetCwd, signal) {
    const collect = () => ({ maxBytes: settings.maxOutputBytes, spill: { maxBytes: settings.maxSpillBytes } })
    let handle
    try {
      handle = ctx.subprocess.spawn({
        argv: [path, ...argv],
        cwd,
        stdio: {
          stdin: stdin === undefined ? 'ignore' : { data: stdin },
          stdout: collect(),
          stderr: collect(),
        },
        graceMs: GRACE_MS,
        signal,
        env: { FASTSH_NO_METRICS: '1' },
      })
    } catch (error) {
      throw new Error(`fastsh: failed to start ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    const outcome = await handle.done
    const out = handle.collected.stdout?.readFrom(0)
    const err = handle.collected.stderr?.readFrom(0)
    if (out === undefined || err === undefined) throw new Error('fastsh: the subprocess service returned no collected output')
    const spillPaths = [out.spillPath, err.spillPath].filter((value) => typeof value === 'string')
    return {
      stdout: out.text,
      stderr: err.text,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      cwd: targetCwd,
      truncated: out.lossy || err.lossy,
      spillPaths,
    }
  }

  async function binaryFor(signal) {
    const installed = await executable(signal)
    try { await stat(installed.executable) }
    catch (error) {
      // A previously installed executable can disappear. Show the native shell
      // again as soon as a call discovers that fastsh can no longer start.
      markUnavailable()
      throw new Error(`fastsh: binary is not available at ${installed.executable}: ${error.message}`, { cause: error })
    }
    // A retry can turn an unavailable install into a ready shell. Remember the
    // transition even if the plugin's initial background provisioning failed.
    markReady()
    return installed.executable
  }

  const markReady = () => {
    if (lifetime.signal.aborted) return
    fastshReady = true
    syncAgents()
  }
  const markUnavailable = () => {
    if (!fastshReady) return
    fastshReady = false
    syncAgents()
  }

  // Fetch in the background when the plugin mounts. A tool call awaits the same
  // promise, so installing the bundle is enough; a network outage does not stop
  // the rest of DSH from loading, and the next call can retry. Keep native pwsh
  // available until a verified binary is ready, so offline use still has a shell.
  binaryFor(lifetime.signal).catch((error) => {
    if (!lifetime.signal.aborted) logger.warn(error)
  })

  ctx.tools.register({
    name: RUN,
    description: 'Run one POSIX/bash command with fastsh, the default Windows shell tool for ordinary command-line work and source or log searches. Takes `cmd` and optional `cwd` and `timeout_ms`; the PowerShell tool names `command` and `workdir` are accepted as aliases. Supports fastsh built-ins (rg, fd, find, ls, sed, awk, jq, ...) and external Windows programs. Execute a PowerShell-specific snippet as pwsh -NoProfile -Command ... . Exit codes are returned as output, not errors; fastsh uses 124 for a timeout. Use the dedicated file tools for file changes and fastsh_run_batch for independent commands.',
    guidance: FASTSH_GUIDANCE,
    parameters: runParameters,
    output: { schema: RESULT_SCHEMA, render: renderResult },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { command, cwd: argsCwd, timeoutMs: timeoutArg } = readRunArgs(args)
      const timeoutMs = requestedTimeout(timeoutArg, settings)
      const cwd = await resolveCwd(argsCwd, exec)
      const path = await binaryFor(exec.signal)
      const argv = ['run', '--quiet', '--cwd', cwd.target, '--timeout-ms', String(timeoutMs), '--', command]
      return spawnFastsh(path, argv, undefined, cwd.spawn, cwd.target, exec.signal)
    },
  })

  ctx.tools.register({
    name: RUN_BATCH,
    description: 'Use this default Windows shell tool for several independent commands in parallel. Takes `cmds` (an array of command strings; `commands` is accepted as an alias) and optional `cwd` (`workdir` alias), `timeout_ms`, and `max_concurrency`. Each command uses the same cwd and timeout; fastsh returns one combined report in command order. Use fastsh_run for a single command.',
    guidance: FASTSH_GUIDANCE,
    parameters: batchParameters,
    output: { schema: RESULT_SCHEMA, render: renderResult },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { cmds, cwd: argsCwd, timeoutMs: timeoutArg, maxConcurrency } = readBatchArgs(args)
      const timeoutMs = requestedTimeout(timeoutArg, settings)
      if (maxConcurrency !== undefined && (!Number.isInteger(maxConcurrency) || maxConcurrency <= 0)) {
        throw new Error('max_concurrency must be a positive integer')
      }
      const cwd = await resolveCwd(argsCwd, exec)
      const path = await binaryFor(exec.signal)
      const argv = ['batch', '--stdin', '--cwd', cwd.target, '--timeout-ms', String(timeoutMs)]
      if (maxConcurrency !== undefined) argv.push('--max-concurrency', String(maxConcurrency))
      return spawnFastsh(path, argv, JSON.stringify(cmds), cwd.spawn, cwd.target, exec.signal)
    },
  })
}
