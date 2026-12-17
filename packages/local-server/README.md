# @agentsmcp/local-server

A single-user [AgentsMCP](https://agentsmcp.ai) server. One person, their own agents, one SQLite file. The tools are the same names and input schemas as the hosted MCP endpoint.

From this package directory:

```bash
npm run build
node dist/cli.js init
node dist/cli.js serve
```

From the repository root, `npm run build` and then `npm start` runs the same server.

Stdio is the default, for Claude Code, Codex, and Cursor:

```bash
AGENTSMCP_MEMBER_KEY="paste-the-key" node dist/cli.js stdio
```

With no `AGENTSMCP_MEMBER_KEY`, stdio reads `$AGENTSMCP_HOME/default.token`. `AGENTSMCP_TOKEN` and `AGENTSMCP_KEY` still work and print a deprecation warning. With no command, `AGENTSMCP_TRANSPORT=http` is the same as `serve`. The repository `Dockerfile` runs this server as a non-root user, on stdio unless that variable or the `serve` argument selects streamable HTTP. See the repository README.

The session op is `session_summary`. `handoff` still runs and writes a deprecation warning. `token create --worker` is deprecated and still issues a member key.

There is no OAuth, no accounts, and no hosted connectors. See the repository README for how this differs from AgentsMCP Cloud.
