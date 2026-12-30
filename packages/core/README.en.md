# @ising-tech/isingq-core

Node.js SDK for integration developers, providing OR hybrid and QUBO modeling guidance, validation, matrix export, objective evaluation, variable decoding, and cloud or private-network local solver integration. MCP, DSH, and the expert CLI share this package.

[简体中文](https://github.com/ising-tech/isingq-toolkit/blob/main/packages/core/README.md) · English

Agent users can use [MCP](https://www.npmjs.com/package/@ising-tech/isingq-mcp) or the [DSH Plugin](https://www.npmjs.com/package/@ising-tech/isingq-dsh-plugin) directly.

## Install

Requires Node.js **18.17+**.

```bash
npm install @ising-tech/isingq-core
```

## Minimal example

Use CommonJS to validate a QUBO and evaluate a given bitstring locally, without network access or an API Key:

```js
const { validateQubo, objectiveEnergy } = require('@ising-tech/isingq-core');
const { qubo, summary } = validateQubo({
  num_bits: 2,
  linear: [{ index: 0, coefficient: -1 }],
});
console.log(summary.num_bits);            // 2
console.log(objectiveEnergy(qubo, [1, 0])); // -1
```

## Common APIs

| API | Purpose |
| --- | --- |
| `modelingGuide(problemSummary)` | Get full technical OR hybrid and QUBO modeling steps and constraint handling guidance |
| `ordinaryModelingGuide(problemSummary)` | Get ordinary-flow OR hybrid and QUBO examples plus the loaded build's read-only `capabilities` |
| `SOLVE_CAPABILITIES` | Frozen capability declaration for the loaded build (`or_model`, `hybrid_prepare`, `hybrid_submit`, `confirm_payment`, etc.) |
| `validateQubo(input)` | Validate and normalize a QUBO, returning the model and summary |
| `matrixDocument(input)` | Generate CSV matrix content and its digest |
| `modelDigest(input)` | Generate a full model digest including coefficients, the constant offset, and variable mappings |
| `objectiveEnergy(qubo, bits)` | Evaluate the QUBO objective for a bitstring, including the constant offset |
| `decodeBits(qubo, bits)` | Decode a bitstring using the model's variable mapping |
| `SolverService` | Manage local connections and solve targets, exposing the unified `guideSolve(args)` entry (OR hybrid and QUBO) plus technical preparation, submission, and task queries |

The caller constructs the business model and obtains user confirmation. Local modeling, validation, and browsing the public cloud QUBO catalog need no cloud API Key; hybrid preparation quotes, free cloud precheck/import, and cloud submission require an environment-scoped personal API Key. Paid cloud tasks require an explicit selection among available payment methods from the live quote, while free cloud models and local solving require no cloud payment (and local solving needs no cloud API Key). Capability flags set to `true` indicate build support only, not runtime availability.

## Documentation

[API and data contracts](https://github.com/ising-tech/isingq-toolkit/blob/main/packages/core/API.md) · [Full model digest specification](https://github.com/ising-tech/isingq-toolkit/blob/main/packages/core/MODEL-DIGEST.md) · [Solver target integration](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/solver-targets.md) · [Guided solve flow](https://github.com/ising-tech/isingq-toolkit/blob/main/docs/guided-solve.md) · [Apache-2.0](https://github.com/ising-tech/isingq-toolkit/blob/main/LICENSE)
