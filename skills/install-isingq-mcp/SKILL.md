---
name: install-isingq-mcp
description: Install, update, connect, or diagnose IsingQ tools through standard MCP, Codex Plugin, or the native DeepSeek Harness Plugin. Use when a user wants IsingQ available in an Agent Host.
---

# Install IsingQ MCP

中文版本：[SKILL.zh-CN.md](SKILL.zh-CN.md)

## Outcome

Make IsingQ available in the one Agent Host named by the user. Select exactly one distribution path, configure a personal API Key through private local input when cloud solving is requested, verify native tools inside that Host, report the observed version and stop.

First check the version/entrypoint table in [HOSTS.md](HOSTS.md#工具数量与版本), then read only the configuration boundaries and fallbacks for the selected Host.

## Non-negotiable boundaries

- Never receive an IsingQ API Key in chat, command arguments, environment variables, logs, Host config, or Agent-visible output.
- A Headless deployment administrator may preconfigure `ISINGQ_API_KEY` before the Agent starts. Treat it only as an already-configured runtime source; never inspect, set, copy, or echo it.
- If the user has no Key, direct them to `https://console.isingq.com/` and **Settings → API → Create API**. Never register, read, copy, or expose it for them.
- Ask before opening the operating system's private API Key prompt. Use `force=true` only when the user explicitly asks to replace an existing Key.
- Configure only the Host from the current request. Do not detect installed apps and configure all of them.
- Never bypass a Host sandbox or move credentials into a project directory. Request access only to the exact user install, private config, and selected Host config locations required by the chosen path.
- Use only the official npm organization and `https://github.com/ising-tech/isingq-toolkit` as distribution origins.
- Do not submit a real solve as an installation test. A hand-written NDJSON call proves process reachability, not Host integration.
- Before a user-requested solve, read the loaded runtime's `isingq_modeling_guide_get` (also exposed by `isingq://modeling/qubo`) as the canonical target and confirmation policy. Prefer `isingq_solve` (supporting OR hybrid solving and QUBO) on 1.0.x runtimes. Ordinary MCP guidance provides `capabilities` and ordinary workflow guidance, while technical MCP and native DSH guidance additionally expose `target_guidance`, `solver_mode_policy`, and `numeric_model_policy`; together they govern hybrid/local/cloud selection, zero-upload single-step preparation (`prepare` omits `precheck_consent` and goes directly to the single solve confirmation), single-step `confirm_payment` submission for paid cloud tasks after presenting the live quote/time limit/freeze-settlement rules (automatically running free validation or native file import before creating a task, stopping with zero spend on failure; explicit `precheck_consent` / `precheck` is only for user-requested free precheck previews), free cloud or local `confirm`, the always-available local management action and refresh on matrix paths, the internal precise default without a normal mode-selection step, and evidence-based numerical/model boundaries; do not substitute installation instructions or legacy cloud rules for this policy. Submit only after explicit confirmation of the current task; technical matrix/hash details are available on request.

- Before paid cloud submission, ask the user to choose an available payment method from the live quote (in `isingq_solve`, `confirm_payment` binds `credits` or `balance` to the current quote; in legacy technical calls, `solver_options.use_credit=true` uses compute credits / 算力券 and `false` uses the account balance). Free cloud targets and local devices use `confirm` without payment selection. Never fill a missing payment choice, switch payment automatically, or infer submission consent from payment preferences. Read historical tasks with status/poll/get; check the original task before changing payment or any other submission parameter.
- API Key setup steps in the distribution paths below apply only when the user requests cloud setup. Skip them for local-only use; local preparation and execution use the selected deployment's own requirements.

## Choose one distribution path

Preserve an already working distribution when updating. Switch paths only when the user requests it or the existing path is unavailable.

Use this decision order:

1. **Codex Plugin** — current Codex session already exposes the Plugin's native `isingq_api_key_setup` tool.
2. **DSH Plugin** — the selected Host is DeepSeek Harness.
3. **npx** — the selected Host is a standard stdio MCP Host and Node.js 18.17+ with npm is available.
4. **Release** — the selected Host is a standard stdio MCP Host but Node.js 18.17+ is unavailable or the user prefers a standalone binary.
5. **source** — the user explicitly requests source development, or npm and Release are unavailable and an official checkout is already available.

After one path reaches its acceptance criteria, stop. Do not install another Plugin, MCP bridge, binary, or npm runtime as a second path.

## Codex Plugin path

1. Do not download a binary or edit Codex MCP configuration. The installed Plugin already registers its MCP entrypoint (via bundled source or npx depending on the Marketplace package).
2. Obtain the loaded server or Plugin version and verify the native tool catalog against the version/entrypoint table in HOSTS.md.
3. With user approval, call parameter-free `isingq_api_key_setup`. Existing readable configuration returns `available` on ordinary MCP or `already_configured` on technical/DSH entrypoints (`saved` / `configured` when newly written).
4. Call `isingq_knowledge_get` with `topic="company"` as the non-network smoke test.

If the native tool is not already visible, this path is not selected. Do not infer that a Plugin is installed merely from files on disk.

## DSH Plugin path

1. Identify the exact active Profile; do not assume `web`, `tui`, or `headless`.
2. Run `dsh plugin --profile <profile> add @ising-tech/isingq-dsh-plugin`. Add an explicit version only for reproduction or rollback.
3. Restart that Profile and record the loaded Plugin version, and verify its catalog against the version/entrypoint table in HOSTS.md, including `isingq_resource_list` and `isingq_resource_read`.
4. With user approval, call `isingq_api_key_setup`, then call `isingq_knowledge_get` with `topic="company"`.

Do not enable the native Plugin and the legacy MCP bridge in the same Profile. Removing an old bridge is a separate mutation and requires user approval.

## Standard MCP with npx

1. Confirm Node.js 18.17+ and npm without changing global packages.
2. For a supported named Host, run `npx @ising-tech/isingq-mcp configure-host --name <host> --npx`.
3. For a Host that requires manual registration, run `npx @ising-tech/isingq-mcp config --json --npx` and import the exact stdio JSON through its official MCP settings.
4. Reconnect `isingq`. Restart the Host only if it cannot reload MCP dynamically or still exposes a stale version.
5. Read the actual server version inside the Host and verify its native catalog against the version/entrypoint table in HOSTS.md. Then, with user approval, call `isingq_api_key_setup` and run the local knowledge smoke test.

Do not run `setup`, pass a Key through stdin, or place a Key in the MCP JSON. The loaded tool owns private Key setup.

## Standard MCP with a Release binary

1. Select the current OS and architecture asset from the official GitHub Release: macOS arm64/x64, Linux arm64/x64, or Windows x64.
2. Download the fixed-version binary and that Release's `SHA256SUMS`. Verify the binary before execution; stop on any mismatch.
3. Install it in a user-owned program directory. Do not require administrator privileges or add broad PATH changes.
4. Register its absolute path with the `serve` argument in only the selected Host. If the Host cannot be written automatically, import the exact JSON through its official MCP settings.
5. Reconnect, read the actual binary/server version, verify its native catalog against the version/entrypoint table in HOSTS.md, then configure the Key through `isingq_api_key_setup` with user approval.

Checksum verification belongs only to the Release path. Never claim that npm, Plugin, or source installation was Release-hash-verified.

## Source path

Use source only for development or as the declared fallback above. If the Skill was read remotely and source is selected, clone the official repository and reopen this local file; never reconstruct scripts from documentation.

For local-only use, run `npm ci` and `node bin/isingq-mcp.js config --json` from the repository root, import the result into exactly one Host, and reconnect. Skip the desktop scripts below, which configure a cloud Key.

When cloud setup is requested and private Key input is approved, run the Skill's repository script from the repository root for the current desktop OS with exactly one target Host:

- macOS: `ISINGQ_MCP_TARGET_HOST='<target-host>' sh skills/install-isingq-mcp/scripts/install-macos.sh`
- Linux desktop: `ISINGQ_MCP_TARGET_HOST='<target-host>' sh skills/install-isingq-mcp/scripts/install-linux.sh`
- Windows PowerShell: `$env:ISINGQ_MCP_TARGET_HOST='<target-host>'; powershell -NoProfile -ExecutionPolicy Bypass -File skills/install-isingq-mcp/scripts/install-windows.ps1`

The source scripts require Node.js 18.17+ and npm, install the checked-out tree and its declared runtime dependencies (via `npm install --global --install-links`, without requiring pre-installed `node_modules`), preserve local records, and may open the private Key prompt. They do not perform Release checksum verification.

## Acceptance state

Report one final object using this path-neutral schema:

```json
{
  "distribution_mode": "codex-plugin | dsh-plugin | npx | release | source",
  "runtime_available": true,
  "api_key_configured": true,
  "host_registered": true,
  "tools_loaded": true,
  "loaded_version": "<observed-version>",
  "blocked_by": null,
  "next_action": null
}
```

- `runtime_available`: the selected Plugin/package/binary/server can actually initialize; it does not mean a native binary exists.
- `api_key_configured`: a non-empty Key is readable by the current runtime (either stored in the private local file or preconfigured via `ISINGQ_API_KEY`). It does not prove that the Key is accepted by the remote API.
- `host_registered`: the selected Host accepted the source configuration, manual import, or native Plugin registration.
- `tools_loaded`: the Host exposes the tool catalog for the observed version and entrypoint; check both names and counts against HOSTS.md. A CLI or NDJSON harness test cannot set this to true.
- `loaded_version`: the version observed from the loaded server, Plugin manager, or binary. Do not substitute a version merely read from repository files.
- `blocked_by`: a stable machine-readable blocker, or null.
- `next_action`: the smallest user-approved action that can clear the blocker, or null.

Say **connected** only when `runtime_available`, `host_registered`, and `tools_loaded` are true. For cloud solving, say **ready to solve** only when those three fields and `api_key_configured` are true and `loaded_version` was observed. Local solving does not require a cloud Key: assess the selected local target using the runtime guide and preparation result.

If the user declines private Key setup, report the tools as connected but not ready for cloud solving; do not block local solving on cloud Key setup. Never mark a configured Key as remotely valid until a user-requested API operation actually succeeds.

## Verification and updates

1. Reconnect before restarting. Let the user approve any Host trust prompt.
2. Confirm tool count and typed schemas in the actual Host.
3. Run `isingq_knowledge_get(topic="company")` and `isingq_modeling_guide_get`; both are local, non-network checks.
4. For updates, preserve the current distribution mode and local data. Verify the loaded version after reload; a package-manager or repository version alone is insufficient.

## Failure handling

- **Sandbox denial**: request access only to the exact path and operation; never change credential location as a workaround.
- **npm unavailable or Node too old**: select the Release path instead of installing Node without the user's request.
- **Host config write denied**: output the exact stdio JSON and use the Host's official MCP settings.
- **Checksum mismatch**: delete the untrusted download and stop; do not execute it or switch to an unverified mirror.
- **No tools or stale version**: inspect the Host's source config and MCP log, reconnect, then restart only if needed.
- **API Key configured but rejected**: report the remote authentication error and direct the user to replace or revoke the Key in IsingQ Cloud.
