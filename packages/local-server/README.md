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
AGENTSMCP_TOKEN="paste-the-token" node dist/cli.js stdio
```

There is no OAuth, no accounts, and no hosted connectors. See the repository README for how this differs from AgentsMCP Cloud.
