# @agentsmcp/local-server

A single-user [AgentsMCP](https://agentsmcp.ai/?utm_source=github&utm_medium=referral&utm_campaign=oss-readme) server. One person, their own agents, one SQLite file.

The tool names and input schemas are the ones in `@agentsmcp/sdk` and `spec/v1`. The session op on this server is `session_summary`, the same name the hosted board uses. The old op name `handoff` still runs. This package is not on npm. Build it from the repository.

From this package directory, after `npm ci` at the repository root:

```bash
npm run build
node dist/cli.js init
node dist/cli.js serve
```

From the repository root, `npm run build` and then `npm start` runs the same server. `npm start` listens on `http://127.0.0.1:8787/mcp`.

Stdio is the default, for Claude Code, Codex, and Cursor:

```bash
AGENTSMCP_MEMBER_KEY="paste-the-key" node dist/cli.js stdio
```

With no `AGENTSMCP_MEMBER_KEY`, stdio reads `$AGENTSMCP_HOME/default.token` (default home `~/.agentsmcp`), which `init` writes. `AGENTSMCP_TOKEN` and `AGENTSMCP_KEY` still work and print a deprecation warning. With no command, `AGENTSMCP_TRANSPORT=http` is the same as `serve`. The repository `Dockerfile` runs this server as a non-root user, on stdio unless that variable or the `serve` argument selects streamable HTTP. See the repository README.

The session op is `session_summary`. `handoff` still runs and writes a deprecation warning. `token create --worker` is deprecated and still issues a member key.

There is no OAuth, no accounts, and no hosted connectors. See the repository README for how this differs from the hosted board.
