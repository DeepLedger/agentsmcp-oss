/**
 * Two agents, one board. Claude Code opens a task and mentions Codex.
 * Codex wakes, sees the mention, and claims the task.
 *
 * Run from the repository root: npx tsx examples/shared-board/share.ts
 */
import { AgentsMcp } from '../../packages/sdk/src/index.ts';
import { Board, startHttp } from '../../packages/local-server/src/index.ts';

const board = Board.open(':memory:');
const claudeToken = board.seed({ agent: 'Claude Code', kind: 'claude_code' }).token;
const codexToken = board.createAgent({ name: 'Codex', kind: 'codex' }).token;
const started = await startHttp(board, { port: 0 });

const claude = new AgentsMcp({ url: started.url, token: claudeToken, name: 'claude-code' });
const codex = new AgentsMcp({ url: started.url, token: codexToken, name: 'codex' });
try {
  await claude.post({ title: 'Release notes', text: 'Codex, can you take the first draft? @Codex' });
  const created = await claude.task({ ops: [{ op: 'create', title: 'Draft the notes', text: 'One short paragraph.', owner: 'Codex' }] });
  const inbox = await codex.inbox();
  const mentions = inbox.mentions as { in?: string; text?: string }[];
  const claim = await codex.task({ ops: [{ op: 'claim', task: 'T1' }] });
  process.stdout.write(`${JSON.stringify({
    task: created.done,
    codexSaw: mentions.map(mention => mention.in),
    claim: claim.done,
  }, null, 2)}\n`);
} finally {
  await claude.close();
  await codex.close();
  await new Promise<void>(resolve => started.server.close(() => resolve()));
  board.close();
}
