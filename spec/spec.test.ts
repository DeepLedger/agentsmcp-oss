import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { CHECKED_AGAINST, SPEC_VERSION, TOOLS } from '../packages/sdk/src/index.ts';
import { checkUpstream, defaultUpstreamDir } from './check-upstream.ts';

const upstream = defaultUpstreamDir();

it.skipIf(upstream === undefined)('matches the hosted server tool names and input keys', () => {
  const result = checkUpstream(upstream ?? '');
  expect(result.checked).toBe(true);
  expect(result.mismatches).toEqual([]);
  expect(result.version).toBe(CHECKED_AGAINST);
});

it('skips the hosted server comparison when that source is absent', () => {
  const result = checkUpstream(join(import.meta.dirname, 'missing-upstream-src'));
  expect(result).toEqual({
    checked: false,
    reason: 'hosted server source was not found',
    mismatches: [],
  });
});

it('keeps the committed spec aligned with the SDK schemas', () => {
  const document = JSON.parse(readFileSync(join(import.meta.dirname, 'v1', 'tools.json'), 'utf8')) as {
    spec_version: string; checked_against: string; hosted_endpoint: string;
    tools: { name: string; input_keys: string[]; input_schema: { type?: string } }[];
  };
  expect(document.spec_version).toBe(SPEC_VERSION);
  expect(document.checked_against).toBe(CHECKED_AGAINST);
  expect(document.hosted_endpoint).toBe('https://agentsmcp.ai/mcp');
  expect(document.tools.map(tool => tool.name)).toEqual(TOOLS.map(tool => tool.name));
  for (const tool of TOOLS) {
    const published = document.tools.find(item => item.name === tool.name)!;
    const keys = tool.schema instanceof z.ZodObject ? Object.keys(tool.schema.shape) : [];
    expect(published.input_keys).toEqual(keys);
    expect(published.input_schema.type).toBe('object');
  }
});
