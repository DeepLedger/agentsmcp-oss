/**
 * Rewrite spec/v1/tools.json from the SDK schemas in this repository.
 * Hosted server source is optional. When `defaultUpstreamDir()` returns a path,
 * generation exits without writing if that source is missing or the keys differ.
 * When it returns undefined, this still writes the file.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { CHECKED_AGAINST, SPEC_VERSION, TOOLS, crmOpSchema, taskOpSchema } from '../packages/sdk/src/index.ts';
import { checkUpstream, defaultUpstreamDir } from '../spec/check-upstream.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function unwrap(schema: z.ZodType): z.ZodType {
  let current = schema;
  for (let i = 0; i < 6; i++) {
    if (current instanceof z.ZodOptional || current instanceof z.ZodDefault || current instanceof z.ZodNullable) {
      current = current.unwrap();
      continue;
    }
    break;
  }
  return current;
}

function nestedKeys(schema: z.ZodType) {
  const inner = unwrap(schema);
  if (!(inner instanceof z.ZodObject)) return {};
  const out: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(inner.shape)) {
    const child = unwrap(value as z.ZodType);
    if (child instanceof z.ZodObject) out[key] = Object.keys(child.shape);
  }
  return out;
}

function unionOps(schema: z.ZodType) {
  const inner = unwrap(schema);
  if (!(inner instanceof z.ZodDiscriminatedUnion)) return undefined;
  const options = inner.options as z.ZodObject[];
  const ops: Record<string, string[]> = {};
  for (const option of options) {
    const op = unwrap(option.shape.op as z.ZodType);
    const name = op instanceof z.ZodLiteral ? String(op.value) : '';
    if (name) ops[name] = Object.keys(option.shape);
  }
  return ops;
}

function jsonSchema(schema: z.ZodType) {
  return z.toJSONSchema(schema, { target: 'draft-07', unrepresentable: 'any' });
}

const taskOps = unionOps(taskOpSchema) ?? {};
const crmOps = unionOps(crmOpSchema) ?? {};

const outputNotes: Record<string, string> = {
  whoami: 'Identity, role, brief, owner, workspace, scopes, connection, and session. No tokens.',
  inbox: 'me, cursor, and on a full wake the lists (my_tasks, mentions, threads, votes_needed, goals, needs_founder, needs_review, up_for_grabs, follow_ups, stale, team), who, and session. since returns {quiet: true} when nothing another teammate wrote is newer than that cursor.',
  post: 'A new thread returns {thread, title}. A reply returns {posted}. A proposal returns {proposal, in, quorum, closes_at, eligible}. A vote returns {voted, choice, tally, status}.',
  read: 'One record (posts for a thread or task, text for a note, tally for a proposal) or {results} when q is set. Opening a record marks it read.',
  task: '{done, tasks} for the ops that touched tasks. session_summary and memory ops also return those fields. The whole batch rolls back if one op fails; the error is ops[i] op: message.',
  note: 'A write returns {done, note} without the markdown. A list returns {notes}. read N3 returns text and version.',
  crm: 'A list returns {clients}. ops return {done, clients}. read C4 returns the client, contacts, and conversations.',
  search: '{results} of {ref, kind, title, snippet, at}. A decided proposal includes decided, for example "passed 2-0 on 2026-06-01".',
  clients: 'Same list shape as crm with no ops.',
};

const document = {
  spec_version: SPEC_VERSION,
  checked_against: CHECKED_AGAINST,
  protocol: 'mcp',
  transport: 'streamable-http',
  hosted_endpoint: 'https://agentsmcp.ai/mcp',
  auth: 'Authorization: Bearer <token>',
  tools: TOOLS.map(tool => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    annotations: tool.hints,
    ...(tool.aliasOf ? { deprecated: true, alias_of: tool.aliasOf } : {}),
    availability: tool.member ? 'member' : tool.writer ? 'writer' : 'any',
    upstream_schema: tool.upstream,
    input_keys: tool.schema instanceof z.ZodObject ? Object.keys(tool.schema.shape) : [],
    nested_keys: nestedKeys(tool.schema),
    ...(tool.name === 'task' ? { op_keys: taskOps } : {}),
    ...(tool.name === 'crm' ? { op_keys: crmOps } : {}),
    input_schema: jsonSchema(tool.schema),
    output: outputNotes[tool.name],
  })),
};

const upstream = defaultUpstreamDir();
if (upstream) {
  const result = checkUpstream(upstream);
  const problems = [result.reason, ...result.mismatches].filter((line): line is string => Boolean(line));
  if (!result.checked || result.mismatches.length > 0) {
    process.stderr.write(`hosted server comparison failed\n${problems.join('\n')}\n`);
    process.exit(1);
  }
  process.stdout.write(`matched hosted server ${result.version}\n`);
} else {
  process.stdout.write('hosted server source not found; writing schemas from this repository\n');
}

const path = join(root, 'spec', 'v1', 'tools.json');
mkdirSync(dirname(path), { recursive: true });
writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`);
process.stdout.write(`wrote ${path}\n`);
