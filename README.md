# dsh-fastsh

Automatically install fastsh for Windows and use it as two native DeepSeek Harness (DSH) tools, without configuring an MCP server or installing fastsh first.

## Install

In DSH Desktop, open **Plugins → Add plugin** and enter:

```text
github:yurin7/dsh-fastsh
```

Or, with the DSH CLI:

```sh
dsh plugin --profile web add github:yurin7/dsh-fastsh
```

Restart DSH after a CLI install. The profile name is the DSH profile where you want the tools, not necessarily `web`. This bundle has no build step and asks for no install-script approval.

The tools appear as `fastsh_run` and `fastsh_run_batch`. The bundle is enabled on installation. On each load, the plugin asks GitHub for the latest published fastsh release, chooses the build for your Windows architecture (x64 or ARM64), and compares its official `SHA256SUMS.txt` digest with the installed binary. If there is a new release, it downloads, checks and then atomically replaces the binary at `%LOCALAPPDATA%\dsh-fastsh\<arch>\fastsh.exe`. The same binary is reused without downloading when the digest already matches. There is no release number hard-coded in the plugin.

No fastsh installation, version selection or separate configuration is needed. You need network access to GitHub Releases; version discovery follows GitHub's redirect to the latest release and does not use the rate-limited GitHub API. An update is picked up on the next plugin load or DSH restart. If a check, checksum or download fails, the last binary that this plugin verified is still used and the next call retries the update.

## What you get

| Native DSH tool | Purpose | Parameters |
| --- | --- | --- |
| `fastsh_run` | One POSIX/bash command using fastsh built-ins or Windows programs | `cmd`, optional `cwd`, `timeout_ms` |
| `fastsh_run_batch` | Independent commands in parallel, combined report in command order | `cmds`, optional `cwd`, `timeout_ms`, `max_concurrency` |

`cwd` defaults to the session workspace; a relative path resolves from there. The default timeout is 120 seconds (configurable maximum 600 seconds). Command output is bounded; oversized streams spill to files and the tool says where. Non-zero exits are returned as results, not tool failures. fastsh uses exit code 124 for timeouts.

Because the built-in PowerShell tool uses different names for the same inputs, the tools also accept `command` for `cmd`, `workdir` for `cwd`, `commands` for `cmds` (batch), `timeoutMs` for `timeout_ms`, and `maxConcurrency` for `max_concurrency`. A missing, empty, or non-string command is rejected with a message naming `cmd` instead of being passed to the subprocess service.

`fastsh_run` is DSH's default Windows shell tool for commands, source searches, and text processing; `fastsh_run_batch` handles several independent commands together. Once a fastsh binary is ready, the plugin hides the built-in `pwsh` tool for each Agent in both native and PTC modes, in **every** session access mode (`read-only`, `workspace-write`, and `danger-full-access`). Hiding the tool changes what the model can see and invoke, not just what the prompt recommends. Run PowerShell snippets through fastsh, for example `pwsh -NoProfile -Command ...`. The dedicated DSH file tools still handle exact reads and edits.

`tools.restrict()` masks inherited tools only. A preset plugin can register its own `pwsh` copy in an Agent's scope (for example `dsh-claude-preset` rewrites tool descriptions per Agent); while that copy is visible, the plugin also filters the Agent's tool view with a read-only host registry. The filter is removed with the Agent or the plugin. When another plugin already occupies that Agent's host registry, or `exec-host-policy` is active, only the restriction applies and the Agent-scoped copy may stay visible; the guard still denies calls to `pwsh`.

Switching the sandbox mode does not remove the plugin's tool mask. When an Agent is disposed or the plugin is unloaded or disabled, the restrictions and pwsh guard registered by the plugin are disposed and native `pwsh` is callable again (if the profile has the built-in pwsh row enabled). Removing the bundle from the profile has the same lifetime. Deleting only the downloaded fastsh executable makes the next fastsh call fail with an unavailable binary, removes the plugin's mask and guard, and leaves the native pwsh plugin row unchanged.


## Configuration

The bundle works without editing any configuration. The optional settings are on the `fastsh-native` row in `cordis.patch.yml` or a user override:

| Setting | Default | Meaning |
| --- | --- | --- |
| `timeoutMs` | `120000` | Default command timeout. |
| `maxTimeoutMs` | `600000` | Largest timeout a call may request. |
| `maxOutputBytes` | `64000` | Inline output per stream. |
| `maxSpillBytes` | `8388608` | Largest complete stream saved to a spill file. |
| `installDir` | `%LOCALAPPDATA%\dsh-fastsh\<arch>` | Absolute directory for the automatically downloaded binary. |
| `executable` | — | Absolute path to an explicitly supplied fastsh executable; skips automatic download. |

The plugin never invokes `fastsh install` and never writes another application’s configuration. Uninstall it like any other DSH plugin; removing the plugin does not delete the downloaded executable, which can be deleted from `%LOCALAPPDATA%\dsh-fastsh`.

## Requirements and limits

- Windows 10/11 on x64 or ARM64, with DSH `0.3.0-rc.1` or later (`engines.dsh`: `>=0.3.0-rc.1`).
- fastsh runs outside the DSH file sandbox.
- A GitHub Releases connection for installation and update checks. A checksum mismatch publishes nothing: fresh installs leave no executable, a failed update keeps the previous verified binary, and a file is never executed without an earlier successful digest verification.
- Automatic updates track the latest stable GitHub release only; prereleases and quiet background upgrades are not included.
- The release executable is not Authenticode-signed by upstream; this plugin verifies the SHA-256 digest from that release's `SHA256SUMS.txt`.
- Independent commands only: fastsh `jobs` DAGs and persistent sessions are not exposed by this plugin.
- The plugin is an independent integration, not an upstream fastsh package. fastsh is MIT-licensed software by QwinkleTee.

## Verification

The automated tests use Node's built-in test runner: `node --test test.mjs`. They cover parameter schemas, all-mode shell guidance, per-Agent pwsh masking in read-only/workspace-write/full-access, hiding an Agent-scoped pwsh shadow through the host registry filter and restoring it on disposal or unload, the fallback when a host registry is already occupied or execution hosts are active, unavailability and mode switches, cleanup of restrictions and guards on agent disposal and plugin unload, working-directory resolution, timeout and concurrency parameters, latest-release discovery, unchanged builds, bad download digests, verified fallback, and configured executable overrides.

The implementation was also exercised in an isolated DSH `0.3.0-rc.4` home in read-only, workspace-write, and danger-full-access sessions: native `pwsh` was hidden from the model, `fastsh_run` and `fastsh_run_batch` executed built-ins, nested PowerShell, Git, Node, and cmd, and a stale direct `pwsh` call was denied.

DSH `0.4.0-rc.1` was also tested: the plugin loaded and both tools ran.

## Development

The package contains plain ESM and requires no DSH packages at runtime; it uses services supplied by DSH. It is in [index.js](index.js); `cordis.patch.yml` sets defaults and supplies the bundle row, and `test.mjs` is not part of the published package.

MIT
