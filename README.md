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

`fastsh_run` is presented to the model as the default Windows shell tool for ordinary commands, source searches, and text processing; `fastsh_run_batch` handles several independent commands together. The tools' model-facing descriptions and DSH guidance say so explicitly and only render while the fastsh tools are visible. `pwsh` stays installed and available for PowerShell-specific commands, background jobs, or when you ask for PowerShell. The dedicated DSH file tools still handle reading and editing.

These tools require a DSH session in fully accessible mode, because fastsh executes outside the DSH file sandbox. Otherwise the tool call is refused and the rest of DSH is unaffected. The plugin does not hide or replace DSH's built-in filesystem tools.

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

- Windows 10/11 on x64 or ARM64, with DSH `0.3.0-rc.2` (the version tested).
- A GitHub Releases connection for installation and update checks. A checksum mismatch publishes nothing: fresh installs leave no executable, a failed update keeps the previous verified binary, and a file is never executed without an earlier successful digest verification.
- Automatic updates track the latest stable GitHub release only; prereleases and quiet background upgrades are not included.
- The release executable is not Authenticode-signed by upstream; this plugin verifies the SHA-256 digest from that release's `SHA256SUMS.txt`.
- Independent commands only: fastsh `jobs` DAGs and persistent sessions are not exposed by this plugin.
- The plugin is an independent integration, not an upstream fastsh package. fastsh is MIT-licensed software by QwinkleTee.

## Verification

The automated tests use Node's built-in test runner: `node --test test.mjs`. They cover parameter schemas, shell-preference guidance, working-directory resolution, timeout and concurrency parameters, the permission guard, latest-release redirect discovery, version updates, unchanged builds, bad download digests, verified fallback, and configured executable overrides.

The implementation was also exercised in an isolated DSH home without the user profile’s bundles or previously installed fastsh executables: it downloaded and reported the correct SHA-256, the native tool list contained `fastsh_run` and `fastsh_run_batch`, and calls went through DSH's real tools executor in a fully accessible session with a default directory, explicit absolute and relative directories, a two-command batch, a timeout (exit 124) and a guarded workspace-write session.

On this machine's desktop profile, fastsh was installed, visible to the model, and callable from both native and PTC sessions. Native sessions previously offered the tools without the fastsh-first instruction; models chose the existing `pwsh` instead. The shell-preference guidance was added and the installed bundle reloaded for verification. This is model-facing guidance, not a deterministic redirect of every ordinary shell call.

## Development

The package contains plain ESM and requires no DSH packages at runtime; it uses services supplied by DSH. It is in [index.js](index.js); `cordis.patch.yml` sets defaults and supplies the bundle row, and `test.mjs` is not part of the published package.

MIT
