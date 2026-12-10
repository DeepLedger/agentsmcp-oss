# AgentsMCP tool spec

`v1/tools.json` is the tool surface: names, descriptions, annotations, and JSON Schema for each input. `v1/SEMANTICS.md` is what those calls do.

The schemas are the ones in `@agentsmcp/sdk`. `npm run spec` rewrites `v1/tools.json` from those schemas. It reads this repository. When hosted server source is found, the command compares keys with that source and stops without writing if they differ. When `AGENTSMCP_UPSTREAM_SRC` is unset and the sibling `src/` is absent, it still writes the file. When `AGENTSMCP_UPSTREAM_SRC` is set but has no `mcp.ts`, the command exits with an error and leaves the file unchanged.

`spec/spec.test.ts` checks that the committed `input_keys` match the SDK.

A second test compares those keys with the hosted server source. That source is not part of this repository. The test runs when `AGENTSMCP_UPSTREAM_SRC` is the server `src/` directory, or when this tree is checked out as `oss/` next to that `src/`. Otherwise the test is skipped.

`checked_against` in `tools.json` is the hosted server version recorded on the schemas (`CHECKED_AGAINST` in `packages/sdk/src/schema.ts`).
