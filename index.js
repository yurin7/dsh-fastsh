/** Run fastsh as two DSH native tools, provisioning the binary on first use. */

import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

export const name = 'fastsh-native'
export const inject = ['tools', 'workingDirectory', 'subprocess', 'sandboxPolicy']

// Pinned to a published release; each executable is checked against the publisher's SHA256SUMS.txt.
export const FASTSH_RELEASE = 'v1.5.0'
export const FASTSH_SHA256 = {
  x64: '046610d0efe44779a141b7a0841a88f02cd82d963743ce61c731a7d918d3d89d',
  arm64: '153c1d828cb62233e84af70c5a01b8d08c96d2a15934333bcb986bc10479207b',
}
export const FASTSH_DOWNLOAD_BASE = `https://github.com/QwinkleTee/fastsh/releases/download/${FASTSH_RELEASE}`
const REQUEST_TIMEOUT_MS = 120_000
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_TIMEOUT_MS = 600_000
const DEFAULT_MAX_OUTPUT_BYTES = 64_000
const DEFAULT_MAX_SPILL_BYTES = 8 * 1024 * 1024
const GRACE_MS = 5_000
const RUN = 'fastsh_run'
const RUN_BATCH = 'fastsh_run_batch'
const REQUIRED = ['tools', 'workingDirectory', 'subprocess', 'sandboxPolicy']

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

/** Read the publisher's checksum list, so a changed release becomes a visible mismatch instead of a silent trust decision. */
async function publisherChecksum(file, signal) {
  let text
  try { text = (await download(`${FASTSH_DOWNLOAD_BASE}/SHA256SUMS.txt`, signal, 64 * 1024)).toString('utf8') }
  catch (error) {
    if (signal.aborted) throw signal.reason ?? error
    throw new Error(`fastsh: could not download SHA256SUMS.txt for ${FASTSH_RELEASE}. ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  const line = text.split(/\r?\n/).map((value) => value.trim()).find((value) => value.endsWith(`  ${file}`))
  if (line === undefined) throw new Error(`fastsh: SHA256SUMS.txt for ${FASTSH_RELEASE} has no entry for ${file}`)
  const digest = line.slice(0, 64).toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`fastsh: invalid checksum for ${file} in SHA256SUMS.txt`)
  return digest
}

/** Install the pinned executable, atomically publish it only after its digest matches, and reuse it thereafter. */
function provision(settings, logger) {
  const arch = fastshTarget()
  if (settings.executable !== undefined) {
    return Promise.resolve({ executable: settings.executable, source: 'configured' })
  }
  const executable = settings.installDir !== undefined
    ? join(settings.installDir, 'fastsh.exe')
    : join(defaultInstallDir(), arch, 'fastsh.exe')
  let pending
  return async (signal) => {
    if (pending === undefined) {
      pending = (async () => {
        const expected = FASTSH_SHA256[arch]
        try {
          if (sha256(await readFile(executable)) === expected) return { executable, source: 'ready' }
          logger.warn('installed fastsh at %s failed its digest check; reinstalling %s', executable, FASTSH_RELEASE)
        } catch (error) {
          if (error.code !== 'ENOENT') throw new Error(`fastsh: cannot read ${executable}: ${error.message}`, { cause: error })
        }
        const file = executableName(arch)
        const base = `${FASTSH_DOWNLOAD_BASE}/${file}`
        const published = await publisherChecksum(file, signal)
        if (published !== expected) {
          throw new Error(`fastsh: SHA256SUMS.txt for ${FASTSH_RELEASE} reports ${published} for ${file}, but this plugin pins ${expected}. Upgrade dsh-fastsh before installing.`)
        }
        let bytes
        try { bytes = await download(base, signal, 32 * 1024 * 1024) }
        catch (error) {
          if (signal.aborted) throw signal.reason ?? error
          throw new Error(`fastsh: could not download ${FASTSH_RELEASE} from ${base}. Check access to GitHub Releases and try again. ${error instanceof Error ? error.message : String(error)}`, { cause: error })
        }
        if (sha256(bytes) !== expected) {
          throw new Error(`fastsh: SHA-256 mismatch for ${base}; expected ${expected}. Nothing was installed.`)
        }
        const directory = join(executable, '..')
        await mkdir(directory, { recursive: true })
        const temporary = `${executable}.${process.pid}.${randomUUID()}.download`
        await writeFile(temporary, bytes, { flag: 'wx' })
        try {
          await chmod(temporary, 0o755)
          await rename(temporary, executable)
        } catch (error) {
          await rm(temporary, { force: true })
          throw error
        }
        logger.info('installed fastsh %s (%s) at %s', FASTSH_RELEASE, arch, executable)
        return { executable, source: 'downloaded' }
      })()
      pending.catch((error) => { pending = undefined; if (!signal.aborted) logger.error(error) })
    }
    try { return await pending }
    catch (error) {
      if (signal.aborted) throw signal.reason ?? error
      throw error
    }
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

  const fullAccess = (agent) => agent !== undefined
    && ctx.sandboxPolicy.resolve({ session: agent.session }).mode === 'danger-full-access'

  // fastsh runs as a child of the DSH Host, outside the DSH file sandbox.
  // Keep it on full-access sessions only; every other DSH tool is unaffected.
  ctx.tools.guard(({ name, agent }) => {
    if (name !== RUN && name !== RUN_BATCH) return
    if (!fullAccess(agent)) {
      return 'fastsh runs outside the DSH file sandbox. Use the built-in grep, glob, or read in this session.'
    }
  })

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
    catch (error) { throw new Error(`fastsh: binary is not available at ${installed.executable}: ${error.message}`, { cause: error }) }
    return installed.executable
  }

  // Fetch in the background when the plugin mounts. A tool call awaits the same
  // promise, so installing the bundle is enough; a network outage does not stop
  // the rest of DSH from loading, and the next call can retry.
  if (settings.executable === undefined) {
    binaryFor(lifetime.signal).catch((error) => {
      if (!lifetime.signal.aborted) logger.warn(error)
    })
  }

  ctx.tools.register({
    name: RUN,
    description: 'Run one POSIX/bash command with fastsh: in-process built-ins (rg, fd, find, ls, sed, awk, jq, ...) or external Windows programs. Prefer fastsh_run for read-only source and log searches and use fastsh_run_batch for several independent commands. Exit codes are returned as output, not tool errors; fastsh uses 124 for a timeout. Use DSH\'s read/edit tools for file changes and pwsh for PowerShell.',
    parameters: runParameters,
    output: { schema: RESULT_SCHEMA, render: renderResult },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const timeoutMs = requestedTimeout(args.timeout_ms, settings)
      const cwd = await resolveCwd(args.cwd, exec)
      const path = await binaryFor(exec.signal)
      const argv = ['run', '--quiet', '--cwd', cwd.target, '--timeout-ms', String(timeoutMs), '--', args.cmd]
      return spawnFastsh(path, argv, undefined, cwd.spawn, cwd.target, exec.signal)
    },
  })

  ctx.tools.register({
    name: RUN_BATCH,
    description: 'Run several independent POSIX/bash commands in parallel with fastsh. Each command uses the same cwd and timeout; fastsh returns one combined report in command order. Use fastsh_run for a single command.',
    parameters: batchParameters,
    output: { schema: RESULT_SCHEMA, render: renderResult },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (args.cmds.length === 0) throw new Error('cmds must contain at least one command')
      const timeoutMs = requestedTimeout(args.timeout_ms, settings)
      const maxConcurrency = args.max_concurrency === undefined ? undefined : args.max_concurrency
      if (maxConcurrency !== undefined && (!Number.isInteger(maxConcurrency) || maxConcurrency <= 0)) {
        throw new Error('max_concurrency must be a positive integer')
      }
      const cwd = await resolveCwd(args.cwd, exec)
      const path = await binaryFor(exec.signal)
      const argv = ['batch', '--stdin', '--cwd', cwd.target, '--timeout-ms', String(timeoutMs)]
      if (maxConcurrency !== undefined) argv.push('--max-concurrency', String(maxConcurrency))
      return spawnFastsh(path, argv, JSON.stringify(args.cmds), cwd.spawn, cwd.target, exec.signal)
    },
  })
}