# @ising-tech/isingq-mcp

Standard stdio MCP service for IsingQ public knowledge, OR hybrid and QUBO modeling guidance and validation, and cloud or private-network local solving.

[简体中文](https://github.com/ising-tech/isingq-toolkit/blob/main/packages/mcp/README.md) · English

## Quick start

If you are unfamiliar with terminals or MCP configuration, send this prompt to your current Agent:

```text
Read skills/install-isingq-mcp/SKILL.md from
https://github.com/ising-tech/isingq-toolkit and follow its instructions
to install IsingQ MCP only into the current Agent.
Never ask for or display my API Key in chat. Use the private system prompt if cloud setup is needed;
local-only solving does not require a cloud Key.
Reconnect isingq after installation. If dynamic reload is unavailable, ask me to restart,
then verify the loaded version and its corresponding MCP tools.
```

The installation guide selects one integration for your current Agent and operating system. It does not modify other Agents on your computer. If automatic registration is unavailable, it provides stdio configuration for manual import.

### Manual setup

Supports stdio MCP Hosts such as WorkBuddy, Claude Code, Cursor, and VS Code. The npx setup below requires Node.js **18.17+** and npm.

For a Host using the `mcpServers` format, save this configuration in its MCP settings and reconnect:

```json
{
  "mcpServers": {
    "isingq": {
      "command": "npx",
      "args": ["-y", "@ising-tech/isingq-mcp", "serve"]
    }
  }
}
```

Alternatively, run this command and use the `mcpServers` settings from its output:

```bash
npx @ising-tech/isingq-mcp config --json --npx
```

After reconnecting, verify the loaded version and the four tools below. Restart only if your Host cannot reload dynamically. For local development from source, run `npm ci` and `node bin/isingq-mcp.js config --json` in the repository directory.

## Basic use

Describe an optimization problem directly, or point the Agent to a local `.lp` / `.mps` model file. For example:

```text
Projects A, B, C, and D yield returns 8, 11, 6, and 9 with costs 3, 5, 2, and 4.
Budget is 7, choose at most two projects, and maximize total return.
Build an OR hybrid model and export local files first, then check live cloud hybrid pricing and wait for my confirmation.
```

For QUBO matrices and cloud or local device selection:

```text
Split A, B, C into two groups to maximize crossing edge weight: AB=3, AC=2, BC=1, with no group-size constraint.
Show the variables, objective, constraints, and matrix summary first. At solve confirmation, let me choose a cloud or local device and wait for my approval.
```

- **Cloud**: production hybrid solving is enabled by default at `https://api.isingq.com` (set `ISINGQ_HYBRID_ENV=off` to disable hybrid solving while keeping QUBO and local devices). Create a personal API Key in the [cloud console](https://console.isingq.com/api-keys) and configure it through the private prompt for hybrid quote lookup, optional free cloud precheck/import, and cloud submission. Paid cloud tasks choose an available voucher or balance from the live quote; free cloud QUBO models confirm directly.
- **Local**: ask to add/manage local solvers, enter a connection name and service address, and test the connection. Multiple devices are supported without a cloud API Key, voucher, or account balance (local devices currently use QUBO matrices).

Local modeling, validation, and browsing the public QUBO catalog need no cloud credentials, and saving a device connection does not submit a task; hybrid preparation (`prepare` live quotes), free cloud precheck/import, and cloud submission require a personal API Key. Ordinary hybrid solving uses a single confirmation step: `prepare` reads capabilities and live pricing only without uploading or archiving the model, and presents the quote, time limit, and freeze/settlement/unfreeze rules together; after explicit selection of an available payment method, a single `confirm_payment` automatically runs free OR validation or native `.lp`/`.mps` import (native import archives the file in the account; failure or exceeding the live encoding limit stops with zero charge) before creating the task. Capability flags set to `true` describe build support only; actual account, quote, and service availability are checked at runtime. Call records retain the original target and task number, displaying a verified web viewing link when available. Keep API Keys out of chat, MCP JSON, and logs.

## Default tools

| Tool | Purpose |
| --- | --- |
| `isingq_api_key_setup` | Configure the cloud API Key through a private prompt |
| `isingq_knowledge_get` | Query local public knowledge |
| `isingq_modeling_guide_get` | Get OR hybrid and QUBO modeling guidance and host capabilities |
| `isingq_solve` | Model artifacts, target selection, device management, submission, and task queries |

Advanced integrations can explicitly use `serve --technical` for 20 tools. Normal use does not require switching. An optional WorkBuddy production entrypoint `node bin/isingq-mcp.js serve --workbuddy` is also available (accepts default/`prod` or explicit `ISINGQ_HYBRID_ENV=off` to retain QUBO and local devices; rejects other environment values), incompatible with `--technical`, and never auto-switches external configs.

## Documentation

[Installation guide](https://github.com/ising-tech/isingq-toolkit/blob/main/skills/install-isingq-mcp/SKILL.md) · [Development and integration](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/DEVELOPMENT.md) · [Toolkit overview](https://github.com/ising-tech/isingq-toolkit/blob/main/README.en.md) · [Issues](https://github.com/ising-tech/isingq-toolkit/issues) · [Apache-2.0](https://github.com/ising-tech/isingq-toolkit/blob/main/LICENSE)
