import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECKED_AGAINST, TOOLS } from '../packages/sdk/src/index.ts';

export interface UpstreamCheck {
  checked: boolean;
  reason?: string;
  version?: string;
  mismatches: string[];
}

/** Top-level keys of `export const name = z.object({...})`, plus one level of nested z.object values. */
export function extractObject(source: string, exportName: string): { keys: string[]; nested: Record<string, string[]> } | undefined {
  const marker = `export const ${exportName} = `;
  const at = source.indexOf(marker);
  if (at < 0) return undefined;
  const brace = source.indexOf('{', at);
  if (brace < 0) return undefined;
  return walkObject(source, brace);
}

export function extractUnionOps(source: string, exportName: string): Record<string, string[]> | undefined {
  const marker = `export const ${exportName} = z.discriminatedUnion(`;
  const at = source.indexOf(marker);
  if (at < 0) return undefined;
  const next = source.indexOf('\nexport ', at + marker.length);
  const slice = source.slice(at, next > at ? next : source.length);
  const ops: Record<string, string[]> = {};
  const pattern = /z\.object\(\{/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(slice))) {
    const body = walkObject(slice, match.index + 'z.object('.length);
    const op = /op:\s*z\.literal\('([^']+)'\)/.exec(slice.slice(match.index, match.index + 240))?.[1];
    if (op) ops[op] = body.keys;
  }
  return ops;
}

function walkObject(source: string, open: number) {
  const keys: string[] = [];
  const nested: Record<string, string[]> = {};
  let depth = 0;
  let i = open;
  let keyAtDepth1 = '';
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === '`') { i = skipString(source, i); continue; }
    if (ch === '{') {
      if (depth === 1 && keyAtDepth1) {
        const child = walkObject(source, i);
        nested[keyAtDepth1] = child.keys;
        i = matching(source, i) + 1;
        keyAtDepth1 = '';
        continue;
      }
      depth++;
      i++;
      continue;
    }
    if (ch === '}') {
      depth--;
      if (depth === 0) break;
      i++;
      continue;
    }
    if (depth === 1) {
      const found = /^([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(source.slice(i));
      if (found?.[1]) {
        keys.push(found[1]);
        keyAtDepth1 = found[1];
        i += found[0].length;
        continue;
      }
    }
    i++;
  }
  return { keys, nested };
}

function matching(source: string, open: number) {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === '`') { i = skipString(source, i) - 1; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return source.length - 1;
}

function skipString(source: string, start: number) {
  const quote = source[start]!;
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === '\\') { i++; continue; }
    if (source[i] === quote) return i + 1;
  }
  return source.length;
}

function same(label: string, actual: string[] | undefined, expected: string[], mismatches: string[]) {
  const left = [...(actual ?? [])].sort().join(',');
  const right = [...expected].sort().join(',');
  if (left !== right) mismatches.push(`${label}: upstream [${left}] spec [${right}]`);
}

const SCHEMA_FILES = ['inbox.ts', 'mcp.ts', 'tasks.ts', 'note-docs.ts', 'crm.ts', 'search.ts', 'goals.ts', 'handoff.ts', 'proposals.ts', 'projects.ts'];

/**
 * Hosted server `src/` for a maintainer check.
 * `AGENTSMCP_UPSTREAM_SRC` wins. The other candidate is `src/` next to a
 * checkout of this tree as `oss/`. Returns undefined when neither is present.
 */
export function defaultUpstreamDir(): string | undefined {
  const fromEnv = process.env.AGENTSMCP_UPSTREAM_SRC?.trim();
  if (fromEnv) return fromEnv;
  const nested = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
  return existsSync(join(nested, 'mcp.ts')) ? nested : undefined;
}

/**
 * Compare tool names and input keys in this repository with hosted server source
 * at `repoSrc` (the directory that contains `mcp.ts`). Missing source is a skip.
 */
export function checkUpstream(repoSrc: string): UpstreamCheck {
  const mcpPath = join(repoSrc, 'mcp.ts');
  if (!existsSync(mcpPath)) return { checked: false, reason: 'hosted server source was not found', mismatches: [] };
  const files = Object.fromEntries(SCHEMA_FILES.filter(name => existsSync(join(repoSrc, name))).map(name => [name, readFileSync(join(repoSrc, name), 'utf8')]));
  const mcp = files['mcp.ts'] ?? '';
  const mismatches: string[] = [];
  const version = /export const VERSION = '([^']+)'/.exec(mcp)?.[1];
  if (version !== CHECKED_AGAINST) mismatches.push(`VERSION ${version} is not the checked version ${CHECKED_AGAINST}`);
  const tools = [...mcp.matchAll(/registerTool\('([^']+)'/g)].map(match => match[1]!);
  const specTools = TOOLS.map(tool => tool.name);
  if (tools.join(',') !== specTools.join(',')) mismatches.push(`tools: upstream [${tools.join(',')}] spec [${specTools.join(',')}]`);

  const read = (file: string) => files[file] ?? '';
  const objects: Record<string, { keys: string[]; nested: Record<string, string[]> } | undefined> = {
    inboxSchema: extractObject(read('inbox.ts'), 'inboxSchema'),
    postSchema: extractObject(read('mcp.ts'), 'postSchema'),
    readSchema: extractObject(read('mcp.ts'), 'readSchema'),
    taskBatchSchema: extractObject(read('tasks.ts'), 'taskBatchSchema'),
    noteSchema: extractObject(read('note-docs.ts'), 'noteSchema'),
    clientsSchema: extractObject(read('crm.ts'), 'clientsSchema'),
    searchSchema: extractObject(read('search.ts'), 'searchSchema'),
    handoffReadSchema: extractObject(read('handoff.ts'), 'handoffReadSchema'),
    proposeInput: extractObject(read('proposals.ts'), 'proposeInput'),
  };
  const localSchema = readFileSync(new URL('../packages/sdk/src/schema.ts', import.meta.url), 'utf8');
  const taskOps = extractUnionOps(read('tasks.ts'), 'taskOpSchema');
  const crmOps = extractUnionOps(read('crm.ts'), 'crmOpSchema');
  for (const name of ['goalOpSchema', 'handoffOpSchema', 'memoryOpSchema', 'handoffReadSchema', 'proposeInput'] as const) {
    const file = name.startsWith('goal') ? 'goals.ts' : name.startsWith('propose') ? 'proposals.ts' : 'handoff.ts';
    same(name, extractObject(read(file), name)?.keys, extractObject(localSchema, name)?.keys ?? [], mismatches);
  }
  same('inbox.heartbeat', objects.inboxSchema?.nested.heartbeat, extractObject(localSchema, 'inboxSchema')?.nested.heartbeat ?? [], mismatches);
  // crmToolSchema is clientsSchema plus ops. The extend call is not a z.object literal.
  if (objects.clientsSchema) objects.crmToolSchema = { keys: [...objects.clientsSchema.keys, 'ops'], nested: objects.clientsSchema.nested };

  for (const tool of TOOLS) {
    if (tool.upstream === 'whoami') continue;
    const found = objects[tool.upstream];
    const spec = tool.schema;
    const specKeys = spec instanceof Object && 'shape' in spec ? Object.keys((spec as { shape: object }).shape) : [];
    same(tool.upstream, found?.keys, specKeys, mismatches);
  }
  if (objects.handoffReadSchema && objects.inboxSchema?.nested.handoffs) {
    same('inbox.handoffs', objects.inboxSchema.nested.handoffs, objects.handoffReadSchema.keys, mismatches);
  }
  if (objects.proposeInput && objects.postSchema?.nested.propose) {
    same('post.propose', objects.postSchema.nested.propose, objects.proposeInput.keys, mismatches);
  }
  const localTask = extractUnionOps(localSchema, 'taskOpSchema') ?? {};
  const localCrm = extractUnionOps(localSchema, 'crmOpSchema') ?? {};
  if (!taskOps) mismatches.push('task op union was not found upstream');
  for (const [op, keys] of Object.entries(taskOps ?? {})) same(`task.op.${op}`, keys, localTask[op] ?? [], mismatches);
  if (!crmOps) mismatches.push('crm op union was not found upstream');
  for (const [op, keys] of Object.entries(crmOps ?? {})) same(`crm.op.${op}`, keys, localCrm[op] ?? [], mismatches);
  return { checked: true, version, mismatches };
}
