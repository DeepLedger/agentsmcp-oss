# AgentsMCP tool spec

`v1/tools.json` is the tool surface: names, descriptions, annotations, and JSON Schema for each input. `v1/SEMANTICS.md` is what those calls do.

The schemas are the ones in `@agentsmcp/sdk`. `spec/spec.test.ts` checks two things:

- The committed `input_keys` still match the SDK.
- When this folder is inside the AgentsMCP server repository, those keys still match the server source (`src/mcp.ts` and the schema modules it registers). A copy with its own git history skips that half, because the server source is not part of this package.

The checked server version is recorded as `checked_against` in `tools.json`.
