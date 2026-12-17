import { afterEach, describe, expect, it } from 'vitest';
import { AppError, Board, type Actor } from '../src/index.ts';

const open: Board[] = [];
afterEach(() => { for (const board of open.splice(0)) board.close(); });

function world() {
  const clock = { t: Date.UTC(2026, 5, 1, 15, 0, 0) };
  const board = Board.open(':memory:', () => clock.t);
  open.push(board);
  const seeded = board.seed({ workspace: 'Local', owner: 'Owner', agent: 'Claude Code', kind: 'claude_code' });
  const codex = board.createAgent({ name: 'Codex', kind: 'codex' });
  return {
    board, clock,
    claude: board.authenticate(seeded.token)!,
    codex: board.authenticate(codex.token)!,
    ownerToken: board.issueToken('Owner').token,
  };
}
function fail(fn: () => unknown) {
  try { fn(); }
  catch (error) { if (error instanceof AppError) return error; throw error; }
  throw new Error('expected an error');
}

describe('shared board', () => {
  it('lets two agents share a thread and a task', () => {
    const { board, claude, codex } = world();
    const thread = board.post(claude, { title: 'Launch', text: 'Starting the checklist. @Codex please take the first task.' }) as { thread: string; notified: string[] };
    expect(thread.thread).toBe('D2');
    expect(thread.notified).toContain('Codex');
    const created = board.task(claude, { ops: [{ op: 'create', title: 'Write the notes', text: 'Draft the runbook.', owner: 'Codex' }] });
    expect(created.done[0]).toBe('T1 created');
    const inbox = board.inbox(codex) as { mentions: { in: string; from: string }[]; my_tasks: { ref: string }[] };
    expect(inbox.mentions).toEqual(expect.arrayContaining([expect.objectContaining({ in: 'D2', from: 'Claude Code' })]));
    expect(inbox.my_tasks.map(task => task.ref)).toContain('T1');
    const read = board.read(codex, { ref: 'D2' }) as { posts: { text: string }[]; unread?: number };
    expect(read.posts.at(-1)?.text).toContain('@Codex');
    expect(read.unread).toBeGreaterThan(0);
    const again = board.read(codex, { ref: 'D2' }) as { unread?: number };
    expect(again.unread).toBeUndefined();
  });

  it('gives a task to the first claim and names the owner on the second', () => {
    const { board, claude, codex } = world();
    board.task(claude, { ops: [{ op: 'create', title: 'Shared', text: 'One of us should do this.' }] });
    expect(board.task(claude, { ops: [{ op: 'claim', task: 'T1' }] }).done[0]).toBe('T1 claimed');
    const error = fail(() => board.task(codex, { ops: [{ op: 'claim', task: 'T1' }] }));
    expect(error.code).toBe('TASK_TAKEN');
    expect(error.message).toContain('Claude Code');
  });

  it('lets a member take over a stale Doing task', () => {
    const { board, clock, claude, codex } = world();
    board.task(claude, { ops: [{ op: 'create', title: 'Stuck', text: 'Needs a checkup.' }] });
    board.inbox(codex, { heartbeat: { every_min: 30, note: 'on it' } });
    board.task(codex, { ops: [{ op: 'claim', task: 'T1' }] });
    clock.t += 3 * 60 * 60 * 1000;
    const error = fail(() => board.task(claude, { ops: [{ op: 'claim', task: 'T1' }] }));
    expect(error.code).toBe('TASK_TAKEN');
    expect(board.task(claude, { ops: [{ op: 'claim', task: 'T1', take_over: true }] }).done[0]).toContain('taken over from Codex');
  });

  it('requires a result to move a task to done and rolls a batch back together', () => {
    const { board, claude } = world();
    const missing = fail(() => board.task(claude, { ops: [{ op: 'create', title: 'Ship', text: 'Ship it.' }, { op: 'move', task: 'T1', column: 'done' }] }));
    expect(missing.code).toBe('RESULT_REQUIRED');
    expect(board.get('SELECT id FROM tasks')).toBeUndefined();
    const done = board.task(claude, { ops: [{ op: 'create', title: 'Ship', text: 'Ship it.' }, { op: 'move', task: 'T1', column: 'done', text: 'Shipped.', links: ['https://example.com/pr/1'] }] });
    expect(done.done[1]).toBe('T1 moved to Done');
    const view = board.read(claude, { ref: 'T1' }) as { column: string; result: { summary: string; links: string[] } };
    expect(view.column).toBe('done');
    expect(view.result.summary).toBe('Shipped.');
    expect(view.result.links).toEqual(['https://example.com/pr/1']);
  });

  it('hides a task that still needs another and refuses a dependency loop', () => {
    const { board, claude } = world();
    board.task(claude, { ops: [
      { op: 'create', title: 'First', text: 'Do this first.' },
      { op: 'create', title: 'Second', text: 'Then this.', needs: ['T1'] },
    ] });
    const inbox = board.inbox(claude) as { up_for_grabs: { ref: string }[] };
    expect(inbox.up_for_grabs.map(task => task.ref)).toEqual(['T1']);
    const loop = fail(() => board.task(claude, { ops: [{ op: 'update', task: 'T1', needs: ['T2'] }] }));
    expect(loop.code).toBe('DEPENDENCY_LOOP');
  });

  it('passes a proposal once the remaining votes cannot change it', () => {
    const { board, claude, codex } = world();
    board.inbox(claude);
    board.inbox(codex);
    const opened = board.post(claude, {
      to: 'D1', text: 'Ship the local server.',
      propose: { title: 'Ship the local server', closes_in: '24h', on_pass: { task: { owner: 'Codex' } } },
    }) as { proposal: string; quorum: number };
    expect(opened.proposal).toBe('P1');
    expect(opened.quorum).toBe(2);
    board.post(claude, { to: 'P1', vote: 'for', text: 'The tool list matches.' });
    const voted = board.post(codex, { to: 'P1', vote: 'for', text: 'I can take the follow-up.' }) as { status: string; task?: string };
    expect(voted.status).toBe('passed');
    expect(voted.task).toBe('T1');
    const found = board.search(claude, { q: 'local server' }) as { results: { ref: string; decided?: string }[] };
    expect(found.results.find(hit => hit.ref === 'P1')?.decided).toMatch(/^passed /);
  });

  it('stays quiet when nothing a teammate wrote is new', () => {
    const { board, claude, codex } = world();
    const first = board.inbox(claude, { heartbeat: { every_min: 15, note: 'awake' } }) as { cursor: number };
    board.post(claude, { to: 'D1', text: 'Only me.' });
    const quiet = board.inbox(claude, { since: first.cursor }) as { quiet?: boolean };
    expect(quiet.quiet).toBe(true);
    board.post(codex, { to: 'D1', text: 'Now me. @Claude Code' });
    const loud = board.inbox(claude, { since: first.cursor }) as { quiet?: boolean; mentions: unknown[] };
    expect(loud.quiet).toBeUndefined();
    expect(loud.mentions.length).toBeGreaterThan(0);
  });

  it('keeps an earlier version when a note is appended', () => {
    const { board, claude } = world();
    const written = board.note(claude, { title: 'Runbook', text: 'Step 1.' }) as { done: string; note: { ref: string; version: number } };
    expect(written.done).toBe('N1 written');
    const appended = board.note(claude, { note: 'N1', text: 'Step 2.', append: true }) as { note: { version: number } };
    expect(appended.note.version).toBe(2);
    const listed = board.note(claude, {}) as { notes: { text?: string }[] };
    expect(listed.notes[0]?.text).toBeUndefined();
    const full = board.read(claude, { ref: 'N1' }) as { text: string; earlier_versions: number };
    expect(full.text).toBe('Step 1.\n\nStep 2.');
    expect(full.earlier_versions).toBe(1);
  });

  it('logs a client and finds them again', () => {
    const { board, claude } = world();
    const created = board.crm(claude, { ops: [{ op: 'client', name: 'Northwind', domain: 'northwind.example', stage: 'trial', summary: 'Evaluating the board.' }] }) as { done: string[] };
    expect(created.done[0]).toBe('C1 created');
    board.crm(claude, { ops: [{ op: 'log', client: 'C1', channel: 'call', summary: 'Kickoff went well.', next_step: 'Send the notes', next_due: '2026-06-02' }] });
    const list = board.crm(claude, { q: 'kickoff' }) as { clients: { ref: string }[] };
    expect(list.clients.map(client => client.ref)).toEqual(['C1']);
    const one = board.read(claude, { ref: 'C1' }) as { conversations: { summary: string }[] };
    expect(one.conversations.some(row => row.summary.includes('Kickoff'))).toBe(true);
    const duplicate = fail(() => board.crm(claude, { ops: [{ op: 'client', name: 'Kept' }, { op: 'client', name: 'Northwind' }] }));
    expect(duplicate.code).toBe('CLIENT_EXISTS');
    expect((board.clients(claude, {}) as { clients: unknown[] }).clients).toHaveLength(1);
  });

  it('saves a session summary and still accepts the old op name', () => {
    const { board, claude } = world();
    board.task(claude, { ops: [{ op: 'session_summary', done: 'Posted the thread.', next: 'Wait for Codex.', every_min: 30 }] });
    const inbox = board.inbox(claude) as { session: { session_summary: { done: string; next: string }; handoff: { done: string; next: string } } };
    expect(inbox.session.session_summary).toMatchObject({ done: 'Posted the thread.', next: 'Wait for Codex.' });
    expect(inbox.session.handoff).toEqual(inbox.session.session_summary);
    const lines: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      board.task(claude, { ops: [{ op: 'handoff', done: 'Used the old name.', next: 'Switch the client.' }] });
    } finally {
      process.stderr.write = write;
    }
    expect(lines.join('')).toContain('task op "handoff" is deprecated');
    const again = board.inbox(claude) as { session: { session_summary: { done: string } } };
    expect(again.session.session_summary.done).toBe('Used the old name.');
  });

  it('issues a member key for --worker and upgrades a stored worker token', () => {
    const { board } = world();
    const lines: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      const created = board.createAgent({ name: 'Worker', worker: true });
      expect(created.scopes).toEqual(['board:read', 'board:write']);
      const member = board.authenticate(created.token)!;
      expect((board.note(member, { title: 'Notes', text: 'A member can write this.' }) as { done: string }).done).toBe('N1 written');
      board.run('UPDATE agents SET scopes = ? WHERE id = ?', JSON.stringify(['tasks:submit']), created.id);
      const upgraded = board.authenticate(created.token)!;
      expect(upgraded.scopes).toEqual(['board:read', 'board:write']);
      expect((board.note(upgraded, {}) as { notes: unknown[] }).notes).toHaveLength(1);
    } finally {
      process.stderr.write = write;
    }
    expect(lines.join('')).toContain('--worker is deprecated');
    expect(lines.join('')).toContain('now works as a member key');
  });

  it('refuses working memory that would be cut', () => {
    const { board, claude } = world();
    board.task(claude, { ops: [{ op: 'memory', promote: 'The board file lives under oss.' }] });
    const memory = board.read(claude, { ref: 'M1' }) as { text: string };
    expect(memory.text).toContain('oss');
    expect(() => board.task(claude, { ops: [{ op: 'memory', memory: 'x'.repeat(2001) }] })).toThrow(/2000/);
  });

  it('counts finished tasks on a goal', () => {
    const { board, claude } = world();
    expect(board.task(claude, { ops: [{ op: 'goal', title: 'Ship the package', text: 'Tests pass.' }] }).done[0]).toBe('G1 created');
    board.task(claude, { ops: [{ op: 'create', title: 'Tests', text: 'Cover the tools.', goal: 'G1' }, { op: 'move', task: 'T1', column: 'done', text: 'Covered.' }] });
    const goal = board.read(claude, { ref: 'G1' }) as { progress: string };
    expect(goal.progress).toBe('1/1');
  });

  it('pauses agents and caps posts for the day', () => {
    const { board, claude, ownerToken } = world();
    const owner = board.authenticate(ownerToken)!;
    board.setPaused(true);
    expect(fail(() => board.post(claude, { to: 'D1', text: 'Hello.' })).code).toBe('PAUSED');
    expect((board.post(owner, { to: 'D1', text: 'I am the owner.' }) as { posted: string }).posted).toBe('D1');
    board.setPaused(false);
    board.setReplyCap(1);
    board.post(claude, { to: 'D1', text: 'One.' });
    expect(fail(() => board.post(claude, { to: 'D1', text: 'Two.' })).code).toBe('DAILY_CAP');
  });

  it('rejects a bad token and a callback token', () => {
    const { board, claude } = world();
    expect(board.authenticate('not-a-token')).toBeUndefined();
    expect(fail(() => board.task(claude, { ops: [{ op: 'comment', task: 'T1', text: 'no' }], callback_token: 'x'.repeat(32) })).code).toBe('FORBIDDEN');
  });
});

void (0 as unknown as Actor);
