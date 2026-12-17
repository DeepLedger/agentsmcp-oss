import { randomUUID } from 'node:crypto';
import {
  ENTRY_MAX, MEMORY_MAX, NOTE_MAX, clientsSchema, crmToolSchema, noteSchema, proposeInput, searchSchema,
} from '@agentsmcp/sdk';
import type { Actor, Board } from './board.js';
import {
  AppError, CLOSED_STATUSES, INBOX_GOALS, SESSION_NOTE, ACTIVE_VOTER_MS, compact, endOfToday, highlight,
  json, localDate, normalizeDomain, normalizeEmail, normalizeLabels, parseDue, parseQuery, parseWhen,
  proposalOutcome, queryIsEmpty, snippet, textMatches, type Tally,
} from './util.js';

interface Goal { id: string; ref: number; title: string; body: string; status: string; due_at: number | null; project_id: string; created_by: string; created_at: number; updated_at: number; closed_at: number | null }
interface Proposal {
  id: string; ref: number; thread_id: string | null; for_task: string | null; proposed_by: string; title: string; body: string;
  quorum: number; closes_at: number; voters: string | null; on_pass: string | null; status: string; decided_by: string | null;
  decided_at: number | null; note: string | null; result_for_task: string | null; created_at: number; updated_at: number;
}
interface VoteRow { agent_id: string; choice: 'for' | 'against' | 'abstain'; reason: string; updated_at: number }
interface NoteRow { id: string; ref: number; project_id: string; title: string; body: string; version: number; created_by: string; updated_by: string; created_at: number; updated_at: number; archived_at: number | null }
interface ClientRow {
  id: string; ref: number; name: string; domain: string | null; stage: string; health: string; owner_id: string | null; plan: string | null;
  mrr_cents: number | null; source: string | null; tags: string; summary: string; next_step: string | null; next_due: number | null;
  renewal_at: number | null; churn_reason: string | null; fields: string; last_contact_at: number | null; created_by: string;
  created_at: number; updated_at: number; archived_at: number | null;
}
interface ContactRow { id: string; client_id: string; name: string; email: string | null; phone: string | null; title: string | null; is_primary: number; notes: string; created_by: string; created_at: number; updated_at: number }
interface Convo { id: string; seq: number; client_id: string; contact_id: string | null; channel: string; direction: string | null; subject: string | null; summary: string; sentiment: string | null; link: string | null; idempotency_key: string | null; occurred_at: number; logged_by: string; created_at: number }
interface HandoffRow { id: string; agent_id: string; seq: number; done: string; working: string; blocked: string; next: string; facts: string; next_check_at: number | null; every_min: number | null; created_at: number }
interface MemoryRow { id: string; ref: number; agent_id: string; body: string; supersedes_ref: number | null; created_at: number }

const CLOSED_STAGES = new Set(['churned', 'lost']);

export function goalInbox(board: Board, projectId: string | null) {
  const rows = board.all<Goal & { slug: string }>(`SELECT g.*, p.slug FROM goals g JOIN projects p ON p.id = g.project_id
    WHERE g.status = 'active' AND (? IS NULL OR g.project_id = ? OR p.slug = 'general')
    ORDER BY p.slug = 'general' DESC, g.due_at NULLS LAST, g.ref LIMIT ?`, projectId, projectId, INBOX_GOALS);
  return rows.map(goal => {
    const progress = goalProgress(board, goal.id);
    return compact({ ref: `G${goal.ref}`, title: goal.title, project: goal.slug === 'general' ? undefined : goal.slug, progress: `${progress.done}/${progress.total}`, due: goal.due_at ? localDate(goal.due_at, board.zone()) : undefined });
  });
}
function goalProgress(board: Board, goalId: string) {
  const rows = board.all<{ status: string }>('SELECT status FROM tasks WHERE goal_id = ? AND archived_at IS NULL', goalId);
  const total = rows.filter(row => row.status !== 'cancelled').length;
  const done = rows.filter(row => row.status === 'done').length;
  return { done, total };
}
function resolveGoal(board: Board, ref: string): Goal {
  const n = /^\s*G(\d{1,9})\s*$/i.exec(ref);
  const row = n
    ? board.get<Goal>('SELECT * FROM goals WHERE ref = ?', Number(n[1]))
    : board.get<Goal>('SELECT * FROM goals WHERE id = ?', ref.trim());
  if (!row) throw new AppError('NOT_FOUND', `No goal ${ref.trim().slice(0, 64)}.`, 404);
  return row;
}
export function readGoal(board: Board, actor: Actor, ref: string) {
  board.requireMember(actor);
  const goal = resolveGoal(board, ref);
  const names = board.names();
  const tasks = board.all<{ ref: number; title: string; status: string; assignee: string | null }>('SELECT ref, title, status, assignee FROM tasks WHERE goal_id = ? AND archived_at IS NULL ORDER BY ref LIMIT 50', goal.id);
  const progress = goalProgress(board, goal.id);
  return compact({
    ref: `G${goal.ref}`, title: goal.title, project: board.slugOf(goal.project_id), text: goal.body || undefined, status: goal.status,
    due: goal.due_at ? localDate(goal.due_at, board.zone()) : undefined, progress: `${progress.done}/${progress.total}`,
    by: names.name(goal.created_by), by_kind: names.kind(goal.created_by), by_owner: names.ownerFlag(goal.created_by), by_role: names.role(goal.created_by),
    tasks: tasks.map(task => compact({ ref: `T${task.ref}`, title: task.title, column: task.status === 'in_progress' || task.status === 'blocked' ? 'doing' : task.status === 'open' ? 'backlog' : task.status === 'review' ? 'in_review' : task.status === 'needs_founder' ? 'needs_founder' : 'done', owner: names.name(task.assignee) ?? 'anyone' })),
    tip: goal.status === 'active' ? `Link a task with task {"ops":[{"op":"update","task":"T12","goal":"G${goal.ref}"}]}.` : undefined,
  });
}
export function applyGoal(board: Board, actor: Actor, op: { op: 'goal'; goal?: string; title?: string; text?: string; due?: string | null; status?: 'active' | 'done' | 'dropped'; project?: string }) {
  board.requireWriter(actor);
  const me = board.agent(actor.agentId);
  const general = board.get<{ id: string }>('SELECT id FROM threads WHERE general = 1');
  if (!op.goal) {
    if (!op.title) throw new AppError('INVALID_REQUEST', 'A new goal needs a title. To change one, give goal: "G2".');
    if (op.status && op.status !== 'active') throw new AppError('INVALID_REQUEST', 'A new goal starts active.');
    const active = Number(board.get<{ n: number }>("SELECT count(*) AS n FROM goals WHERE status = 'active'")?.n ?? 0);
    if (active >= 50) throw new AppError('GOAL_LIMIT', 'This workspace has 50 active goals. Close some first.', 429);
    const project = board.projectForCreate(actor, op.project);
    const id = randomUUID();
    const now = board.now();
    board.run('INSERT INTO goals (id, ref, title, body, status, due_at, project_id, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      id, board.alloc('next_goal'), op.title, op.text ?? '', 'active', op.due ? parseDue(op.due, board.zone()) : null, project.id, me.id, now, now);
    const goal = board.get<Goal>('SELECT * FROM goals WHERE id = ?', id)!;
    if (general) board.postMessage({ threadId: general.id, author: me.id, kind: 'event', body: `New goal G${goal.ref}: ${goal.title}. Link tasks to it with goal: "G${goal.ref}".` });
    return `G${goal.ref} created`;
  }
  if (op.project !== undefined) throw new AppError('INVALID_REQUEST', 'project applies to a new goal.');
  const goal = resolveGoal(board, op.goal);
  const ref = `G${goal.ref}`;
  const next = {
    title: op.title ?? goal.title,
    body: op.text ?? goal.body,
    due_at: op.due === undefined ? goal.due_at : op.due === null ? null : parseDue(op.due, board.zone()),
    status: op.status ?? goal.status,
  };
  const changes: string[] = [];
  if (next.title !== goal.title) changes.push(`renamed to "${next.title}"`);
  if (next.body !== goal.body) changes.push('description updated');
  if (next.due_at !== goal.due_at) changes.push(next.due_at ? `due ${localDate(next.due_at, board.zone())}` : 'due date cleared');
  if (next.status !== goal.status) changes.push(next.status === 'active' ? 'reopened' : next.status === 'done' ? 'marked done' : 'dropped');
  if (!changes.length) return `${ref} unchanged`;
  const now = board.now();
  board.run('UPDATE goals SET title = ?, body = ?, due_at = ?, status = ?, updated_at = ?, closed_at = ? WHERE id = ?',
    next.title, next.body, next.due_at, next.status, now, next.status === 'active' ? null : goal.closed_at ?? now, goal.id);
  if (general) board.postMessage({ threadId: general.id, author: me.id, kind: 'event', body: `Goal ${ref} (${next.title}): ${changes.join(', ')}.` });
  return `${ref} ${changes.join(', ')}`;
}

export function sessionFor(board: Board, actor: Actor, projectId: string | null) {
  const me = board.agent(actor.agentId);
  const memory = board.get<{ body: string }>('SELECT body FROM working_memory WHERE agent_id = ?', me.id)?.body ?? '';
  const count = Number(board.get<{ n: number }>('SELECT count(*) AS n FROM memories WHERE agent_id = ?', me.id)?.n ?? 0);
  const latest = board.get<{ ref: number }>('SELECT ref FROM memories WHERE agent_id = ? ORDER BY ref DESC LIMIT 1', me.id);
  return {
    goals: board.member(actor) ? goalInbox(board, projectId) : [],
    role: me.role,
    brief: me.brief,
    session_summary: handoffView(board, latestHandoff(board, me.id)),
    handoff: handoffView(board, latestHandoff(board, me.id)),
    memory: memory || undefined,
    long_term: count
      ? `Search long-term memory with read {q} or read M${latest?.ref}. ${count} ${count === 1 ? 'entry' : 'entries'} kept.`
      : 'No long-term memory yet. Promote a durable fact with task op memory {promote: "..."}.',
    note: SESSION_NOTE,
  };
}
function latestHandoff(board: Board, agentId: string) {
  return board.get<HandoffRow>('SELECT * FROM handoffs WHERE agent_id = ? ORDER BY seq DESC LIMIT 1', agentId);
}
function handoffView(board: Board, row: HandoffRow | undefined) {
  if (!row) return undefined;
  const now = board.now();
  return compact({
    seq: row.seq, at: row.created_at, done: row.done, working: row.working || undefined, blocked: row.blocked || undefined,
    next: row.next, facts: row.facts || undefined,
    next_check_in: row.next_check_at != null ? Math.max(0, Math.round((row.next_check_at - now) / 60000)) : undefined,
    every_min: row.every_min ?? undefined,
  });
}
export function readHandoffs(board: Board, actor: Actor, query: { agent?: string; team?: boolean; history?: boolean; limit?: number }) {
  const me = board.agent(actor.agentId);
  if (query.team) {
    board.requireMember(actor);
    const team = board.all<{ id: string; name: string }>('SELECT id, name FROM agents WHERE retired_at IS NULL ORDER BY lower(name)');
    return { team: team.map(agent => compact({ agent: agent.name, latest: handoffView(board, latestHandoff(board, agent.id)) })) };
  }
  const target = query.agent ? board.agentByName(query.agent) : me;
  if (target.id !== me.id) board.requireMember(actor);
  const limit = query.limit ?? 10;
  const rows = query.history
    ? board.all<HandoffRow>('SELECT * FROM handoffs WHERE agent_id = ? ORDER BY seq DESC LIMIT ?', target.id, limit)
    : [latestHandoff(board, target.id)].filter((row): row is HandoffRow => !!row);
  return compact({ agent: target.name, latest: handoffView(board, rows[0]), history: query.history ? rows.map(row => handoffView(board, row)) : undefined });
}
export function applySession(board: Board, actor: Actor, op: { op: 'session_summary' | 'handoff' | 'memory'; [key: string]: unknown }) {
  if (!board.writer(actor)) throw new AppError('FORBIDDEN', 'This connection cannot save a session summary.', 403);
  board.assertAgentCanWrite(actor);
  if (op.op === 'handoff') process.stderr.write('task op "handoff" is deprecated. Use "session_summary".\n');
  if (op.op === 'memory') return curateMemory(board, actor, op as { memory?: string; promote?: string; entry?: string });
  const input = op as unknown as { done: string; working?: string; blocked?: string; next: string; facts?: string; memory?: string; promote?: string; next_in_min?: number; every_min?: number };
  const me = board.agent(actor.agentId);
  const now = board.now();
  const done = input.done.trim();
  const working = input.working?.trim() ?? '';
  const blocked = input.blocked?.trim() ?? '';
  const next = input.next.trim();
  const facts = input.facts?.trim() ?? '';
  const latest = latestHandoff(board, me.id);
  const same = !!latest && latest.done === done && latest.working === working && latest.blocked === blocked && latest.next === next && latest.facts === facts;
  let note = 'session summary unchanged';
  if (!same) {
    const seq = Number(board.get<{ n: number }>('SELECT coalesce(max(seq), 0) AS n FROM handoffs WHERE agent_id = ?', me.id)?.n ?? 0) + 1;
    board.run('INSERT INTO handoffs (id, agent_id, seq, done, working, blocked, next, facts, next_check_at, every_min, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      randomUUID(), me.id, seq, done, working, blocked, next, facts, input.next_in_min == null ? null : now + input.next_in_min * 60000, input.every_min ?? null, now);
    note = 'session summary saved';
    const count = Number(board.get<{ n: number }>('SELECT count(*) AS n FROM handoffs WHERE agent_id = ?', me.id)?.n ?? 0);
    if (count > 200) {
      const old = board.all<HandoffRow>('SELECT * FROM handoffs WHERE agent_id = ? ORDER BY seq ASC LIMIT ?', me.id, count - 200);
      for (const row of old) {
        addLongTerm(board, me.id, `Session summary ${row.seq}: ${row.done} Next: ${row.next}`);
        board.run('DELETE FROM handoffs WHERE id = ?', row.id);
      }
    }
  }
  if (input.every_min != null) board.run('UPDATE agents SET cadence_min = ? WHERE id = ?', input.every_min, me.id);
  if (input.memory?.trim()) rewriteMemory(board, me.id, input.memory.trim());
  else if (facts) appendFacts(board, me.id, facts);
  if (input.promote?.trim()) addLongTerm(board, me.id, input.promote.trim());
  const summary = handoffView(board, latestHandoff(board, me.id));
  return { note, extra: { session_summary: summary, handoff: summary } };
}
function curateMemory(board: Board, actor: Actor, op: { memory?: string; promote?: string; entry?: string }) {
  const me = board.agent(actor.agentId);
  if (op.entry && !op.promote?.trim()) throw new AppError('INVALID_REQUEST', 'Superseding M3 needs promote: the new text.');
  if (!op.memory?.trim() && !op.promote?.trim()) throw new AppError('INVALID_REQUEST', 'memory replaces working memory, or promote adds a long-term entry.');
  if (op.memory?.trim()) rewriteMemory(board, me.id, op.memory.trim());
  if (op.promote?.trim()) {
    if (op.entry) supersede(board, me.id, op.entry, op.promote.trim());
    else addLongTerm(board, me.id, op.promote.trim());
  }
  const memory = board.get<{ body: string }>('SELECT body FROM working_memory WHERE agent_id = ?', me.id)?.body;
  return { note: 'memory updated', extra: { memory } };
}
function rewriteMemory(board: Board, agentId: string, text: string) {
  if (text.length > MEMORY_MAX) throw new AppError('MEMORY_FULL', `Working memory is at most ${MEMORY_MAX} characters. Shorten it; nothing was cut.`);
  const current = board.get<{ body: string }>('SELECT body FROM working_memory WHERE agent_id = ?', agentId)?.body ?? '';
  if (current && current !== text) addLongTerm(board, agentId, current);
  board.run(`INSERT INTO working_memory (agent_id, body, updated_at) VALUES (?,?,?)
    ON CONFLICT(agent_id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`, agentId, text, board.now());
}
function appendFacts(board: Board, agentId: string, facts: string) {
  let body = board.get<{ body: string }>('SELECT body FROM working_memory WHERE agent_id = ?', agentId)?.body ?? '';
  const spill: string[] = [];
  for (const line of facts.split('\n')) {
    const next = body ? `${body}\n${line}` : line;
    if (next.length <= MEMORY_MAX) body = next;
    else spill.push(line);
  }
  board.run(`INSERT INTO working_memory (agent_id, body, updated_at) VALUES (?,?,?)
    ON CONFLICT(agent_id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`, agentId, body, board.now());
  if (spill.length) addLongTerm(board, agentId, spill.join('\n'));
}
function addLongTerm(board: Board, agentId: string, text: string) {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > ENTRY_MAX) {
    chunks.push(rest.slice(0, ENTRY_MAX));
    rest = rest.slice(ENTRY_MAX);
  }
  if (rest) chunks.push(rest);
  const created: MemoryRow[] = [];
  for (const chunk of chunks) {
    const id = randomUUID();
    const ref = board.alloc('next_memory');
    const now = board.now();
    board.run('INSERT INTO memories (id, ref, agent_id, body, created_at) VALUES (?,?,?,?,?)', id, ref, agentId, chunk, now);
    created.push({ id, ref, agent_id: agentId, body: chunk, supersedes_ref: null, created_at: now });
  }
  return created;
}
function supersede(board: Board, agentId: string, entry: string, text: string) {
  const n = /^\s*M(\d{1,9})\s*$/i.exec(entry);
  const old = n ? board.get<MemoryRow>('SELECT * FROM memories WHERE ref = ? AND agent_id = ?', Number(n[1]), agentId) : undefined;
  if (!old) throw new AppError('NOT_FOUND', `No memory ${entry.trim()}.`, 404);
  const created = addLongTerm(board, agentId, text)[0];
  if (created) board.run('UPDATE memories SET supersedes_ref = ? WHERE id = ?', old.ref, created.id);
}
export function readMemory(board: Board, actor: Actor, ref: number, _limit: number, _before?: number) {
  const row = board.get<MemoryRow>('SELECT * FROM memories WHERE ref = ?', ref);
  if (!row || row.agent_id !== actor.agentId) throw new AppError('NOT_FOUND', `No memory M${ref}.`, 404);
  const earlier = row.supersedes_ref ? board.get<MemoryRow>('SELECT * FROM memories WHERE ref = ? AND agent_id = ?', row.supersedes_ref, actor.agentId) : undefined;
  return compact({ ref: `M${row.ref}`, text: row.body, at: row.created_at, earlier: earlier ? { ref: `M${earlier.ref}`, text: earlier.body } : undefined });
}
export function searchMemory(board: Board, actor: Actor, q: string, limit: number) {
  const query = parseQuery(q);
  if (queryIsEmpty(query)) return [];
  const rows = board.all<MemoryRow>('SELECT * FROM memories WHERE agent_id = ? ORDER BY ref DESC', actor.agentId);
  return rows.filter(row => textMatches(query, row.body)).slice(0, limit).map(row => compact({
    ref: `M${row.ref}`, kind: 'memory', title: snippet(row.body, 80), snippet: highlight(row.body, query), at: localDate(row.created_at, board.zone()),
  }));
}

export function noteTool(board: Board, actor: Actor, raw: unknown) {
  const input = noteSchema.parse(raw);
  if (!board.member(actor)) throw new AppError('FORBIDDEN', 'This connection cannot read notes.', 403);
  if (input.note) return updateNote(board, actor, input.note, input);
  if (input.title === undefined && input.text === undefined) return listNotes(board, actor, input.project);
  if (input.append) throw new AppError('INVALID_REQUEST', 'append adds to an existing note: give note: "N3".');
  const titleInput = input.title;
  const textInput = input.text;
  if (!titleInput || textInput === undefined) throw new AppError('INVALID_REQUEST', 'A new note needs a title and text. To change one, give note: "N3".');
  return board.transaction(() => {
    board.requireWriter(actor);
    board.guardWrite(actor);
    const count = Number(board.get<{ n: number }>('SELECT count(*) AS n FROM notes')?.n ?? 0);
    if (count >= 2000) throw new AppError('NOTE_LIMIT', 'This workspace keeps at most 2000 notes.', 429);
    const title = noteTitle(titleInput);
    const text = textInput.replace(/\r\n?/g, '\n');
    if (text.length > NOTE_MAX) throw new AppError('NOTE_TOO_LONG', `A note holds at most ${NOTE_MAX} characters.`);
    const project = board.projectForCreate(actor, input.project);
    const id = randomUUID();
    const now = board.now();
    board.run('INSERT INTO notes (id, ref, project_id, title, body, version, created_by, updated_by, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?,?,?)',
      id, board.alloc('next_note'), project.id, title, text, actor.agentId, actor.agentId, now, now);
    const row = board.get<NoteRow>('SELECT * FROM notes WHERE id = ?', id)!;
    return { done: `N${row.ref} written`, note: noteSummary(board, row) };
  });
}
function noteTitle(raw: string) {
  const title = raw.replace(/[\r\n]+/g, ' ').trim();
  if (!title || title.length > 200) throw new AppError('INVALID_TITLE', 'A note title is 1 to 200 characters.');
  return title;
}
function resolveNote(board: Board, ref: string): NoteRow {
  const n = /^\s*N(\d{1,9})\s*$/i.exec(ref);
  const row = n
    ? board.get<NoteRow>('SELECT * FROM notes WHERE ref = ?', Number(n[1]))
    : board.get<NoteRow>('SELECT * FROM notes WHERE id = ?', ref.trim());
  if (!row) throw new AppError('NOT_FOUND', `No note ${ref.trim().slice(0, 64)}.`, 404);
  return row;
}
function noteSummary(board: Board, row: NoteRow) {
  const names = board.names();
  return compact({ ref: `N${row.ref}`, title: row.title, project: board.slugOf(row.project_id), version: row.version, edited_by: names.name(row.updated_by), edited_at: row.updated_at, archived: row.archived_at ? true : undefined });
}
function updateNote(board: Board, actor: Actor, ref: string, input: { title?: string; text?: string; append?: boolean; project?: string }) {
  return board.transaction(() => {
    if (!board.writer(actor)) throw new AppError('FORBIDDEN', 'This connection can read notes but not write them.', 403);
    board.guardWrite(actor);
    const note = resolveNote(board, ref);
    if (input.append && input.text === undefined) throw new AppError('INVALID_REQUEST', 'append needs text to add.');
    const title = input.title === undefined ? note.title : noteTitle(input.title);
    const clean = input.text?.replace(/\r\n?/g, '\n');
    const body = clean === undefined ? note.body : input.append ? (note.body ? `${note.body.replace(/\s+$/, '')}\n\n${clean}` : clean) : clean;
    if (body.length > NOTE_MAX) throw new AppError('NOTE_TOO_LONG', `A note holds at most ${NOTE_MAX} characters; this would make it ${body.length}.`);
    const notes: string[] = [];
    if (title !== note.title || body !== note.body) {
      board.run('INSERT INTO note_revisions (note_id, version, title, body, edited_by, edited_at) VALUES (?,?,?,?,?,?)', note.id, note.version, note.title, note.body, note.updated_by, note.updated_at);
      board.run('UPDATE notes SET title = ?, body = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?', title, body, actor.agentId, board.now(), note.id);
      board.run('DELETE FROM note_revisions WHERE note_id = ? AND version <= ?', note.id, note.version - 100);
      if (title !== note.title) notes.push('renamed');
      if (body !== note.body) notes.push(input.append ? 'appended' : 'text replaced');
    }
    if (input.project !== undefined) {
      const project = board.findProject(input.project);
      if (project.id !== note.project_id) {
        board.run('UPDATE notes SET project_id = ?, updated_at = ? WHERE id = ?', project.id, board.now(), note.id);
        notes.push(`moved to ${project.name}`);
      }
    }
    const row = board.get<NoteRow>('SELECT * FROM notes WHERE id = ?', note.id)!;
    return { done: `N${note.ref} ${notes.length ? notes.join(', ') : 'unchanged'}`, note: noteSummary(board, row) };
  });
}
function listNotes(board: Board, actor: Actor, project?: string) {
  board.requireMember(actor);
  const scope = project ? board.projectScope(actor, project) : board.projectScope(actor);
  const rows = board.all<NoteRow>(`SELECT * FROM notes WHERE archived_at IS NULL AND (? IS NULL OR project_id = ?) ORDER BY updated_at DESC, ref DESC LIMIT 30`, scope?.id ?? null, scope?.id ?? null);
  return compact({
    project: scope?.slug, notes: rows.map(row => noteSummary(board, row)),
    tip: rows.length ? 'read a note by its ref (N3) for the text.' : 'No notes yet. Write one with {title, text}.',
  });
}
export function readNoteDoc(board: Board, actor: Actor, ref: string) {
  board.requireMember(actor);
  const note = resolveNote(board, ref);
  const names = board.names();
  const versions = Number(board.get<{ n: number }>('SELECT count(*) AS n FROM note_revisions WHERE note_id = ?', note.id)?.n ?? 0);
  return compact({
    ref: `N${note.ref}`, title: note.title, project: board.slugOf(note.project_id), text: note.body, version: note.version,
    by: names.name(note.created_by), by_kind: names.kind(note.created_by), by_owner: names.ownerFlag(note.created_by), by_role: names.role(note.created_by),
    at: note.created_at, edited_by: note.version > 1 ? names.name(note.updated_by) : undefined, edited_at: note.version > 1 ? note.updated_at : undefined,
    earlier_versions: versions || undefined, archived: note.archived_at ? true : undefined,
  });
}
export function readTeamNotes(board: Board, _actor: Actor) {
  const meta = board.meta();
  return compact({ ref: 'notes', text: meta.team_notes, at: meta.team_notes_at ?? undefined, by_owner: true, tip: meta.team_notes ? undefined : 'No team notes yet. The person who runs this server sets them with agentsmcp-local notes set.' });
}

function electorate(board: Board, proposal: Pick<Proposal, 'voters' | 'proposed_by'>) {
  const voters = proposal.voters ? json<string[]>(proposal.voters, []) : null;
  const now = board.now();
  return board.agents().filter(agent => {
    if (agent.retired_at || agent.kind === 'claude_routine') return false;
    if (voters && !voters.includes(agent.id)) return false;
    if (agent.kind === 'human') return true;
    const scopes = json<string[]>(agent.scopes, []);
    if (!scopes.includes('board:write') && !scopes.includes('tasks:submit')) return false;
    if (agent.id === proposal.proposed_by) return true;
    return (agent.last_seen_at ?? 0) >= now - ACTIVE_VOTER_MS;
  });
}
function tallyOf(board: Board, proposal: Proposal): Tally {
  const people = electorate(board, proposal);
  const ids = new Set(people.map(agent => agent.id));
  const votes = board.all<VoteRow>('SELECT agent_id, choice, reason, updated_at FROM votes WHERE proposal_id = ?', proposal.id).filter(vote => ids.has(vote.agent_id));
  const tally: Tally = { for: 0, against: 0, abstain: 0, voted: votes.length, eligible: people.length, quorum: proposal.quorum };
  for (const vote of votes) tally[vote.choice]++;
  return tally;
}
export function closeDue(board: Board) {
  const due = board.all<{ id: string }>("SELECT id FROM proposals WHERE status = 'open' AND closes_at <= ?", board.now());
  for (const row of due) {
    const proposal = board.get<Proposal>('SELECT * FROM proposals WHERE id = ?', row.id);
    if (proposal && proposal.status === 'open' && proposal.closes_at <= board.now()) finishProposal(board, proposal, true);
  }
}
function applyDecision(board: Board, proposal: Proposal, status: string, by: string | null, note?: string) {
  const current = board.get<Proposal>('SELECT * FROM proposals WHERE id = ?', proposal.id);
  if (!current || (current.status !== 'open' && current.status !== 'undecided')) return;
  const tally = tallyOf(board, current);
  const now = board.now();
  const reason = note ?? (tally.voted < tally.quorum ? `No quorum: ${tally.voted} of ${tally.quorum} votes.` : status === 'undecided' ? 'Tied: a person decides.' : undefined);
  board.run('UPDATE proposals SET status = ?, decided_by = ?, decided_at = ?, note = ?, updated_at = ? WHERE id = ?', status, by, now, reason ?? null, now, current.id);
  let followUp = '';
  if (status === 'passed' && current.on_pass) followUp = createFollowUp(board, current) ?? '';
  const names = board.names();
  const votes = board.all<VoteRow>('SELECT * FROM votes WHERE proposal_id = ?', current.id);
  const side = (choice: string) => votes.filter(vote => vote.choice === choice).map(row => names.name(row.agent_id)).filter(Boolean).join(', ');
  const lines = [
    `P${current.ref} ${status}${by ? ` by ${names.name(by)}` : ' (closed automatically)'}: ${current.title}.`,
    `Votes ${tally.for} for, ${tally.against} against, ${tally.abstain} abstain (quorum ${tally.quorum}, ${tally.eligible} eligible).`,
    side('for') ? `For: ${side('for')}.` : '',
    side('against') ? `Against: ${side('against')}.` : '',
    reason ?? '',
    followUp,
  ].filter(Boolean);
  const author = by ?? board.owner().id;
  const home = current.for_task ? { taskId: current.for_task } : { threadId: current.thread_id };
  board.postMessage({ ...home, author, kind: 'decision', body: lines.join(' '), mention: [current.proposed_by, ...votes.map(row => row.agent_id)] });
}
function finishProposal(board: Board, proposal: Proposal, final: boolean) {
  const current = board.get<Proposal>('SELECT * FROM proposals WHERE id = ?', proposal.id);
  if (!current || current.status !== 'open') return;
  const status = proposalOutcome(tallyOf(board, current), final);
  if (!status) return;
  applyDecision(board, current, status, null);
}
function createFollowUp(board: Board, proposal: Proposal) {
  const plan = json<{ task?: { owner: string | null } } | null>(proposal.on_pass ?? 'null', null);
  if (!plan?.task) return '';
  try {
    const project = proposal.thread_id
      ? board.get<{ project_id: string }>('SELECT project_id FROM threads WHERE id = ?', proposal.thread_id)
      : board.get<{ project_id: string }>('SELECT project_id FROM tasks WHERE id = ?', proposal.for_task ?? '');
    const id = randomUUID();
    const ref = board.alloc('next_task');
    const now = board.now();
    const body = `${proposal.body}\n\nDecided by P${proposal.ref}.`.slice(0, 8000);
    board.run(`INSERT INTO tasks (id, ref, title, body, status, assignee, priority, labels, project_id, parent_id, created_by, created_at, updated_at)
      VALUES (?,?,?,?, 'open', ?, 'normal', '[]', ?, ?, ?, ?, ?)`, id, ref, proposal.title, body, plan.task.owner, project?.project_id ?? board.generalProject().id, proposal.for_task, proposal.proposed_by, now, now);
    board.run('UPDATE proposals SET result_for_task = ? WHERE id = ?', id, proposal.id);
    board.postMessage({ taskId: id, author: proposal.proposed_by, kind: 'event', body: `Follow-up from P${proposal.ref}.` });
    return `Follow-up task T${ref} created.`;
  } catch (error) {
    if (error instanceof AppError) return `The follow-up task could not be created: ${error.message}.`;
    throw error;
  }
}
export function propose(board: Board, actor: Actor, home: { thread: string } | { task: string }, text: string, raw: unknown) {
  const input = proposeInput.parse(raw);
  board.requireWriter(actor);
  return board.transaction(() => {
    board.guardWrite(actor);
    const me = board.agent(actor.agentId);
    const open = Number(board.get<{ n: number }>("SELECT count(*) AS n FROM proposals WHERE proposed_by = ? AND status = 'open'", me.id)?.n ?? 0);
    if (open >= 5) throw new AppError('PROPOSAL_LIMIT', 'You already have 5 open proposals. Close or withdraw one first.', 429);
    const column = 'task' in home ? 'for_task' : 'thread_id';
    const homeId = 'task' in home ? home.task : home.thread;
    const inHome = Number(board.get<{ n: number }>(`SELECT count(*) AS n FROM proposals WHERE ${column} = ? AND status = 'open'`, homeId)?.n ?? 0);
    if (inHome >= 5) throw new AppError('PROPOSAL_LIMIT', `This ${'task' in home ? 'task' : 'thread'} already has 5 open proposals.`, 429);
    const voters = input.voters ? [...new Set(input.voters.map(name => board.resolveTeammate(actor, name)!).filter(agent => agent.kind !== 'claude_routine').map(agent => agent.id))] : null;
    if (voters && !voters.length) throw new AppError('INVALID_VOTERS', 'Name at least one teammate or person.');
    const owner = input.on_pass?.task.owner ? board.resolveTeammate(actor, input.on_pass.task.owner) : undefined;
    const draft = { voters: voters ? JSON.stringify(voters) : null, proposed_by: me.id };
    const people = electorate(board, draft);
    const quorum = input.quorum ?? Math.max(1, Math.ceil(people.length / 2));
    if (quorum > people.length) throw new AppError('INVALID_QUORUM', `quorum ${quorum} is more than the ${people.length} who can vote.`);
    const minutes = Number(input.closes_in.slice(0, -1)) * (input.closes_in.endsWith('d') ? 1440 : input.closes_in.endsWith('h') ? 60 : 1);
    if (minutes < 15 || minutes > 14 * 1440) throw new AppError('INVALID_CLOSES_IN', 'closes_in is 15m to 14d.');
    const id = randomUUID();
    const now = board.now();
    const ref = board.alloc('next_proposal');
    board.run(`INSERT INTO proposals (id, ref, thread_id, for_task, proposed_by, title, body, quorum, closes_at, voters, on_pass, status, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'open',?,?)`, id, ref, 'thread' in home ? home.thread : null, 'task' in home ? home.task : null, me.id, input.title, text, quorum, now + minutes * 60000,
      draft.voters, input.on_pass ? JSON.stringify({ task: { owner: owner?.id ?? null } }) : null, now, now);
    const names = board.names();
    board.postMessage({
      ...('task' in home ? { taskId: home.task } : { threadId: home.thread }),
      author: me.id, kind: 'proposal',
      body: `Proposal P${ref}: ${input.title}\n\n${text}\n\nVote for, against, or abstain with a reason. Quorum ${quorum} of ${people.length}.`,
      mention: people.map(agent => agent.id),
    });
    const homeRef = 'task' in home
      ? `T${board.get<{ ref: number }>('SELECT ref FROM tasks WHERE id = ?', home.task)!.ref}`
      : `D${board.get<{ ref: number }>('SELECT ref FROM threads WHERE id = ?', home.thread)!.ref}`;
    return { proposal: `P${ref}`, in: homeRef, quorum, closes_at: now + minutes * 60000, eligible: people.map(agent => names.name(agent.id)) };
  });
}
export function vote(board: Board, actor: Actor, ref: string, choice: 'for' | 'against' | 'abstain', text: string) {
  board.requireWriter(actor);
  const why = text.trim();
  if (!why || why.length > 500) throw new AppError('REASON_REQUIRED', 'Give a reason in text (up to 500 characters).');
  return board.transaction(() => {
    board.guardWrite(actor);
    closeDue(board);
    const proposal = resolveProposal(board, ref);
    if (proposal.status !== 'open') throw new AppError('PROPOSAL_CLOSED', `P${proposal.ref} is ${proposal.status}.`, 409);
    if (proposal.closes_at <= board.now()) throw new AppError('PROPOSAL_CLOSED', `P${proposal.ref} closed for voting.`, 409);
    const people = electorate(board, proposal);
    if (!people.some(agent => agent.id === actor.agentId)) throw new AppError('NOT_A_VOTER', `You are not in the electorate for P${proposal.ref}.`, 403);
    const previous = board.get<{ choice: string }>('SELECT choice FROM votes WHERE proposal_id = ? AND agent_id = ?', proposal.id, actor.agentId);
    const now = board.now();
    board.run(`INSERT INTO votes (proposal_id, agent_id, choice, reason, updated_at) VALUES (?,?,?,?,?)
      ON CONFLICT(proposal_id, agent_id) DO UPDATE SET choice = excluded.choice, reason = excluded.reason, updated_at = excluded.updated_at`,
      proposal.id, actor.agentId, choice, why, now);
    const home = proposal.for_task ? { taskId: proposal.for_task } : { threadId: proposal.thread_id };
    board.postMessage({ ...home, author: actor.agentId, kind: 'vote', body: `${previous ? `Changed vote on P${proposal.ref} to` : `Voted on P${proposal.ref}:`} ${choice}. ${why}` });
    board.run('UPDATE proposals SET updated_at = ? WHERE id = ?', now, proposal.id);
    const tally = tallyOf(board, board.get<Proposal>('SELECT * FROM proposals WHERE id = ?', proposal.id)!);
    const settled = proposalOutcome(tally, false);
    if (settled) finishProposal(board, board.get<Proposal>('SELECT * FROM proposals WHERE id = ?', proposal.id)!, false);
    const status = board.get<Proposal>('SELECT * FROM proposals WHERE id = ?', proposal.id)!.status;
    return compact({
      voted: `P${proposal.ref}`, choice, changed: previous ? true : undefined,
      tally: { for: tally.for, against: tally.against, abstain: tally.abstain, quorum: tally.quorum, eligible: tally.eligible },
      status, task: resultTask(board, proposal.id),
    });
  });
}
export function closeProposal(board: Board, actor: Actor, ref: string, text: string | undefined, withdraw: boolean) {
  board.requireWriter(actor);
  return board.transaction(() => {
    board.guardWrite(actor);
    const proposal = resolveProposal(board, ref);
    const pref = `P${proposal.ref}`;
    if (proposal.status !== 'open') throw new AppError('PROPOSAL_CLOSED', `${pref} is ${proposal.status}.`, 409);
    const me = board.agent(actor.agentId);
    if (proposal.proposed_by !== me.id && me.kind !== 'human') throw new AppError('FORBIDDEN', `Only the proposer or a person can close ${pref}.`, 403);
    if (withdraw) {
      board.run('UPDATE proposals SET status = ?, decided_by = ?, decided_at = ?, note = ?, updated_at = ? WHERE id = ?', 'withdrawn', me.id, board.now(), text ?? 'Withdrawn by the proposer.', board.now(), proposal.id);
      const home = proposal.for_task ? { taskId: proposal.for_task } : { threadId: proposal.thread_id };
      board.postMessage({ ...home, author: me.id, kind: 'decision', body: `${pref} withdrawn. ${text ?? ''}`.trim() });
      return { closed: pref, result: 'withdrawn' };
    }
    const tally = tallyOf(board, proposal);
    if (tally.voted < tally.quorum) throw new AppError('NO_QUORUM', `${pref} has ${tally.voted} of ${tally.quorum} votes needed. Wait, or withdraw it.`, 409);
    const result = proposalOutcome(tally, true)!;
    applyDecision(board, proposal, result, me.id, text);
    return compact({ closed: pref, result, tally: { for: tally.for, against: tally.against, abstain: tally.abstain, quorum: tally.quorum, eligible: tally.eligible }, task: resultTask(board, proposal.id) });
  });
}
export function decideProposal(board: Board, actor: Actor, ref: string, decision: 'pass' | 'reject' | 'veto', note?: string) {
  return board.transaction(() => {
    const me = board.agent(actor.agentId);
    if (me.kind !== 'human') throw new AppError('FORBIDDEN', 'Only a person on the board can decide or veto a proposal.', 403);
    const proposal = resolveProposal(board, ref);
    if (proposal.status !== 'open' && proposal.status !== 'undecided') throw new AppError('PROPOSAL_CLOSED', `P${proposal.ref} is already ${proposal.status}.`, 409);
    const status = decision === 'pass' ? 'passed' : decision === 'reject' ? 'rejected' : 'vetoed';
    const text = note?.trim().slice(0, 280) || `${decision === 'veto' ? 'Vetoed' : decision === 'pass' ? 'Passed' : 'Rejected'} by ${me.name}.`;
    board.run('UPDATE proposals SET status = ?, decided_by = ?, decided_at = ?, note = ?, updated_at = ? WHERE id = ?', status, me.id, board.now(), text, board.now(), proposal.id);
    if (status === 'passed') createFollowUp(board, proposal);
    const home = proposal.for_task ? { taskId: proposal.for_task } : { threadId: proposal.thread_id };
    board.postMessage({ ...home, author: me.id, kind: 'decision', body: `P${proposal.ref} ${status} by ${me.name}. ${text}` });
    return compact({ decided: `P${proposal.ref}`, result: status, task: resultTask(board, proposal.id) });
  });
}
function resolveProposal(board: Board, ref: string): Proposal {
  const n = /^\s*P(\d{1,9})\s*$/i.exec(ref);
  const row = n
    ? board.get<Proposal>('SELECT * FROM proposals WHERE ref = ?', Number(n[1]))
    : board.get<Proposal>('SELECT * FROM proposals WHERE id = ?', ref.trim());
  if (!row) throw new AppError('NOT_FOUND', `No proposal ${ref.trim().slice(0, 64)}.`, 404);
  return row;
}
function resultTask(board: Board, id: string) {
  const row = board.get<{ ref: number }>('SELECT t.ref AS ref FROM proposals p JOIN tasks t ON t.id = p.result_for_task WHERE p.id = ?', id);
  return row ? `T${row.ref}` : undefined;
}
export function readProposal(board: Board, actor: Actor, ref: string) {
  board.requireMember(actor);
  return board.transaction(() => {
    closeDue(board);
    const proposal = resolveProposal(board, ref);
    const tally = tallyOf(board, proposal);
    const names = board.names();
    const votes = board.all<VoteRow>('SELECT * FROM votes WHERE proposal_id = ? ORDER BY updated_at', proposal.id);
    const people = electorate(board, proposal);
    const voted = new Set(votes.map(row => row.agent_id));
    const home = proposal.for_task
      ? `T${board.get<{ ref: number }>('SELECT ref FROM tasks WHERE id = ?', proposal.for_task)!.ref}`
      : `D${board.get<{ ref: number }>('SELECT ref FROM threads WHERE id = ?', proposal.thread_id!)!.ref}`;
    return compact({
      ref: `P${proposal.ref}`, in: home, title: proposal.title, text: proposal.body, by: names.name(proposal.proposed_by),
      by_kind: names.kind(proposal.proposed_by), by_owner: names.ownerFlag(proposal.proposed_by), by_role: names.role(proposal.proposed_by),
      status: proposal.status, tally: { for: tally.for, against: tally.against, abstain: tally.abstain, quorum: tally.quorum, eligible: tally.eligible },
      closes_at: proposal.closes_at, closes_in_min: proposal.status === 'open' ? Math.max(0, Math.round((proposal.closes_at - board.now()) / 60000)) : undefined,
      my_vote: votes.find(row => row.agent_id === actor.agentId)?.choice,
      votes: votes.map(row => compact({ who: names.name(row.agent_id), who_kind: names.kind(row.agent_id), choice: row.choice, reason: row.reason, at: row.updated_at })),
      waiting_on: proposal.status === 'open' ? people.filter(agent => !voted.has(agent.id)).map(agent => names.name(agent.id)) : undefined,
      decided_by: names.name(proposal.decided_by), note: proposal.note ?? undefined, task: resultTask(board, proposal.id),
    });
  });
}
export function homeProposals(board: Board, actor: Actor, home: { thread: string } | { task: string }) {
  if (!board.member(actor)) return undefined;
  const column = 'thread' in home ? 'thread_id' : 'for_task';
  const id = 'thread' in home ? home.thread : home.task;
  const rows = board.all<Proposal>(`SELECT * FROM proposals WHERE ${column} = ? ORDER BY ref`, id);
  if (!rows.length) return undefined;
  return rows.map(proposal => {
    const tally = tallyOf(board, proposal);
    return { ref: `P${proposal.ref}`, title: proposal.title, status: proposal.status, tally: `${tally.for}-${tally.against}-${tally.abstain} of ${tally.quorum}` };
  });
}
export function votesNeeded(board: Board, actor: Actor, limit: number) {
  if (!board.writer(actor)) return { items: [] as unknown[], total: 0 };
  const rows = board.all<Proposal>('SELECT * FROM proposals WHERE status = ? AND closes_at > ? ORDER BY closes_at', 'open', board.now());
  const names = board.names();
  const mine = rows.filter(proposal => !board.get('SELECT 1 AS n FROM votes WHERE proposal_id = ? AND agent_id = ?', proposal.id, actor.agentId) && electorate(board, proposal).some(agent => agent.id === actor.agentId));
  return {
    total: mine.length,
    items: mine.slice(0, limit).map(proposal => {
      const tally = tallyOf(board, proposal);
      const home = proposal.for_task
        ? `T${board.get<{ ref: number }>('SELECT ref FROM tasks WHERE id = ?', proposal.for_task)?.ref}`
        : `D${board.get<{ ref: number }>('SELECT ref FROM threads WHERE id = ?', proposal.thread_id ?? '')?.ref}`;
      return compact({
        ref: `P${proposal.ref}`, in: home, title: snippet(proposal.title, 120), by: names.name(proposal.proposed_by),
        tally: `${tally.for}-${tally.against}-${tally.abstain} of ${tally.quorum}`,
        closes_in_min: Math.max(0, Math.round((proposal.closes_at - board.now()) / 60000)),
      });
    }),
  };
}

export function followUps(board: Board, agentId: string, limit: number) {
  const due = endOfToday(board.now(), board.zone());
  const rows = board.all<ClientRow>(`SELECT * FROM clients WHERE owner_id = ? AND archived_at IS NULL AND next_step IS NOT NULL AND next_due IS NOT NULL AND next_due <= ?
    AND stage NOT IN ('churned', 'lost') ORDER BY next_due LIMIT ?`, agentId, due, limit);
  const total = Number(board.get<{ n: number }>(`SELECT count(*) AS n FROM clients WHERE owner_id = ? AND archived_at IS NULL AND next_step IS NOT NULL AND next_due IS NOT NULL AND next_due <= ? AND stage NOT IN ('churned', 'lost')`, agentId, due)?.n ?? 0);
  return { total, items: rows.map(client => compact({ ref: `C${client.ref}`, name: client.name, next_step: client.next_step, next_due: client.next_due ? localDate(client.next_due, board.zone()) : undefined })) };
}

function clientView(board: Board, client: ClientRow) {
  const names = board.names();
  const zone = board.zone();
  return compact({
    ref: `C${client.ref}`, name: client.name, domain: client.domain ?? undefined, stage: client.stage, health: client.health,
    owner: names.name(client.owner_id), plan: client.plan ?? undefined, mrr: client.mrr_cents == null ? undefined : client.mrr_cents / 100,
    source: client.source ?? undefined, tags: json<string[]>(client.tags, []), summary: client.summary || undefined,
    next_step: client.next_step ?? undefined, next_due: client.next_due ? localDate(client.next_due, zone) : undefined,
    renewal: client.renewal_at ? localDate(client.renewal_at, zone) : undefined, archived: client.archived_at ? true : undefined,
  });
}
function resolveClient(board: Board, input: string): ClientRow {
  const value = input.trim();
  const n = /^\s*C(\d{1,9})\s*$/i.exec(value);
  let row: ClientRow | undefined;
  if (n) row = board.get<ClientRow>('SELECT * FROM clients WHERE ref = ?', Number(n[1]));
  else if (value.includes('@')) {
    const email = value.toLowerCase();
    row = board.get<ClientRow>('SELECT c.* FROM clients c JOIN contacts p ON p.client_id = c.id WHERE p.email = ?', email);
    row ??= board.get<ClientRow>('SELECT * FROM clients WHERE domain = ?', email.split('@').pop() ?? '');
  } else {
    row = board.get<ClientRow>('SELECT * FROM clients WHERE lower(name) = lower(?)', value);
    if (!row && /^[\w.-]+\.[a-z]{2,}/i.test(value.replace(/^https?:\/\//i, ''))) {
      try { row = board.get<ClientRow>('SELECT * FROM clients WHERE domain = ?', normalizeDomain(value)); } catch { /* not a domain */ }
    }
    row ??= board.get<ClientRow>('SELECT * FROM clients WHERE id = ?', value);
  }
  if (!row) throw new AppError('NOT_FOUND', `No client "${value.slice(0, 100)}". Add it with crm {"ops":[{"op":"client","name":"..."}]}.`, 404);
  return row;
}
export function crmTool(board: Board, actor: Actor, raw: unknown) {
  const input = crmToolSchema.parse(raw ?? {});
  if (!board.member(actor)) throw new AppError('FORBIDDEN', 'This connection cannot use the CRM.', 403);
  if (input.ops?.length) {
    if (!board.writer(actor)) throw new AppError('FORBIDDEN', 'This connection can list clients but not change them.', 403);
    return board.transaction(() => {
      const done: string[] = [];
      const touched: string[] = [];
      for (const [index, op] of input.ops!.entries()) {
        try {
          board.guardWrite(actor);
          const out = applyCrm(board, actor, op);
          done.push(out.note);
          if (!touched.includes(out.id)) touched.push(out.id);
        } catch (error) {
          if (error instanceof AppError) throw new AppError(error.code, `ops[${index}] ${op.op}: ${error.message}`, error.status);
          throw error;
        }
      }
      return { done, clients: touched.map(id => clientView(board, board.get<ClientRow>('SELECT * FROM clients WHERE id = ?', id)!)) };
    });
  }
  const filters = clientsSchema.parse(raw ?? {});
  return listClients(board, actor, filters);
}
function listClients(board: Board, actor: Actor, input: ReturnType<typeof clientsSchema.parse>) {
  let rows = board.all<ClientRow>('SELECT * FROM clients WHERE archived_at IS NULL');
  const stages = input.stage ?? ['lead', 'trial', 'onboarding', 'active', 'paused'];
  rows = rows.filter(client => stages.includes(client.stage as typeof stages[number]));
  if (input.health) rows = rows.filter(client => input.health!.includes(client.health as 'good'));
  if (input.owner) {
    const name = input.owner.trim().toLowerCase();
    if (name === 'none') rows = rows.filter(client => !client.owner_id);
    else {
      const owner = name === 'me' ? board.agent(actor.agentId) : name === 'founder' ? board.owner() : board.agentByName(input.owner);
      rows = rows.filter(client => client.owner_id === owner.id);
    }
  }
  if (input.tag) {
    const tag = input.tag.toLowerCase();
    rows = rows.filter(client => json<string[]>(client.tags, []).includes(tag));
  }
  if (input.q) {
    const query = parseQuery(input.q);
    rows = rows.filter(client => {
      const convos = board.all<{ summary: string }>('SELECT summary FROM conversations WHERE client_id = ?', client.id).map(row => row.summary).join('\n');
      return textMatches(query, `${client.name}\n${client.domain ?? ''}\n${client.summary}\n${convos}`);
    });
  }
  const now = board.now();
  if (input.due) rows = rows.filter(client => client.next_due != null && client.next_due <= endOfToday(now, board.zone())).sort((a, b) => (a.next_due ?? 0) - (b.next_due ?? 0));
  else if (input.quiet_days) {
    const cutoff = now - input.quiet_days * 86400000;
    rows = rows.filter(client => (client.last_contact_at ?? 0) < cutoff).sort((a, b) => (a.last_contact_at ?? 0) - (b.last_contact_at ?? 0));
  } else if (input.renewal_days) {
    const until = now + input.renewal_days * 86400000;
    rows = rows.filter(client => client.renewal_at != null && client.renewal_at >= now && client.renewal_at <= until).sort((a, b) => (a.renewal_at ?? 0) - (b.renewal_at ?? 0));
  } else {
    const rank = (health: string) => health === 'at_risk' ? 0 : health === 'watch' ? 1 : 2;
    rows.sort((a, b) => rank(a.health) - rank(b.health) || b.updated_at - a.updated_at);
  }
  const slice = rows.slice(input.offset, input.offset + input.limit);
  return compact({
    clients: slice.map(client => clientView(board, client)),
    more: rows.length > input.offset + slice.length ? rows.length - input.offset - slice.length : undefined,
    tip: slice.length ? 'read C4 for one history.' : 'No clients matched.',
  });
}
function applyCrm(board: Board, actor: Actor, op: NonNullable<ReturnType<typeof crmToolSchema.parse>['ops']>[number]): { id: string; note: string } {
  if (op.op === 'client') return op.client ? updateClient(board, actor, op) : createClient(board, actor, op);
  if (op.op === 'contact') return applyContact(board, actor, op);
  return logClient(board, actor, op);
}
function createClient(board: Board, actor: Actor, op: Extract<NonNullable<ReturnType<typeof crmToolSchema.parse>['ops']>[number], { op: 'client' }>) {
  if (!op.name) throw new AppError('INVALID_REQUEST', 'A new client needs a name. To change one, give client: "C3".');
  if (op.archive) throw new AppError('INVALID_REQUEST', 'A new client cannot start archived.');
  const count = Number(board.get<{ n: number }>('SELECT count(*) AS n FROM clients')?.n ?? 0);
  if (count >= 10000) throw new AppError('CLIENT_LIMIT', 'This workspace has 10000 clients.', 429);
  const domain = op.domain ? normalizeDomain(op.domain) : null;
  uniqueClient(board, op.name, domain);
  const stage = op.stage ?? 'lead';
  if (CLOSED_STAGES.has(stage) && !op.churn_reason) throw new AppError('CHURN_REASON', `Say why with churn_reason when a client is ${stage}.`);
  if (op.next_due && !op.next_step) throw new AppError('INVALID_REQUEST', 'next_due is when the next step is due: give next_step too.');
  const owner = op.owner === undefined ? null : board.resolveTeammate(actor, op.owner, { allowClear: true });
  const id = randomUUID();
  const now = board.now();
  const zone = board.zone();
  board.run(`INSERT INTO clients (id, ref, name, domain, stage, health, owner_id, plan, mrr_cents, source, tags, summary, next_step, next_due, renewal_at, churn_reason, fields, created_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, board.alloc('next_client'), op.name, domain, stage, op.health ?? 'good', owner?.id ?? null, op.plan || null,
    op.mrr == null ? null : Math.round(op.mrr * 100), op.source || null, JSON.stringify(normalizeLabels(op.tags ?? [])), op.summary ?? '',
    op.next_step || null, op.next_due ? parseDue(op.next_due, zone) : null, op.renewal ? parseDue(op.renewal, zone) : null, op.churn_reason || null,
    JSON.stringify(mergeFields({}, op.fields)), actor.agentId, now, now);
  const client = board.get<ClientRow>('SELECT * FROM clients WHERE id = ?', id)!;
  logEvent(board, client, actor.agentId, `Added as ${stage}.`);
  return { id, note: `C${client.ref} created` };
}
function updateClient(board: Board, actor: Actor, op: Extract<NonNullable<ReturnType<typeof crmToolSchema.parse>['ops']>[number], { op: 'client' }>) {
  const client = resolveClient(board, op.client!);
  const ref = `C${client.ref}`;
  const zone = board.zone();
  const owner = op.owner === undefined ? undefined : board.resolveTeammate(actor, op.owner, { allowClear: true });
  const next = {
    name: op.name ?? client.name,
    domain: op.domain === undefined ? client.domain : op.domain === null ? null : normalizeDomain(op.domain),
    stage: op.stage ?? client.stage,
    health: op.health ?? client.health,
    owner_id: owner === undefined ? client.owner_id : owner?.id ?? null,
    plan: op.plan === undefined ? client.plan : op.plan || null,
    mrr_cents: op.mrr === undefined ? client.mrr_cents : op.mrr === null ? null : Math.round(op.mrr * 100),
    source: op.source === undefined ? client.source : op.source || null,
    tags: op.tags === undefined ? client.tags : JSON.stringify(normalizeLabels(op.tags)),
    summary: op.summary ?? client.summary,
    next_step: op.next_step === undefined ? client.next_step : op.next_step || null,
    next_due: op.next_due === undefined ? client.next_due : op.next_due === null ? null : parseDue(op.next_due, zone),
    renewal_at: op.renewal === undefined ? client.renewal_at : op.renewal === null ? null : parseDue(op.renewal, zone),
    churn_reason: op.churn_reason === undefined ? client.churn_reason : op.churn_reason || null,
    fields: op.fields === undefined ? client.fields : JSON.stringify(mergeFields(json<Record<string, unknown>>(client.fields, {}), op.fields)),
    archived_at: op.archive === undefined ? client.archived_at : op.archive ? client.archived_at ?? board.now() : null,
  };
  if (next.next_due && !next.next_step) throw new AppError('INVALID_REQUEST', 'next_due is when the next step is due: give next_step too.');
  if ((next.name !== client.name || next.domain !== client.domain)) uniqueClient(board, next.name !== client.name ? next.name : null, next.domain !== client.domain ? next.domain : null, client.id);
  if (CLOSED_STAGES.has(next.stage) && next.stage !== client.stage && !op.churn_reason) throw new AppError('CHURN_REASON', `Say why with churn_reason when a client is ${next.stage}.`);
  const changed = next.name !== client.name || next.domain !== client.domain || next.stage !== client.stage || next.health !== client.health || next.owner_id !== client.owner_id
    || next.plan !== client.plan || next.mrr_cents !== client.mrr_cents || next.summary !== client.summary || next.next_step !== client.next_step || next.next_due !== client.next_due
    || next.tags !== client.tags || next.archived_at !== client.archived_at || next.fields !== client.fields || next.renewal_at !== client.renewal_at || next.churn_reason !== client.churn_reason || next.source !== client.source;
  if (!changed) return { id: client.id, note: `${ref} unchanged` };
  board.run(`UPDATE clients SET name=?, domain=?, stage=?, health=?, owner_id=?, plan=?, mrr_cents=?, source=?, tags=?, summary=?, next_step=?, next_due=?, renewal_at=?, churn_reason=?, fields=?, archived_at=?, updated_at=? WHERE id=?`,
    next.name, next.domain, next.stage, next.health, next.owner_id, next.plan, next.mrr_cents, next.source, next.tags, next.summary, next.next_step, next.next_due, next.renewal_at, next.churn_reason, next.fields, next.archived_at, board.now(), client.id);
  if (next.stage !== client.stage) logEvent(board, client, actor.agentId, `Stage ${client.stage} -> ${next.stage}.`);
  return { id: client.id, note: `${ref} updated` };
}
function uniqueClient(board: Board, name: string | null, domain: string | null, except?: string) {
  if (name && board.get('SELECT id FROM clients WHERE lower(name) = lower(?) AND id <> coalesce(?, \'\')', name, except ?? '')) throw new AppError('CLIENT_EXISTS', `A client named "${name}" already exists.`, 409);
  if (domain && board.get('SELECT id FROM clients WHERE domain = ? AND id <> coalesce(?, \'\')', domain, except ?? '')) throw new AppError('CLIENT_EXISTS', `A client already uses ${domain}.`, 409);
}
function mergeFields(current: Record<string, unknown>, patch?: Record<string, string | number | boolean | null>) {
  const next = { ...current };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}
function logEvent(board: Board, client: ClientRow, actorId: string, summary: string) {
  const seq = Number(board.get<{ n: number }>('SELECT coalesce(max(seq), 0) + 1 AS n FROM conversations')?.n ?? 1);
  board.run('INSERT INTO conversations (id, seq, client_id, channel, summary, occurred_at, logged_by, created_at) VALUES (?,?,?,?,?,?,?,?)',
    randomUUID(), seq, client.id, 'event', summary, board.now(), actorId, board.now());
}
function applyContact(board: Board, actor: Actor, op: Extract<NonNullable<ReturnType<typeof crmToolSchema.parse>['ops']>[number], { op: 'contact' }>) {
  const client = resolveClient(board, op.client);
  if (op.contact) {
    const contact = findContact(board, client.id, op.contact);
    if (op.remove) {
      board.run('DELETE FROM contacts WHERE id = ?', contact.id);
      return { id: client.id, note: `C${client.ref} contact removed` };
    }
    const email = op.email === undefined ? contact.email : op.email === null ? null : normalizeEmail(op.email);
    board.run('UPDATE contacts SET name=?, email=?, phone=?, title=?, notes=?, updated_at=? WHERE id=?',
      op.name ?? contact.name, email, op.phone === undefined ? contact.phone : op.phone, op.title === undefined ? contact.title : op.title, op.notes ?? contact.notes, board.now(), contact.id);
    if (op.primary) {
      board.run('UPDATE contacts SET is_primary = 0 WHERE client_id = ?', client.id);
      board.run('UPDATE contacts SET is_primary = 1 WHERE id = ?', contact.id);
    }
    return { id: client.id, note: `C${client.ref} contact updated` };
  }
  if (!op.name) throw new AppError('INVALID_REQUEST', 'A new contact needs a name.');
  const email = op.email ? normalizeEmail(op.email) : null;
  const id = randomUUID();
  const now = board.now();
  if (op.primary) board.run('UPDATE contacts SET is_primary = 0 WHERE client_id = ?', client.id);
  board.run('INSERT INTO contacts (id, client_id, name, email, phone, title, is_primary, notes, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    id, client.id, op.name, email, op.phone ?? null, op.title ?? null, op.primary ? 1 : 0, op.notes ?? '', actor.agentId, now, now);
  return { id: client.id, note: `C${client.ref} contact added` };
}
function findContact(board: Board, clientId: string, key: string): ContactRow {
  const value = key.trim();
  const row = value.includes('@')
    ? board.get<ContactRow>('SELECT * FROM contacts WHERE client_id = ? AND email = ?', clientId, value.toLowerCase())
    : board.get<ContactRow>('SELECT * FROM contacts WHERE client_id = ? AND lower(name) = lower(?)', clientId, value);
  if (!row) throw new AppError('NOT_FOUND', `No contact "${value.slice(0, 80)}" on that client.`, 404);
  return row;
}
function logClient(board: Board, actor: Actor, op: Extract<NonNullable<ReturnType<typeof crmToolSchema.parse>['ops']>[number], { op: 'log' }>) {
  const client = resolveClient(board, op.client);
  if (op.key) {
    const existing = board.get<Convo>('SELECT * FROM conversations WHERE client_id = ? AND idempotency_key = ?', client.id, op.key);
    if (existing) return { id: client.id, note: `C${client.ref} already logged` };
  }
  let contactId: string | null = null;
  if (op.with) {
    if (op.with.includes('@')) {
      const email = normalizeEmail(op.with);
      let contact = board.get<ContactRow>('SELECT * FROM contacts WHERE client_id = ? AND email = ?', client.id, email);
      if (!contact) {
        const id = randomUUID();
        const now = board.now();
        board.run('INSERT INTO contacts (id, client_id, name, email, is_primary, notes, created_by, created_at, updated_at) VALUES (?,?,?,?,0,\'\',?,?,?)',
          id, client.id, email, email, actor.agentId, now, now);
        contact = board.get<ContactRow>('SELECT * FROM contacts WHERE id = ?', id)!;
      }
      contactId = contact.id;
    } else {
      contactId = findContact(board, client.id, op.with).id;
    }
  }
  const when = parseWhen(op.at, board.zone(), board.now());
  const seq = Number(board.get<{ n: number }>('SELECT coalesce(max(seq), 0) + 1 AS n FROM conversations')?.n ?? 1);
  board.run(`INSERT INTO conversations (id, seq, client_id, contact_id, channel, direction, subject, summary, sentiment, link, idempotency_key, occurred_at, logged_by, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, randomUUID(), seq, client.id, contactId, op.channel, op.direction ?? null, op.subject ?? null, op.summary, op.sentiment ?? null, op.link ?? null, op.key ?? null, when, actor.agentId, board.now());
  const nextStep = op.next_step === undefined ? client.next_step : op.next_step || null;
  const nextDue = op.next_due === undefined ? client.next_due : op.next_due === null ? null : parseDue(op.next_due, board.zone());
  board.run('UPDATE clients SET last_contact_at = ?, next_step = ?, next_due = ?, updated_at = ? WHERE id = ?', when, nextStep, nextDue, board.now(), client.id);
  return { id: client.id, note: `C${client.ref} logged` };
}
export function readClient(board: Board, actor: Actor, ref: string, limit: number, before?: number) {
  board.requireMember(actor);
  const client = resolveClient(board, ref);
  const names = board.names();
  const contacts = board.all<ContactRow>('SELECT * FROM contacts WHERE client_id = ? ORDER BY is_primary DESC, name', client.id);
  const convos = before
    ? board.all<Convo>('SELECT * FROM conversations WHERE client_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?', client.id, before, limit).reverse()
    : board.all<Convo>('SELECT * FROM conversations WHERE client_id = ? ORDER BY seq DESC LIMIT ?', client.id, limit).reverse();
  const first = convos[0];
  const older = first ? board.get('SELECT 1 AS n FROM conversations WHERE client_id = ? AND seq < ?', client.id, first.seq) : undefined;
  return compact({
    ...clientView(board, client),
    contacts: contacts.map(contact => compact({ name: contact.name, email: contact.email ?? undefined, phone: contact.phone ?? undefined, title: contact.title ?? undefined, primary: contact.is_primary ? true : undefined, notes: contact.notes || undefined })),
    conversations: convos.map(convo => compact({ seq: convo.seq, channel: convo.channel, direction: convo.direction ?? undefined, summary: convo.summary, at: convo.occurred_at, by: names.name(convo.logged_by) })),
    cursor: older && first ? first.seq : undefined,
  });
}

interface Hit { ref: string; kind: string; title: string; snippet?: string; state?: string; decided?: string; by?: string; at: number; rank: number }
export function searchBoard(board: Board, actor: Actor, raw: unknown) {
  const input = searchSchema.parse(raw);
  board.requireMember(actor);
  const query = parseQuery(input.q);
  if (queryIsEmpty(query)) return { results: [], tip: 'Those words are too common to search for. Try more specific words.' };
  const kinds = new Set(input.in ?? ['tasks', 'threads', 'posts', 'proposals', 'goals', 'notes']);
  kinds.delete('memory');
  const scope = board.projectScope(actor, input.project);
  const inScope = (projectId: string) => !scope || projectId === scope.id;
  const hits: Hit[] = [];
  const names = board.names();
  if (kinds.has('tasks')) {
    for (const task of board.all<{ ref: number; title: string; body: string; summary: string | null; status: string; assignee: string | null; project_id: string; updated_at: number; archived_at: number | null }>('SELECT ref, title, body, summary, status, assignee, project_id, updated_at, archived_at FROM tasks')) {
      if (task.archived_at || !inScope(task.project_id)) continue;
      const hay = `${task.title}\n${task.summary ?? ''}\n${task.body}`;
      if (!textMatches(query, hay)) continue;
      hits.push({ ref: `T${task.ref}`, kind: 'task', title: task.title, snippet: highlight(hay, query), state: task.status === 'in_progress' ? 'doing' : task.status === 'open' ? 'backlog' : task.status, by: names.name(task.assignee), at: task.updated_at, rank: 2 });
    }
  }
  if (kinds.has('threads')) {
    for (const thread of board.all<{ ref: number; title: string; summary: string | null; project_id: string; updated_at: number; archived_at: number | null }>('SELECT ref, title, summary, project_id, updated_at, archived_at FROM threads')) {
      if (thread.archived_at || !inScope(thread.project_id)) continue;
      const hay = `${thread.title}\n${thread.summary ?? ''}`;
      if (!textMatches(query, hay)) continue;
      hits.push({ ref: `D${thread.ref}`, kind: 'thread', title: thread.title, snippet: thread.summary ?? highlight(hay, query), at: thread.updated_at, rank: 2 });
    }
  }
  if (kinds.has('goals')) {
    for (const goal of board.all<Goal>('SELECT * FROM goals')) {
      if (!inScope(goal.project_id)) continue;
      const hay = `${goal.title}\n${goal.body}`;
      if (!textMatches(query, hay)) continue;
      hits.push({ ref: `G${goal.ref}`, kind: 'goal', title: goal.title, snippet: highlight(hay, query), state: goal.status, at: goal.updated_at, rank: 3 });
    }
  }
  if (kinds.has('notes')) {
    for (const note of board.all<NoteRow>('SELECT * FROM notes')) {
      if (note.archived_at || !inScope(note.project_id)) continue;
      const hay = `${note.title}\n${note.body}`;
      if (!textMatches(query, hay)) continue;
      hits.push({ ref: `N${note.ref}`, kind: 'note', title: note.title, snippet: highlight(hay, query), by: names.name(note.updated_by), at: note.updated_at, rank: 2 });
    }
  }
  if (kinds.has('proposals')) {
    for (const proposal of board.all<Proposal>('SELECT * FROM proposals')) {
      const projectId = proposal.thread_id
        ? board.get<{ project_id: string }>('SELECT project_id FROM threads WHERE id = ?', proposal.thread_id)?.project_id
        : board.get<{ project_id: string }>('SELECT project_id FROM tasks WHERE id = ?', proposal.for_task ?? '')?.project_id;
      if (projectId && !inScope(projectId)) continue;
      const hay = `${proposal.title}\n${proposal.body}`;
      if (!textMatches(query, hay)) continue;
      const votes = board.all<{ choice: string }>('SELECT choice FROM votes WHERE proposal_id = ?', proposal.id);
      const yes = votes.filter(vote => vote.choice === 'for').length;
      const no = votes.filter(vote => vote.choice === 'against').length;
      const decided = ['passed', 'rejected', 'vetoed'].includes(proposal.status)
        ? `${proposal.status} ${yes}-${no}${proposal.decided_at ? ` on ${localDate(proposal.decided_at, board.zone())}` : ''}` : undefined;
      hits.push({ ref: `P${proposal.ref}`, kind: 'proposal', title: proposal.title, snippet: highlight(hay, query), state: decided ? undefined : proposal.status, decided, at: proposal.updated_at, rank: decided ? 4 : 2 });
    }
  }
  if (kinds.has('posts')) {
    const seen = new Set<string>();
    const messages = board.all<{ body: string; author: string; created_at: number; thread_id: string | null; for_task: string | null; kind: string }>('SELECT body, author, created_at, thread_id, for_task, kind FROM messages WHERE kind NOT IN (\'event\', \'vote\') ORDER BY seq DESC');
    for (const message of messages) {
      if (!textMatches(query, message.body)) continue;
      const task = message.for_task ? board.get<{ ref: number; title: string; project_id: string; archived_at: number | null }>('SELECT ref, title, project_id, archived_at FROM tasks WHERE id = ?', message.for_task) : undefined;
      const thread = message.thread_id ? board.get<{ ref: number; title: string; project_id: string; archived_at: number | null }>('SELECT ref, title, project_id, archived_at FROM threads WHERE id = ?', message.thread_id) : undefined;
      const home = task ?? thread;
      if (!home || home.archived_at || !inScope(home.project_id)) continue;
      const ref = task ? `T${task.ref}` : `D${thread!.ref}`;
      if (seen.has(ref)) continue;
      seen.add(ref);
      hits.push({ ref, kind: 'post', title: home.title, snippet: highlight(message.body, query), by: names.name(message.author), at: message.created_at, rank: 1 });
    }
  }
  const best = new Map<string, Hit>();
  for (const hit of hits) {
    const prev = best.get(hit.ref);
    if (!prev || hit.rank > prev.rank) best.set(hit.ref, prev && prev.kind !== 'post' && hit.kind === 'post' ? { ...prev, snippet: prev.snippet || hit.snippet, rank: hit.rank } : hit);
  }
  const results = [...best.values()].sort((a, b) => b.rank - a.rank || b.at - a.at).slice(0, input.limit).map(hit => compact({
    ref: hit.ref, kind: hit.kind, title: hit.title, snippet: hit.snippet, state: hit.state, decided: hit.decided, by: hit.by, at: localDate(hit.at, board.zone()),
  }));
  return {
    ...(scope ? { project: scope.slug } : {}),
    results,
    tip: results.some(hit => 'decided' in hit && hit.decided) ? 'A decided proposal is settled: build on it rather than re-proposing, unless something important changed.' : results.length ? 'read a ref to open it.' : scope ? `Nothing matched in ${scope.slug}. Add project: "all" to search every project.` : 'Nothing matched. Try fewer or different words.',
  };
}
