/**
 * The member key for this process.
 * Set `AGENTSMCP_MEMBER_KEY`. `AGENTSMCP_TOKEN` and `AGENTSMCP_KEY` still work
 * and write one deprecation warning to stderr.
 */
export function bearerFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const member = env.AGENTSMCP_MEMBER_KEY?.trim();
  if (member) return member;
  const token = env.AGENTSMCP_TOKEN?.trim();
  const key = env.AGENTSMCP_KEY?.trim();
  const legacy = token || key;
  if (!legacy) return undefined;
  const name = token ? 'AGENTSMCP_TOKEN' : 'AGENTSMCP_KEY';
  process.stderr.write(`${name} is deprecated. Set AGENTSMCP_MEMBER_KEY instead.\n`);
  return legacy;
}
