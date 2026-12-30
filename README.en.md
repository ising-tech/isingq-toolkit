<p align="center">
  <img src="https://raw.githubusercontent.com/ising-tech/isingq-toolkit/main/docs/assets/isingq-logo.png" width="500" alt="伊辛智能 · ISING INTELLIGENT">
</p>

<h1 align="center">IsingQ Toolkit</h1>

<p align="center">
  OR hybrid (including native .lp/.mps files) and QUBO modeling, local validation, and single-step cloud or private-network local solving for AI Agents
</p>

<p align="center">
  <a href="README.md">简体中文</a> · English ·
  <a href="#quick-start">Quick start</a> ·
  <a href="https://console.isingq.com/">Get an API Key</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@ising-tech/isingq-dsh-plugin"><img src="https://img.shields.io/npm/v/@ising-tech/isingq-dsh-plugin?label=DSH%20Plugin" alt="IsingQ DSH Plugin npm version"></a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/ising-tech/isingq-toolkit/main/docs/assets/isingq-toolkit-capabilities-demo.gif" width="800" alt="Modeling and solving demo (historical workflow)">
</p>

> Historical workflow demos. Use current tool counts.

Supports standard MCP, Codex Plugin, and the native DeepSeek Harness Plugin.

## Quick start

Send this to your current Agent:

```text
Read skills/install-isingq-mcp/SKILL.md in
https://github.com/ising-tech/isingq-toolkit and install IsingQ MCP
only into this Agent. Reconnect and verify the tools for the loaded version and entrypoint.
Local solving needs no cloud API Key. Configure one through the private prompt only for cloud use.
Never request or display my API Key in chat.
```

For manual standard MCP setup, use Node.js 18.17+ and npm:

```bash
# Print standard stdio JSON to import into any Host's mcpServers settings
npx @ising-tech/isingq-mcp config --json --npx
```

To write configuration directly for a supported named Host (`workbuddy`, `codex`, `claude-code`, `cursor`, or `vscode` — configure only the Host you actually use):

```bash
npx @ising-tech/isingq-mcp configure-host --name <host> --npx
```

After importing or writing the config, reconnect `isingq`; restart only if the Host cannot reload dynamically (`--name generic` writes `mcp.generic.json` instead of printing `mcpServers` JSON to stdout). Verify the version loaded by your Host after installation; to run from source for local development, see the [development guide](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/DEVELOPMENT.md).

Other installation options:

- **Without Node.js**: download the appropriate standalone program from [GitHub Releases](https://github.com/ising-tech/isingq-toolkit/releases), verify it with that Release's `SHA256SUMS`, and register its `serve` entrypoint.
- **Codex Plugin**: run `codex plugin marketplace add ising-tech/isingq-toolkit --ref main`, then `codex plugin add isingq-mcp@isingq-toolkit`. Verify the connection in a new task.
- **DeepSeek Harness**: use the [native Plugin](https://github.com/ising-tech/isingq-toolkit/blob/main/packages/dsh-plugin/README.en.md) (`packages/dsh-plugin#readme`). Avoid enabling an IsingQ MCP bridge in the same Profile.

### Installation demo

<p align="center">
  <img src="https://raw.githubusercontent.com/ising-tech/isingq-toolkit/main/docs/assets/isingq-toolkit-install-demo.gif" width="800" alt="Installation demo (historical workflow)">
</p>

## Basic use

Describe an optimization problem directly, or point the Agent to a local `.lp` / `.mps` model file. For example:

**OR hybrid modeling and single-step solving (default in 1.0.0)**:

```text
Projects A, B, C, and D yield returns 8, 11, 6, and 9 with costs 3, 5, 2, and 4.
Budget is 7, choose at most two projects, and maximize total return.
Build an OR hybrid model and export local files first, then check live cloud hybrid pricing and wait for my confirmation.
```

**QUBO matrix and cloud / local targets**:

```text
Split A, B, C into two groups to maximize the crossing edge weight:
AB=3, AC=2, BC=1, with no group-size constraint.
Show the variables, objective, constraints, and matrix summary first.
At solve confirmation, let me choose a cloud model or local device and wait for my approval.
```

1. **Model**: the Agent presents the model and local files. Local modeling, validation, and browsing the public QUBO cloud catalog need no cloud API Key.
2. **Prepare quote or target**: ordinary hybrid preparation (`prepare`) reads live capabilities and pricing only (requires a personal API Key, without uploading the model); QUBO preparation presents cloud models, local devices, and suitability advice (when no target is named and exactly one local device is saved, ordinary QUBO preparation may preselect that device; advice does not block your choice).
3. **Confirm once and submit**: review the target, data destination, and live quote or device impact before explicitly confirming. Paid cloud tasks present available payment methods from the live quote (balance or compute vouchers when enabled); free cloud QUBO targets and local devices use a simple confirmation. Hybrid submission automatically runs free validation or native file import first and stops with zero charge on failure or limit overflow.
4. **Check and review**: ask the Agent to poll the task and verify results against the original model; call records retain the original target and task number, and show a verified web viewing entry when available.

| Target | Initial setup | Resource use | Task viewing |
| --- | --- | --- | --- |
| Cloud | Create a personal API Key in the [cloud console](https://console.isingq.com/api-keys), then ask the Agent to open the private `isingq_api_key_setup` prompt | Paid tasks choose an available voucher or balance from the live quote; free cloud models confirm directly | Query by task number via Agent; verified web viewing link shown when available |
| Local | Ask to add/manage local solvers; enter a connection name and service address on the configuration page and test the connection | Uses the selected device, without cloud vouchers or balance (currently QUBO matrices) | Query by task via Agent; verified local URL shown when available |

You can save multiple named local devices. Saving a connection does not submit a task. Local modeling, validation, and the public cloud QUBO catalog need no personal Key; hybrid preparation quotes, free cloud precheck/import, and cloud task submission require a personal API Key. Keep API Keys out of chat, MCP JSON, and logs.

## Tools and versions

These counts apply to **1.0.0** (the earlier 0.9.1 native plugin has 21 tools). Verify the entrypoint and version your host actually loaded.

| Entrypoint | Tool count |
| --- | ---: |
| Standard MCP default (`serve`) | 4 |
| Optional WorkBuddy production entrypoint (`node bin/isingq-mcp.js serve --workbuddy`) | 4 |
| Standard MCP technical (`serve --technical`) | 20 |
| Native DSH Plugin | 22 |

Default MCP exposes `isingq_api_key_setup`, `isingq_knowledge_get`, `isingq_modeling_guide_get`, and the unified `isingq_solve`. The native DSH plugin also exposes `isingq_solve`. The optional `node bin/isingq-mcp.js serve --workbuddy` entrypoint targets WorkBuddy production (also accepts explicit `ISINGQ_HYBRID_ENV=off` to keep QUBO and local devices while disabling hybrid solving; rejects other environment values), cannot be combined with `--technical`, and does not modify external host configs.

Production hybrid solving is enabled by default at `https://api.isingq.com`, alongside existing QUBO cloud and local device flows. `ISINGQ_HYBRID_ENV` defaults to `prod` when unset; set `ISINGQ_HYBRID_ENV=off` (or empty/unrecognized values) to disable hybrid solving while retaining QUBO and local devices. Production uses `ISINGQ_API_KEY` or the standard local credential file. Capability flags such as `hybrid_prepare` and `hybrid_submit` being `true` describe build support only and do not guarantee runtime account, credential, or service availability. See the [development guide](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/DEVELOPMENT.md) for staging isolation and contributor workflows.

Ordinary hybrid solving uses a single confirmation step:

- **Local modeling (`model`)**: runs offline with no API Key and exports `model.md` and `or-model.json` (three files for QUBO).
- **Zero-upload preparation (`prepare`)**: omits `precheck_consent` by default and queries live capabilities and pricing (requires a personal API Key) without uploading or archiving the model, presenting the quote, time limit, available payment methods, and settlement rules together (plus a read-only local-solver notice in production when local profiles exist).
- **Single confirmation and submission (`confirm_payment`)**: after the user explicitly selects an available payment method to solve, a single call runs free cloud validation or native `.lp`/`.mps` import first (native import archives the file in the account; failure or exceeding the live encoding limit stops immediately with no freeze or charge), then freezes balance or compute vouchers and creates the task.
- **Settlement and boundaries**: feasible solutions, proven infeasibility, or formal timeout without a solution settle the charge; failures or allowed cancellations release the freeze, with no automatic payment switch, supplementary payment, or resubmission. Production OpenAPI has removed supplementary payment, and expired quotes require refreshing and reconfirming. Explicit opt-in free precheck/import preview remains available when requested and approved for that run. See [guided solve](docs/guided-solve.md) and [hybrid solver flow](docs/hybrid-solver-flow.md).

## Updates and help

Toolkit's built-in version check provides notices. Installation and reload depend on your integration method. An expert-managed entrypoint maintains its tools under the expert's compatibility policy.

- **Missing tools or an unchanged version**: check the connection source and loaded version, reconnect, then restart if needed. Avoid duplicate entrypoints.
- **Local device unavailable**: check the network and service address, then test the connection on the management page. A cloud Key is unnecessary.
- **Cloud authentication failure**: replace the Key through the private prompt; never paste it into chat.

[Development and integration](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/DEVELOPMENT.md) · [Solver target API](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/solver-targets.md) · [Core SDK](packages/core/README.en.md) ([zh](packages/core/README.md)) · [Security](SECURITY.md) · [Apache-2.0](LICENSE)
