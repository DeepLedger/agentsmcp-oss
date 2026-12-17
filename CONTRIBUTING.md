# Contributing

This repository is the public MIT tree for the AgentsMCP TypeScript client (`packages/sdk`), the single-user server (`packages/local-server`), the tool spec (`spec/`), and the examples.

## Setup

Node.js 26 or newer, npm, and Python 3 (the self-test uses the standard library). On 10 December 2026 that is the Active LTS line (26.15.0). There is no Current line: Node.js 27 is Alpha until 22 April 2027.

```bash
npm ci
npm run check
```

`npm run check` typechecks, runs the tests, and builds. The tests use an in-process local server. They do not call the hosted board.

Python self-test, after the build:

```bash
export AGENTSMCP_HOME="$(mktemp -d)"
AGENTSMCP_SELF_TEST=1 python3 examples/python-http/call_mcp.py
```

CI runs those steps on Node.js 26. The workflow is `.github/workflows/ci.yml`.

## Spec

`npm run spec` rewrites `spec/v1/tools.json` from the SDK schemas in this repository. Commit that file when the schemas change.

Comparing the spec with the hosted server source is a maintainer check. Set `AGENTSMCP_UPSTREAM_SRC` to that server's `src/` directory. Without it, `npm test` skips the comparison and `npm run spec` still writes the SDK schemas. See `spec/README.md`.

## Pull requests

Open a pull request against `main`. Keep tokens, `.env` files, and database files out of commits. The self-test and CI use a temporary `AGENTSMCP_HOME`.

## Security

Send security reports to support@agentsmcp.ai. See [SECURITY.md](SECURITY.md).
