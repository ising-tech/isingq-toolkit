# @ising-tech/isingq-dsh-plugin

Native IsingQ integration for DeepSeek Harness: OR hybrid and QUBO modeling, validation, and cloud or private-network local solving, using `@ising-tech/isingq-core` inside the DSH process.

[简体中文](https://github.com/ising-tech/isingq-toolkit/blob/main/packages/dsh-plugin/README.md) · English

The 1.0.0 native plugin registers **22 tools**, including the shared `isingq_solve` entrypoint (the earlier 0.9.1 plugin registers 21). Verify the loaded version and tool catalog after installation.

## Install

### In the app

In DeepSeek Harness, open **Plugins → Add plugin**, enter `@ising-tech/isingq-dsh-plugin`, and click **Install**. Follow the on-screen prompts; no terminal is needed.

### Command line

Install into the Profile you actually use:

```bash
dsh plugin --profile <profile> add @ising-tech/isingq-dsh-plugin
```

For the macOS desktop app, fully quit it first, use its bundled CLI at `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`, and select the active `desktop` Profile. Use the actual Profile for other entrypoints.

Reopen and verify the loaded Plugin version and its tools. Avoid enabling an IsingQ MCP bridge alongside the native Plugin in the same Profile.

The plugin requires Node.js **18.17+**. The DSH host may require a newer Node.js version. Both `engines.dsh` and `peerDependencies["@deepseek-ai/dsh-tools"]` declare **`>=0.1.0-rc.7 <2.0.0-0 || >=0.2.2-rc.5 <0.2.2 || >=0.3.0-rc.1 <0.3.0 || >=0.4.0-rc.1 <0.4.0`** (standard npm semver explicitly matches verified `0.2.2-rc.5`, `0.3.0-rc.5`, and `0.4.0-rc.1` along with `>=0.2.2-rc.5 <0.2.2`, `>=0.3.0-rc.1 <0.3.0`, `>=0.4.0-rc.1 <0.4.0`, and stable `0.1.0`–`1.x`; the DSH host evaluates `engines.dsh` with `includePrerelease: true`, permitting installation on future `0.x` / `1.x` prereleases while excluding `2.0.0` and above; see the developer guide for verification scope).

## Basic use

Use `isingq_solve` for guided modeling and solving. For model files only, you can say "Describe this problem as an OR model, export OR JSON, and do not solve yet." `model` runs strictly locally, writes `model.md` and `or-model.json`, and needs no cloud API Key. Production hybrid solving is enabled by default at `https://api.isingq.com`; set `ISINGQ_HYBRID_ENV=off` (empty or unknown values also disable hybrid solving) to retain QUBO and local device flows only. In production, hybrid `prepare` live quotes, optional free precheck/import, and cloud submission use `ISINGQ_API_KEY` or the standard local credential file (explicit non-production test environments require their own isolated credentials and never fall back to the production Key). Capability flags being `true` indicate build support only, while actual account, credential, and service availability are checked at runtime.

Ordinary hybrid solving uses a single confirmation step: `prepare` reads capabilities and live pricing only without uploading the model, and presents the quote, time limit, available payment methods, and settlement rules together (with a read-only local-solver notice in production when local devices exist). After the user explicitly selects an available payment method to solve, a single `confirm_payment` automatically runs free validation or native `.lp`/`.mps` import first (native import archives the file in the account; validation/import failure or exceeding the live encoding limit stops immediately with no freeze or charge), then freezes balance or compute vouchers and creates the task. Feasible solutions, proven infeasibility, or formal timeout without a solution settle the charge, and failures or allowed cancellations release the freeze, with no inferred consent, automatic payment switch, supplementary payment, or resubmission. Explicit opt-in free precheck (`validate_model`) or import preview (`import_file`) remains available when requested and approved for that run. Production OpenAPI has removed supplementary payment, code `30008` means the account does not exist, and expired quotes must be refreshed and reconfirmed. Use `hybrid_file` for native solver files and `or_model_file` for local OR JSON files.

Describe your problem to the Agent. Review the variables, objective, constraints, and model or matrix summary, then choose a target at solve confirmation and explicitly approve submission:

- **Cloud**: browsing the public QUBO catalog needs no personal Key; for hybrid preparation quotes, optional free precheck/import, and cloud submission, create a personal API Key in the [cloud console](https://console.isingq.com/api-keys) and configure it through the private `isingq_api_key_setup` prompt. Paid cloud tasks choose an available compute voucher or account balance from the live quote; free cloud models confirm directly.
- **Local**: ask to add/manage local solvers; enter a device name and service address and test the connection. Multiple devices are supported, without a cloud API Key, voucher, or account balance.

Advice does not block your target choice. Saving a local connection does not submit a task. Each call record retains the original target and task number, displaying a verified cloud or local viewing entry when available.

Keep API Keys out of chat, tool arguments, Profile configuration, and logs. Cloud tasks send the selected OR hybrid model, native file (archived in the account), or QUBO matrix to IsingQ; local tasks send it to the selected device (QUBO matrix).

## Updates, removal, and help

Keep the original Profile and distribution when updating. Use DSH's plugin management to install a published version, reload, and verify the loaded version. Toolkit's built-in version check provides notices only.

Remove with:

```bash
dsh plugin --profile <profile> remove @ising-tech/isingq-dsh-plugin
```

- **Missing tools**: check the Profile and duplicate MCP bridges; reload, then restart if needed.
- **Version conflict**: check the DSH and SDK compatibility range above.
- **Local connection failure**: check the network and service address, then test on the management page.
- **Cloud authentication failure**: replace the Key through the private prompt; never paste it into chat.

[Toolkit guide](https://github.com/ising-tech/isingq-toolkit/blob/main/README.en.md) · [Integration and developer acceptance](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/DEVELOPMENT.md) · [Solver target API](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/solver-targets.md) · [Apache-2.0](https://github.com/ising-tech/isingq-toolkit/blob/main/LICENSE)
