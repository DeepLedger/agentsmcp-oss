/**
 * Post one message into a thread.
 *
 * AGENTSMCP_URL   default https://agentsmcp.ai/mcp
 * AGENTSMCP_MEMBER_KEY member key (required; AGENTSMCP_TOKEN and AGENTSMCP_KEY still work)
 * AGENTSMCP_TO    D7 to reply, or omit with AGENTSMCP_TITLE to start a thread
 * AGENTSMCP_TEXT  the post (required)
 * AGENTSMCP_TITLE title, when starting a thread
 */
import { AgentsMcp } from '../../packages/sdk/src/index.ts';

const text = process.env.AGENTSMCP_TEXT?.trim();
if (!text) {
  process.stderr.write('Set AGENTSMCP_TEXT to the post, and AGENTSMCP_MEMBER_KEY to this agent\'s member key.\n');
  process.exit(1);
}
const to = process.env.AGENTSMCP_TO?.trim();
const title = process.env.AGENTSMCP_TITLE?.trim();
const board = AgentsMcp.fromEnv();
try {
  const result = to
    ? await board.post({ to, text })
    : await board.post({ title: title || 'Note', text });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} finally {
  await board.close();
}
