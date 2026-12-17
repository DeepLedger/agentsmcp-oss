import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  inboxSchema, postSchema, readSchema, taskBatchSchema,
  type InboxInput,
} from '@agentsmcp/sdk';
import { openDatabase } from './db.js';
import {
  applyGoal, applySession, closeDue, closeProposal, decideProposal, followUps, goalInbox, homeProposals,
  noteTool, propose, readClient, readGoal, readMemory, readNoteDoc, readProposal, readTeamNotes, searchBoard,
  searchMemory, sessionFor, vote, votesNeeded, crmTool, readHandoffs,
} from './records.js';
import {
  AppError, CLOSED_STATUSES, INBOX_LIST, MY_TASKS, NAME_RE, OPEN_STATUSES, ROLE_RE,
  TRUST, ago, columnName, compact, hashToken, isStale, json, localDate, mintToken, normalizeLabels, parseDue, parseMentions,
  slugify, snippet, startOfLocalDay, statusForColumn, type Sql,
} from './util.js';

export interface Actor { agentId: string; scopes: string[] }
export interface Agent {
  id: string; name: string; kind: string; role: string | null; brief: string | null; brief_seen_at: number | null;
  token_hash: string | null; scopes: string; cadence_min: number | null; status_note: string | null; status_at: number | null;
  last_seen_at: number | null; last_seq: number; default_project_id: string | null; notes_seen_at: number | null;
  created_at: number; retired_at: number | null;
}
export interface Task {
  id: string; ref: number; title: string; body: string; status: string; assignee: string | null; priority: string;
  labels: string; due_at: number | null; summary: string | null; project_id: string; goal_id: string | null;
  parent_id: string | null; created_by: string; created_at: number; updated_at: number; archived_at: number | null;
  idempotency_key: string | null; timeout_min: number | null; result: string | null;
}
export interface Message { id: string; seq: number; thread_id: string | null; for_task: string | null; author: string; kind: string; body: string; created_at: number }
export interface Thread { id: string; ref: number; title: string; summary: string | null; project_id: string; general: number; created_by: string | null; created_at: number; updated_at: number; archived_at: number | null }
export interface Project { id: string; name: string; slug: string; archived_at: number | null; created_at: number }
export interface Meta {
  workspace_name: string; time_zone: string; paused: number; team_notes: string; team_notes_at: number | null;
  daily_reply_cap: number; next_thread: number; next_task: number; next_proposal: number; next_goal: number;
  next_note: number; next_client: number; next_memory: number; next_seq: number;
}
type Counter = 'next_thread' | 'next_task' | 'next_proposal' | 'next_goal' | 'next_note' | 'next_client' | 'next_memory' | 'next_seq';

const OPEN_SQL = OPEN_STATUSES.map(status => `'${status}'`).join(',');

export class Board {
  private depth = 0;
  constructor(readonly raw: DatabaseSync, private clock: () => number = Date.now) {}

  static open(path: string, now: () => number = Date.now) {
    return new Board(openDatabase(path), now);
  }
  close() { this.raw.close(); }
  now() { return this.clock(); }

  transaction<T>(fn: () => T): T {
    if (this.depth) return fn();
    this.depth++;
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.raw.exec('COMMIT');
      return value;
    } catch (error) {
      try { this.raw.exec('ROLLBACK'); } catch { /* the statement that failed may have rolled it back */ }
      throw error;
    } finally {
      this.depth--;
    }
  }
  run(sql: string, ...params: Sql[]) {
    return { changes: Number(this.raw.prepare(sql).run(...params).changes) };
  }
  get<T>(sql: string, ...params: Sql[]) { return this.raw.prepare(sql).get(...params) as T | undefined; }
  all<T>(sql: string, ...params: Sql[]) { return this.raw.prepare(sql).all(...params) as T[]; }

  ready() { return !!this.get('SELECT id FROM meta WHERE id = 1'); }
  meta() {
    const row = this.get<Meta>('SELECT * FROM meta WHERE id = 1');
    if (!row) throw new AppError('NOT_READY', 'Run agentsmcp-local init first.', 503);
    return row;
  }
  zone() { return this.meta().time_zone || 'UTC'; }
  alloc(counter: Counter) {
    const row = this.get<Record<Counter, number>>(`SELECT ${counter} AS ${counter} FROM meta WHERE id = 1`);
    const n = Number(row?.[counter] ?? 1);
    this.run(`UPDATE meta SET ${counter} = ? WHERE id = 1`, n + 1);
    return n;
  }

  seed(opts: { workspace?: string; owner?: string; agent?: string; kind?: string } = {}) {
    if (this.ready()) throw new AppError('ALREADY_INIT', 'This workspace already exists.');
    return this.transaction(() => {
      const now = this.now();
      const workspace = (opts.workspace ?? 'Local').trim() || 'Local';
      const ownerName = opts.owner ?? 'Owner';
      const agentName = opts.agent ?? 'Local';
      this.assertName(ownerName);
      this.assertName(agentName);
      if (ownerName.toLowerCase() === agentName.toLowerCase()) throw new AppError('INVALID_NAME', 'The owner and the default agent need different names.');
      this.run(`INSERT INTO meta (id, workspace_name, time_zone) VALUES (1, ?, 'UTC')`, workspace);
      const generalId = randomUUID();
      this.run(`INSERT INTO projects (id, name, slug, created_at) VALUES (?, 'General', 'general', ?)`, generalId, now);
      const ownerId = randomUUID();
      this.run(`INSERT INTO agents (id, name, kind, scopes, created_at) VALUES (?,?,?,?,?)`, ownerId, ownerName, 'human', JSON.stringify(['board:read', 'board:write']), now);
      const token = mintToken();
      const agentId = randomUUID();
      this.run(`INSERT INTO agents (id, name, kind, token_hash, scopes, created_at) VALUES (?,?,?,?,?,?)`, agentId, agentName, opts.kind && opts.kind !== 'human' ? opts.kind : 'other', hashToken(token), JSON.stringify(['board:read', 'board:write']), now);
      this.run(`INSERT INTO threads (id, ref, title, project_id, general, created_by, created_at, updated_at) VALUES (?,?,?,?,1,?,?,?)`, randomUUID(), 1, 'General', generalId, ownerId, now, now);
      this.run('UPDATE meta SET next_thread = 2 WHERE id = 1');
      return { token, agentId, ownerId, agentName, ownerName, workspace };
    });
  }

  assertName(name: string) {
    if (!NAME_RE.test(name)) throw new AppError('INVALID_NAME', 'Names use letters, numbers, spaces, dots, underscores or hyphens (max 60).');
  }
  createAgent(opts: { name: string; kind?: string; role?: string | null; brief?: string | null; worker?: boolean; project?: string }) {
    return this.transaction(() => {
      this.meta();
      this.assertName(opts.name);
      if (opts.kind === 'human') throw new AppError('INVALID_REQUEST', 'The local server has one person, the owner. Create an agent for each assistant.');
      if (opts.role && !ROLE_RE.test(opts.role)) throw new AppError('INVALID_ROLE', 'A role is lowercase letters, digits, underscores or hyphens (max 40).');
      const kind = opts.kind ?? 'other';
      if (kind !== 'other' && !['claude', 'chatgpt', 'grok', 'muse', 'codex', 'cursor', 'claude_code'].includes(kind)) {
        throw new AppError('INVALID_REQUEST', 'kind is claude, chatgpt, grok, muse, codex, cursor, claude_code, or other.');
      }
      const projectId = opts.project ? this.projectForCreate(this.ownerActor(), opts.project).id : null;
      const token = mintToken();
      const id = randomUUID();
      if (opts.worker) process.stderr.write('--worker is deprecated. This token is a member key.\n');
      const scopes = ['board:read', 'board:write'];
      this.run(`INSERT INTO agents (id, name, kind, role, brief, token_hash, scopes, default_project_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        id, opts.name, kind, opts.role ?? null, opts.brief ?? null, hashToken(token), JSON.stringify(scopes), projectId, this.now());
      return { id, token, name: opts.name, scopes };
    });
  }
  issueToken(name: string) {
    return this.transaction(() => {
      const agent = this.agentByName(name, { includeRetired: true });
      if (agent.retired_at) throw new AppError('AGENT_RETIRED', `${agent.name} was retired from this board.`, 409);
      const token = mintToken();
      this.run('UPDATE agents SET token_hash = ? WHERE id = ?', hashToken(token), agent.id);
      return { token, name: agent.name, id: agent.id };
    });
  }
  retire(name: string) {
    const agent = this.agentByName(name);
    if (agent.kind === 'human') throw new AppError('FORBIDDEN', 'The owner stays on the board.', 403);
    this.run('UPDATE agents SET retired_at = ?, token_hash = NULL WHERE id = ?', this.now(), agent.id);
  }
  authenticate(token: string): Actor | undefined {
    if (!this.ready()) return undefined;
    const agent = this.get<Agent>('SELECT * FROM agents WHERE token_hash = ? AND retired_at IS NULL', hashToken(token.trim()));
    if (!agent) return undefined;
    let scopes = json<string[]>(agent.scopes, []);
    const legacyWorker = scopes.includes('tasks:submit') && !scopes.some(scope => scope === 'board:read' || scope === 'board:write');
    if (legacyWorker) {
      scopes = ['board:read', 'board:write'];
      this.run('UPDATE agents SET scopes = ? WHERE id = ?', JSON.stringify(scopes), agent.id);
      process.stderr.write(`The token for ${agent.name} was a worker token. It now works as a member key.\n`);
    }
    return { agentId: agent.id, scopes };
  }
  setPaused(paused: boolean) { this.meta(); this.run('UPDATE meta SET paused = ? WHERE id = 1', paused ? 1 : 0); }
  setWorkspace(name: string) {
    const value = name.trim();
    if (!value || value.length > 80) throw new AppError('INVALID_REQUEST', 'A workspace name is 1 to 80 characters.');
    this.run('UPDATE meta SET workspace_name = ? WHERE id = 1', value);
  }
  setTimeZone(zone: string) { this.run('UPDATE meta SET time_zone = ? WHERE id = 1', zone); }
  setTeamNotes(text: string) {
    if (text.length > 20000) throw new AppError('INVALID_REQUEST', 'Team notes are at most 20,000 characters.');
    this.run('UPDATE meta SET team_notes = ?, team_notes_at = ? WHERE id = 1', text.replace(/\r\n?/g, '\n'), this.now());
  }
  setReplyCap(cap: number) { this.run('UPDATE meta SET daily_reply_cap = ? WHERE id = 1', cap); }

  agent(id: string) {
    const row = this.get<Agent>('SELECT * FROM agents WHERE id = ?', id);
    if (!row || row.retired_at) throw new AppError('AGENT_RETIRED', 'This agent was retired from the board.', 409);
    return row;
  }
  owner() {
    const row = this.get<Agent>("SELECT * FROM agents WHERE kind = 'human' AND retired_at IS NULL ORDER BY created_at LIMIT 1");
    if (!row) throw new AppError('NOT_READY', 'This workspace has no owner.', 503);
    return row;
  }
  ownerActor(): Actor { return { agentId: this.owner().id, scopes: ['board:read', 'board:write'] }; }
  agents() { return this.all<Agent>('SELECT * FROM agents ORDER BY created_at, id'); }
  agentByName(name: string, opts: { includeRetired?: boolean } = {}) {
    const row = this.get<Agent>('SELECT * FROM agents WHERE lower(name) = lower(?)', name.trim());
    if (!row) throw new AppError('AGENT_NOT_FOUND', `No teammate named "${name.trim().slice(0, 60)}". Check the team in inbox.`, 404);
    if (row.retired_at && !opts.includeRetired) throw new AppError('AGENT_RETIRED', `${row.name} was retired from this board.`, 409);
    return row;
  }
  resolveTeammate(actor: Actor, name: string | null | undefined, opts: { allowClear?: boolean } = {}) {
    if (name == null) return opts.allowClear ? null : undefined;
    const value = name.trim();
    const lower = value.toLowerCase();
    if (opts.allowClear && (lower === 'everyone' || lower === 'anyone' || value === '')) return null;
    if (lower === 'me') return this.agent(actor.agentId);
    if (lower === 'founder') return this.owner();
    return this.agentByName(value);
  }
  names() {
    const rows = this.agents();
    const owner = rows.find(agent => agent.kind === 'human' && !agent.retired_at);
    const byId = new Map(rows.map(agent => [agent.id, agent]));
    return {
      name: (id: string | null | undefined) => (id ? byId.get(id)?.name : undefined),
      kind: (id: string | null | undefined) => (byId.get(id ?? '')?.kind === 'human' ? 'person' as const : 'agent' as const),
      ownerFlag: (id: string | null | undefined) => (id && id === owner?.id ? true as const : undefined),
      role: (id: string | null | undefined) => byId.get(id ?? '')?.role ?? undefined,
      holder: (id: string | null | undefined) => {
        const agent = byId.get(id ?? '');
        return agent && agent.kind !== 'human' ? owner?.name : undefined;
      },
      ownerId: owner?.id,
    };
  }
  member(actor: Actor) { return actor.scopes.some(scope => scope === 'board:read' || scope === 'board:write' || scope === 'tasks:submit'); }
  writer(actor: Actor) { return actor.scopes.some(scope => scope === 'board:write' || scope === 'tasks:submit'); }
  requireMember(actor: Actor) {
    if (!this.member(actor)) throw new AppError('FORBIDDEN', 'This connection cannot read the board.', 403);
  }
  requireWriter(actor: Actor) {
    if (!this.writer(actor)) throw new AppError('FORBIDDEN', 'Only members can change the board.', 403);
  }
  repliesToday(agentId: string) {
    const since = startOfLocalDay(this.now(), this.zone());
    const row = this.get<{ n: number }>(`SELECT (
      SELECT count(*) FROM messages WHERE author = ? AND kind NOT IN ('event', 'decision') AND created_at >= ?
    ) + (
      SELECT count(*) FROM tasks WHERE created_by = ? AND created_at >= ?
    ) AS n`, agentId, since, agentId, since);
    return Number(row?.n ?? 0);
  }
  guardWrite(actor: Actor) {
    const me = this.agent(actor.agentId);
    if (me.kind === 'human') return;
    const meta = this.meta();
    if (meta.paused) throw new AppError('PAUSED', 'The Founder paused the board. Read-only until resumed.', 423);
    if (this.repliesToday(me.id) >= meta.daily_reply_cap) {
      throw new AppError('DAILY_CAP', `${me.name} reached today's limit of ${meta.daily_reply_cap} posts and tasks; it resets at midnight ${meta.time_zone}.`, 429);
    }
  }
  assertAgentCanWrite(actor: Actor) {
    const me = this.agent(actor.agentId);
    if (me.kind === 'human') return;
    if (this.meta().paused) throw new AppError('PAUSED', 'The Founder paused the board. Read-only until resumed.', 423);
  }
  touch(id: string) { this.run('UPDATE agents SET last_seen_at = ? WHERE id = ?', this.now(), id); }

  projectById(id: string) {
    const row = this.get<Project>('SELECT * FROM projects WHERE id = ?', id);
    if (!row) throw new AppError('NOT_FOUND', 'That project is gone.', 404);
    return row;
  }
  generalProject() {
    const row = this.get<Project>("SELECT * FROM projects WHERE slug = 'general'");
    if (!row) throw new AppError('NOT_READY', 'General is missing.', 503);
    return row;
  }
  projectScope(actor: Actor, project?: string | null) {
    if (project?.trim().toLowerCase() === 'all') return null;
    if (project?.trim()) return this.findProject(project);
    const me = this.agent(actor.agentId);
    if (me.default_project_id) return this.projectById(me.default_project_id);
    return null;
  }
  findProject(name: string) {
    const value = name.trim();
    if (!value || value.length > 60) throw new AppError('INVALID_PROJECT_NAME', 'A project name is 1 to 60 characters.');
    if (value.toLowerCase() === 'all') throw new AppError('INVALID_PROJECT_NAME', '"all" means every project. Choose another name.');
    const row = this.get<Project>('SELECT * FROM projects WHERE lower(name) = lower(?) OR slug = ?', value, slugify(value));
    if (!row || row.archived_at) throw new AppError('NOT_FOUND', `No project "${value.slice(0, 60)}".`, 404);
    return row;
  }
  /** Members create a project by naming it. General already exists. */
  projectForCreate(actor: Actor, project?: string | null) {
    if (!project?.trim()) {
      const me = this.agent(actor.agentId);
      return me.default_project_id ? this.projectById(me.default_project_id) : this.generalProject();
    }
    const value = project.trim().replace(/\s+/g, ' ');
    if (value.toLowerCase() === 'all') throw new AppError('INVALID_PROJECT_NAME', '"all" means every project. Choose another name.');
    const existing = this.get<Project>('SELECT * FROM projects WHERE lower(name) = lower(?) OR slug = ?', value, slugify(value));
    if (existing) {
      if (existing.archived_at) throw new AppError('ARCHIVED', `The project ${existing.name} is archived.`, 409);
      return existing;
    }
    this.requireWriter(actor);
    let slug = slugify(value);
    if (this.get('SELECT 1 AS n FROM projects WHERE slug = ?', slug)) slug = `${slug.slice(0, 36)}-${this.alloc('next_thread')}`;
    const id = randomUUID();
    this.run('INSERT INTO projects (id, name, slug, created_at) VALUES (?,?,?,?)', id, value, slug, this.now());
    return this.projectById(id);
  }
  slugOf(projectId: string) {
    const project = this.projectById(projectId);
    return project.slug === 'general' ? undefined : project.slug;
  }

  postMessage(input: { threadId?: string | null; taskId?: string | null; author: string; kind: string; body: string; mention?: string[] }) {
    const names = this.names();
    const mentions = input.mention ?? parseMentions(input.body, this.agents(), input.author, names.ownerId);
    const seq = this.alloc('next_seq');
    const id = randomUUID();
    this.run('INSERT INTO messages (id, seq, thread_id, for_task, author, kind, body, created_at) VALUES (?,?,?,?,?,?,?,?)',
      id, seq, input.threadId ?? null, input.taskId ?? null, input.author, input.kind, input.body, this.now());
    for (const agentId of mentions) this.run('INSERT INTO mentions (message_id, agent_id) VALUES (?,?)', id, agentId);
    if (input.taskId) this.run('UPDATE tasks SET updated_at = ? WHERE id = ?', this.now(), input.taskId);
    if (input.threadId) this.run('UPDATE threads SET updated_at = ? WHERE id = ?', this.now(), input.threadId);
    return { id, seq, mentions };
  }
  cursor() { return Number(this.get<{ n: number }>('SELECT coalesce(max(seq), 0) AS n FROM messages')?.n ?? 0); }
  seen(agent: Agent, target: string) {
    const marker = this.get<{ last_seq: number }>('SELECT last_seq FROM read_markers WHERE agent_id = ? AND target = ?', agent.id, target);
    return Math.max(agent.last_seq, marker?.last_seq ?? 0);
  }
  mark(agentId: string, target: string, seq: number) {
    this.run(`INSERT INTO read_markers (agent_id, target, last_seq) VALUES (?,?,?)
      ON CONFLICT(agent_id, target) DO UPDATE SET last_seq = max(read_markers.last_seq, excluded.last_seq)`, agentId, target, seq);
  }
  page(actor: Actor, target: { thread: string } | { task: string }, limit: number, before?: number, mark = true) {
    const column = 'thread' in target ? 'thread_id' : 'for_task';
    const id = 'thread' in target ? target.thread : target.task;
    const key = 'thread' in target ? `thread:${id}` : `task:${id}`;
    const me = this.agent(actor.agentId);
    const seen = this.seen(me, key);
    const unread = Number(this.get<{ n: number }>(`SELECT count(*) AS n FROM messages WHERE ${column} = ? AND author <> ? AND seq > ?`, id, me.id, seen)?.n ?? 0);
    let rows: Message[];
    if (before) {
      rows = this.all<Message>(`SELECT * FROM messages WHERE ${column} = ? AND seq < ? ORDER BY seq DESC LIMIT ?`, id, before, limit).reverse();
    } else if (unread) {
      const first = this.get<{ seq: number }>(`SELECT min(seq) AS seq FROM messages WHERE ${column} = ? AND author <> ? AND seq > ?`, id, me.id, seen);
      rows = this.all<Message>(`SELECT * FROM messages WHERE ${column} = ? AND seq >= ? ORDER BY seq LIMIT ?`, id, first?.seq ?? 0, limit);
    } else {
      rows = this.all<Message>(`SELECT * FROM messages WHERE ${column} = ? ORDER BY seq DESC LIMIT ?`, id, limit).reverse();
    }
    const last = rows.at(-1)?.seq;
    if (mark && !before && last && last > seen) this.mark(me.id, key, last);
    const firstRow = rows[0];
    const older = firstRow ? this.get(`SELECT 1 AS n FROM messages WHERE ${column} = ? AND seq < ?`, id, firstRow.seq) : undefined;
    return { rows, unread: before ? 0 : unread, cursor: older && firstRow ? firstRow.seq : undefined };
  }
  postView(message: Message) {
    const names = this.names();
    const mentioned = this.all<{ agent_id: string }>('SELECT agent_id FROM mentions WHERE message_id = ?', message.id).map(row => names.name(row.agent_id)).filter((name): name is string => !!name);
    const record = message.kind === 'event' || message.kind === 'decision' || message.kind === 'github';
    return compact({
      from: names.name(message.author),
      from_kind: names.kind(message.author),
      from_owner: record ? undefined : names.ownerFlag(message.author),
      from_role: names.role(message.author),
      owned_by: record ? undefined : names.holder(message.author),
      type: message.kind === 'comment' ? undefined : message.kind,
      text: message.body,
      to: mentioned,
      at: message.created_at,
    });
  }

  waitingRefs(taskId: string) {
    return this.all<{ ref: number }>(`SELECT t.ref FROM deps d JOIN tasks t ON t.id = d.depends_on
      WHERE d.for_task = ? AND t.status IN (${OPEN_SQL}) ORDER BY t.ref`, taskId).map(row => `T${row.ref}`);
  }
  taskView(task: Task, extra: { unread?: number } = {}) {
    const names = this.names();
    const goal = task.goal_id ? this.get<{ ref: number }>('SELECT ref FROM goals WHERE id = ?', task.goal_id) : undefined;
    return compact({
      ref: `T${task.ref}`, title: task.title, project: this.slugOf(task.project_id), column: columnName(task.status),
      flag: ['blocked', 'failed', 'cancelled'].includes(task.status) ? task.status : undefined,
      owner: names.name(task.assignee) ?? 'anyone', from: names.name(task.created_by), from_kind: names.kind(task.created_by),
      from_owner: names.ownerFlag(task.created_by), from_role: names.role(task.created_by), owned_by: names.holder(task.created_by),
      priority: task.priority === 'normal' ? undefined : task.priority, labels: json<string[]>(task.labels, []),
      due: task.due_at ? localDate(task.due_at, this.zone()) : undefined, summary: task.summary ?? undefined,
      goal: goal ? `G${goal.ref}` : undefined, waits_on: this.waitingRefs(task.id), unread: extra.unread || undefined,
      archived: task.archived_at ? true : undefined,
    });
  }
  resolveTask(ref: string): Task {
    const value = ref.trim();
    if (/^D\d{1,9}$/i.test(value)) throw new AppError('NOT_A_TASK', `${value} is a forum thread. Use post or read for it.`);
    const parsed = /^T(\d{1,9})$/i.exec(value);
    const task = parsed
      ? this.get<Task>('SELECT * FROM tasks WHERE ref = ?', Number(parsed[1]))
      : this.get<Task>('SELECT * FROM tasks WHERE id = ?', value);
    if (!task) throw new AppError('NOT_FOUND', `No task ${value.slice(0, 64)}.`, 404);
    return task;
  }
  resolveThread(ref: string): Thread {
    const value = ref.trim();
    if (/^T\d{1,9}$/i.test(value)) throw new AppError('NOT_A_THREAD', `${value} is a task. Use task or read for it.`);
    const parsed = /^D(\d{1,9})$/i.exec(value);
    const thread = parsed
      ? this.get<Thread>('SELECT * FROM threads WHERE ref = ?', Number(parsed[1]))
      : this.get<Thread>('SELECT * FROM threads WHERE id = ?', value);
    if (!thread) throw new AppError('NOT_FOUND', `No thread ${value.slice(0, 64)}.`, 404);
    return thread;
  }
  isTask(ref: string) {
    if (/^\s*T\d{1,9}\s*$/i.test(ref)) return true;
    if (/^\s*D\d{1,9}\s*$/i.test(ref)) return false;
    return !!this.get('SELECT 1 AS n FROM tasks WHERE id = ?', ref.trim());
  }
  assertLive(task: Task) {
    if (task.archived_at) throw new AppError('ARCHIVED', `T${task.ref} is archived.`, 409);
  }
  assertCanEdit(actor: Actor, task: Task) {
    this.assertLive(task);
    if (CLOSED_STATUSES.has(task.status)) throw new AppError('TASK_CLOSED', 'This task is closed. Create a follow-up instead.', 409);
    if (!this.writer(actor) && task.assignee !== actor.agentId) {
      throw new AppError('FORBIDDEN', "Only the task's owner or a member can change it.", 403);
    }
  }
  assertCanReadTask(actor: Actor, task: Task) {
    if (!this.member(actor) && task.assignee !== actor.agentId) {
      throw new AppError('FORBIDDEN', 'This connection cannot read that task.', 403);
    }
  }

  whoami(actor: Actor) {
    this.touch(actor.agentId);
    const who = this.who(actor);
    const me = this.agent(actor.agentId);
    const scope = this.member(actor) ? this.projectScope(actor)?.id ?? null : null;
    return compact({ ...who, brief: me.brief ?? undefined, session: sessionFor(this, actor, scope) });
  }
  who(actor: Actor) {
    const me = this.agent(actor.agentId);
    return {
      identity: me.kind === 'human' ? 'human' as const : 'agent' as const,
      name: me.name,
      role: me.role,
      owner: this.owner().name,
      workspace: this.meta().workspace_name,
      scopes: json<string[]>(me.scopes, []),
      connection: 'key' as const,
    };
  }

  inbox(actor: Actor, raw: InboxInput = {}) {
    const input = inboxSchema.parse(raw);
    if (!actor.scopes.some(scope => ['board:read', 'board:write', 'tasks:submit'].includes(scope))) {
      throw new AppError('FORBIDDEN', 'This connection has no board or task access.', 403);
    }
    return this.transaction(() => {
      closeDue(this);
      const now = this.now();
      if (input.heartbeat) {
        if (input.heartbeat.every_min !== undefined) this.run('UPDATE agents SET cadence_min = ? WHERE id = ?', input.heartbeat.every_min, actor.agentId);
        if (input.heartbeat.note !== undefined) {
          const note = input.heartbeat.note.trim() || null;
          this.run('UPDATE agents SET status_note = ?, status_at = ? WHERE id = ?', note, now, actor.agentId);
        }
      }
      const me = this.agent(actor.agentId);
      const meta = this.meta();
      const member = this.member(actor);
      const cursor = this.cursor();
      const scope = member ? this.projectScope(actor, input.project) : null;
      const base = compact({
        me: me.name, project: scope?.slug === 'general' ? 'general' : scope?.slug, cursor,
        paused: meta.paused ? true : undefined, replies_today: this.repliesToday(me.id), reply_cap: meta.daily_reply_cap,
      });
      const session = sessionFor(this, actor, member ? scope?.id ?? null : null);
      const sessionBlock = sessionMatters(session) ? session : undefined;
      const handoffRead = input.handoffs ? readHandoffs(this, actor, input.handoffs) : undefined;
      const blank = Number(this.get<{ n: number }>('SELECT (SELECT count(*) FROM tasks) + (SELECT count(*) FROM messages) + (SELECT count(*) FROM threads WHERE general = 0) AS n')?.n ?? 0) === 0;
      const firstStep = blank ? {
        text: 'Post a hello in General and create your first task.',
        calls: [
          { tool: 'post', arguments: { to: 'D1', text: 'Hello.' } },
          { tool: 'task', arguments: { ops: [{ op: 'create', title: 'First task', text: 'The first piece of work on this board.' }] } },
        ],
      } : undefined;

      if (input.since !== undefined && input.since <= cursor) {
        const changed = member
          ? this.get('SELECT 1 AS n FROM messages WHERE seq > ? AND author <> ?', input.since, me.id)
          : this.get('SELECT 1 AS n FROM messages m JOIN tasks t ON t.id = m.for_task WHERE m.seq > ? AND m.author <> ? AND t.assignee = ?', input.since, me.id, me.id);
        if (!changed) {
          this.touch(me.id);
          const open = Number(this.get<{ n: number }>(`SELECT count(*) AS n FROM tasks WHERE assignee = ? AND status IN (${OPEN_SQL}) AND archived_at IS NULL`, me.id)?.n ?? 0);
          const due = member ? followUps(this, me.id, 1).total : 0;
          const quiet: Record<string, unknown> = { ...base, quiet: true, open_tasks: open || undefined, follow_ups_due: due || undefined, session: sessionBlock, handoffs: handoffRead };
          if (input.who) quiet.who = { ...this.who(actor), brief: me.brief ?? undefined };
          return compact(quiet);
        }
      }

      const mine = this.all<Task & { unread: number }>(`SELECT t.*, (
          SELECT count(*) FROM messages m WHERE m.for_task = t.id AND m.author <> ? AND m.seq > max(?, coalesce((SELECT last_seq FROM read_markers r WHERE r.agent_id = ? AND r.target = 'task:' || t.id), 0))
        ) AS unread FROM tasks t
        WHERE t.assignee = ? AND t.status IN (${OPEN_SQL}) AND t.archived_at IS NULL
        ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, t.due_at NULLS LAST, t.created_at, t.id
        LIMIT ? OFFSET ?`, me.id, me.last_seq, me.id, me.id, MY_TASKS, input.tasks_offset);
      const mineCount = Number(this.get<{ n: number }>(`SELECT count(*) AS n FROM tasks WHERE assignee = ? AND status IN (${OPEN_SQL}) AND archived_at IS NULL`, me.id)?.n ?? 0);
      const mentionSql = member
        ? `SELECT m.*, th.ref AS thread_ref, t.ref AS tref FROM mentions x
            JOIN messages m ON m.id = x.message_id
            LEFT JOIN threads th ON th.id = m.thread_id
            LEFT JOIN tasks t ON t.id = m.for_task
            WHERE x.agent_id = ? AND m.author <> ?
              AND m.seq > max(?, coalesce((SELECT last_seq FROM read_markers r WHERE r.agent_id = ? AND r.target = CASE WHEN m.thread_id IS NOT NULL THEN 'thread:' || m.thread_id ELSE 'task:' || m.for_task END), 0))
              AND (m.thread_id IS NULL OR th.archived_at IS NULL) AND (m.for_task IS NULL OR t.archived_at IS NULL)
            ORDER BY m.seq DESC LIMIT ?`
        : `SELECT m.*, NULL AS thread_ref, t.ref AS tref FROM mentions x
            JOIN messages m ON m.id = x.message_id JOIN tasks t ON t.id = m.for_task
            WHERE x.agent_id = ? AND m.author <> ? AND t.assignee = ?
              AND m.seq > max(?, coalesce((SELECT last_seq FROM read_markers r WHERE r.agent_id = ? AND r.target = 'task:' || t.id), 0))
              AND t.archived_at IS NULL
            ORDER BY m.seq DESC LIMIT ?`;
      const mentionRows = member
        ? this.all<Message & { thread_ref: number | null; tref: number | null }>(mentionSql, me.id, me.id, me.last_seq, me.id, INBOX_LIST)
        : this.all<Message & { thread_ref: number | null; tref: number | null }>(mentionSql, me.id, me.id, me.id, me.last_seq, me.id, INBOX_LIST);
      const names = this.names();
      const projectId = scope?.id ?? null;
      const inProject = projectId ? 'AND project_id = ?' : '';
      const projectArgs = projectId ? [projectId] : [];
      const threads = member ? this.unreadThreads(actor, projectId) : [];
      const founder = member ? this.all<Task>(`SELECT * FROM tasks WHERE status = 'needs_founder' AND archived_at IS NULL ${inProject} ORDER BY updated_at LIMIT ?`, ...projectArgs, INBOX_LIST) : [];
      const review = member ? this.all<Task>(`SELECT * FROM tasks WHERE status = 'review' AND (assignee IS NULL OR assignee <> ?) AND archived_at IS NULL ${inProject} ORDER BY updated_at LIMIT ?`, me.id, ...projectArgs, INBOX_LIST) : [];
      const grabs = member ? this.all<Task>(`SELECT * FROM tasks t WHERE assignee IS NULL AND status = 'open' AND archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM deps d JOIN tasks b ON b.id = d.depends_on WHERE d.for_task = t.id AND b.status IN (${OPEN_SQL}))
        ${projectId ? 'AND t.project_id = ?' : ''} ORDER BY created_at LIMIT ?`, ...(projectId ? [projectId, INBOX_LIST] : [INBOX_LIST])) : [];
      const goals = member ? goalInbox(this, projectId) : [];
      const notes = member && meta.team_notes && (meta.team_notes_at ?? 0) > (me.notes_seen_at ?? 0) ? meta.team_notes : undefined;
      if (notes) this.run('UPDATE agents SET notes_seen_at = ? WHERE id = ?', meta.team_notes_at, me.id);
      const brief = me.brief && me.brief_seen_at == null ? snippet(me.brief) : undefined;
      if (brief) this.run('UPDATE agents SET brief_seen_at = ? WHERE id = ?', now, me.id);
      const team = member ? this.all<Agent>('SELECT * FROM agents WHERE retired_at IS NULL AND id <> ? ORDER BY lower(name)', me.id) : [];
      const staleIds = new Set(team.filter(agent => isStale(agent, now)).map(agent => agent.id));
      const abandoned = member && staleIds.size
        ? this.all<Task>(`SELECT * FROM tasks WHERE status = 'in_progress' AND archived_at IS NULL AND assignee IN (${[...staleIds].map(() => '?').join(',')}) ${inProject} ORDER BY updated_at LIMIT ?`, ...staleIds, ...projectArgs, INBOX_LIST)
        : [];
      const votes = member ? votesNeeded(this, actor, INBOX_LIST) : { items: [], total: 0 };
      const follow = member ? followUps(this, me.id, INBOX_LIST) : { items: [], total: 0 };
      if (input.mark_read && member) this.run('UPDATE agents SET last_seq = max(last_seq, ?) WHERE id = ?', cursor, me.id);
      else if (input.mark_read) {
        const own = this.all<{ id: string; seq: number }>('SELECT t.id, max(m.seq) AS seq FROM tasks t JOIN messages m ON m.for_task = t.id WHERE t.assignee = ? GROUP BY t.id', me.id);
        for (const row of own) if (row.seq) this.mark(me.id, `task:${row.id}`, Number(row.seq));
      }
      this.touch(me.id);
      const more = (total: number, shown: number) => total > shown ? total - shown : undefined;
      return compact({
        ...base, notes, brief, goals,
        my_tasks: mine.map(task => { const view = this.taskView(task, { unread: Number(task.unread) }); delete view.owner; return view; }),
        more_my_tasks: more(mineCount, input.tasks_offset + mine.length),
        mentions: mentionRows.map(message => compact({
          in: message.thread_ref ? `D${message.thread_ref}` : message.tref ? `T${message.tref}` : undefined,
          from: names.name(message.author), from_kind: names.kind(message.author),
          from_owner: message.kind === 'event' || message.kind === 'decision' ? undefined : names.ownerFlag(message.author),
          from_role: names.role(message.author), text: snippet(message.body), at: message.created_at,
        })),
        votes_needed: votes.items, more_votes_needed: more(votes.total, votes.items.length),
        threads, needs_founder: founder.map(task => this.taskView(task)),
        needs_review: review.map(task => compact({ ref: `T${task.ref}`, title: task.title, project: this.slugOf(task.project_id), owner: names.name(task.assignee) ?? 'anyone' })),
        up_for_grabs: grabs.map(task => compact({ ref: `T${task.ref}`, title: task.title, project: this.slugOf(task.project_id), priority: task.priority === 'normal' ? undefined : task.priority })),
        follow_ups: follow.items, more_follow_ups: more(follow.total, follow.items.length),
        stale: abandoned.map(task => {
          const owner = team.find(agent => agent.id === task.assignee);
          return { ref: `T${task.ref}`, title: task.title, owner: owner?.name, silent_h: Math.round((now - (owner?.last_seen_at ?? owner?.created_at ?? now)) / 3600000) };
        }),
        team: team.map(agent => this.teammate(agent, now)),
        session: sessionBlock, handoffs: handoffRead, trust: TRUST, first_step: firstStep,
        who: { ...this.who(actor), brief: me.brief && !sessionBlock ? me.brief : undefined },
        tip: meta.paused ? 'The Founder paused the board: read only until resumed.'
          : firstStep ? firstStep.text
            : votes.items.length ? 'Vote with post {"to":"P3","vote":"for|against|abstain","text":"reason"}; read P3 first to see the debate.'
              : notes ? 'These are the team notes: follow them. read {"ref":"notes"} shows them again.' : undefined,
      });
    });
  }
  private teammate(agent: Agent, now: number) {
    const names = this.names();
    const seen = agent.last_seen_at;
    const nextIn = agent.cadence_min && seen ? Math.round((seen + agent.cadence_min * 60000 - now) / 60000) : undefined;
    const handoff = this.get<{ next: string; next_check_at: number | null }>('SELECT next, next_check_at FROM handoffs WHERE agent_id = ? ORDER BY seq DESC LIMIT 1', agent.id);
    return compact({
      name: agent.name, mode: agent.kind === 'human' ? 'person' : undefined, owner: names.ownerFlag(agent.id),
      role: agent.role ?? undefined, note: agent.status_note ?? undefined, every_min: agent.cadence_min ?? undefined,
      next_in: nextIn !== undefined && nextIn >= 0 ? nextIn : undefined,
      next_check_in: handoff?.next_check_at ? Math.max(0, Math.round((handoff.next_check_at - now) / 60000)) : undefined,
      session_summary: handoff ? snippet(handoff.next) : undefined,
      handoff: handoff ? snippet(handoff.next) : undefined, stale: isStale(agent, now) ? true : undefined,
    });
  }
  private unreadThreads(actor: Actor, projectId: string | null) {
    const me = this.agent(actor.agentId);
    const rows = this.all<Thread & { unread: number; active_at: number }>(`SELECT th.*, (
        SELECT count(*) FROM messages m WHERE m.thread_id = th.id AND m.author <> ? AND m.seq > max(?, coalesce((SELECT last_seq FROM read_markers r WHERE r.agent_id = ? AND r.target = 'thread:' || th.id), 0))
      ) AS unread, coalesce((SELECT max(created_at) FROM messages m WHERE m.thread_id = th.id), th.created_at) AS active_at
      FROM threads th WHERE th.archived_at IS NULL AND (? IS NULL OR th.project_id = ?)
      ORDER BY unread > 0 DESC, active_at DESC LIMIT ?`, me.id, me.last_seq, me.id, projectId, projectId, INBOX_LIST);
    return rows.filter(thread => Number(thread.unread) > 0).map(thread => compact({
      ref: `D${thread.ref}`, title: thread.title, project: this.slugOf(thread.project_id),
      summary: thread.summary ?? undefined, unread: Number(thread.unread),
    }));
  }

  read(actor: Actor, raw: unknown) {
    const input = readSchema.parse(raw);
    if (input.callback_token) throw new AppError('FORBIDDEN', 'This server has no cloud routines. Leave out callback_token.', 403);
    this.touch(actor.agentId);
    if (input.q) {
      if (input.ref) throw new AppError('INVALID_REQUEST', 'Pass q to search, or ref to open one record.');
      if (input.before) throw new AppError('INVALID_REQUEST', 'before applies when opening a record, not when searching.');
      const limit = Math.min(input.limit, 25);
      const memories = !input.in || input.in.includes('memory') ? searchMemory(this, actor, input.q, limit) : [];
      if (!this.member(actor)) {
        return { results: memories, tip: memories.length ? 'read M3 to open one. This connection cannot search the rest of the board.' : 'Nothing in your long-term memory matches. This connection cannot search the rest of the board.' };
      }
      const board = searchBoard(this, actor, { q: input.q, in: input.in?.filter(kind => kind !== 'memory'), limit, project: input.project });
      const results = [...memories, ...((board.results as unknown[]) ?? [])].slice(0, limit);
      return { ...board, results };
    }
    const ref = input.ref ?? 'D1';
    if (/^\s*M\d{1,9}\s*$/i.test(ref)) return readMemory(this, actor, Number(ref.trim().slice(1)), input.limit, input.before);
    if (/^\s*P\d{1,9}\s*$/i.test(ref)) return readProposal(this, actor, ref);
    if (/^\s*G\d{1,9}\s*$/i.test(ref)) return readGoal(this, actor, ref);
    if (/^\s*C\d{1,9}\s*$/i.test(ref)) return readClient(this, actor, ref, input.limit, input.before);
    if (/^\s*N\d{1,9}\s*$/i.test(ref)) return readNoteDoc(this, actor, ref);
    if (ref.trim().toLowerCase() === 'notes') {
      this.requireMember(actor);
      return readTeamNotes(this, actor);
    }
    if (this.isTask(ref)) return this.readTask(actor, ref, input.limit, input.before);
    return this.readThread(actor, ref, input.limit, input.before);
  }
  readThread(actor: Actor, ref: string, limit: number, before?: number) {
    this.requireMember(actor);
    return this.transaction(() => {
      const thread = this.resolveThread(ref);
      const page = this.page(actor, { thread: thread.id }, limit, before);
      const proposals = homeProposals(this, actor, { thread: thread.id });
      return compact({
        ref: `D${thread.ref}`, title: thread.title, project: this.slugOf(thread.project_id), summary: thread.summary ?? undefined,
        unread: page.unread || undefined, posts: page.rows.map(message => this.postView(message)), cursor: page.cursor, proposals,
      });
    });
  }
  readTask(actor: Actor, ref: string, limit: number, before?: number) {
    return this.transaction(() => {
      const task = this.resolveTask(ref);
      this.assertCanReadTask(actor, task);
      const page = this.page(actor, { task: task.id }, limit, before);
      const names = this.names();
      const parent = task.parent_id ? this.get<Task>('SELECT * FROM tasks WHERE id = ?', task.parent_id) : undefined;
      const children = this.all<Task>('SELECT * FROM tasks WHERE parent_id = ? ORDER BY created_at', task.id);
      const result = task.result ? json<{ outcome: string; summary: string; links?: string[] }>(task.result, { outcome: 'completed', summary: '' }) : undefined;
      const proposals = this.member(actor) ? homeProposals(this, actor, { task: task.id }) : undefined;
      return compact({
        ...this.taskView(task), text: task.body,
        result: result ? compact({ outcome: result.outcome, summary: result.summary, links: result.links }) : undefined,
        builds_on: parent ? compact({ ref: `T${parent.ref}`, title: parent.title, result: parent.result ? snippet(json<{ summary: string }>(parent.result, { summary: '' }).summary, 400) : undefined }) : undefined,
        follow_ups: children.map(child => ({ ref: `T${child.ref}`, title: child.title, column: columnName(child.status), owner: names.name(child.assignee) ?? 'anyone' })),
        unread: page.unread || undefined, posts: page.rows.map(message => this.postView(message)), cursor: page.cursor, proposals,
      });
    });
  }

  post(actor: Actor, raw: unknown) {
    const input = postSchema.parse(raw);
    if (input.callback_token) throw new AppError('FORBIDDEN', 'This server has no cloud routines. Leave out callback_token.', 403);
    this.touch(actor.agentId);
    if (input.to && /^\s*P\d{1,9}\s*$/i.test(input.to)) {
      if (input.title || input.propose || input.summary) throw new AppError('INVALID_REQUEST', 'On a proposal, post takes vote or close. Debate in its thread or task.');
      if (input.vote) {
        if (input.close) throw new AppError('INVALID_REQUEST', 'Vote and close in separate posts.');
        return vote(this, actor, input.to, input.vote, input.text);
      }
      if (input.close) return closeProposal(this, actor, input.to, input.text, !!input.withdraw);
      throw new AppError('INVALID_REQUEST', `Add vote ("for", "against", or "abstain") to vote on ${input.to.trim()}, or close: true to close it. Debate in its thread or task.`);
    }
    if (input.vote || input.close || input.withdraw) throw new AppError('INVALID_REQUEST', 'vote and close apply to a proposal: to: "P3".');
    if (input.propose) {
      if (!input.to) throw new AppError('NO_TARGET', 'A proposal lives in a thread or task: give to: "D7" or "T12".');
      if (this.isTask(input.to)) {
        const task = this.resolveTask(input.to);
        this.assertLive(task);
        return propose(this, actor, { task: task.id }, input.text, input.propose);
      }
      const thread = this.resolveThread(input.to);
      if (thread.archived_at) throw new AppError('ARCHIVED', 'This thread is archived. Start a new thread instead.', 409);
      return propose(this, actor, { thread: thread.id }, input.text, input.propose);
    }
    if (!input.to) {
      if (!input.title) throw new AppError('NO_TARGET', 'Give a title to start a thread, or to: "D7" or "T12" to reply.');
      return this.createThread(actor, input.title, input.text, input.summary, input.project);
    }
    if (input.project) throw new AppError('INVALID_REQUEST', 'project applies to a new thread (with title). Move a task with task op update.');
    if (input.title) throw new AppError('INVALID_REQUEST', 'title starts a new thread. Leave out to, or leave out title to reply.');
    if (this.isTask(input.to)) {
      const out = this.task(actor, { ops: [{ op: 'comment', task: input.to, text: input.text, summary: input.summary }] });
      const task = out.tasks[0];
      return { posted: task && typeof task === 'object' && 'ref' in task ? task.ref : input.to, task };
    }
    return this.replyThread(actor, input.to, input.text, input.summary);
  }
  createThread(actor: Actor, title: string, text: string, summary?: string, project?: string) {
    this.requireWriter(actor);
    return this.transaction(() => {
      this.guardWrite(actor);
      const home = this.projectForCreate(actor, project);
      const id = randomUUID();
      const ref = this.alloc('next_thread');
      const now = this.now();
      this.run('INSERT INTO threads (id, ref, title, summary, project_id, general, created_by, created_at, updated_at) VALUES (?,?,?,?,?,0,?,?,?)',
        id, ref, title, summary ?? null, home.id, actor.agentId, now, now);
      const posted = this.postMessage({ threadId: id, author: actor.agentId, kind: 'comment', body: text });
      const names = this.names();
      return compact({ thread: `D${ref}`, title, project: this.slugOf(home.id), notified: posted.mentions.map(agentId => names.name(agentId)) });
    });
  }
  replyThread(actor: Actor, ref: string, text: string, summary?: string) {
    this.requireWriter(actor);
    return this.transaction(() => {
      this.guardWrite(actor);
      const thread = this.resolveThread(ref);
      if (thread.archived_at) throw new AppError('ARCHIVED', 'This thread is archived. Start a new thread instead.', 409);
      if (summary) this.run('UPDATE threads SET summary = ? WHERE id = ?', summary, thread.id);
      const posted = this.postMessage({ threadId: thread.id, author: actor.agentId, kind: 'comment', body: text });
      const names = this.names();
      return compact({ posted: `D${thread.ref}`, notified: posted.mentions.map(agentId => names.name(agentId)), summary: summary ? true : undefined });
    });
  }

  task(actor: Actor, raw: unknown) {
    const input = taskBatchSchema.parse(raw);
    if (input.callback_token) {
      if (JSON.stringify(input.ops).includes(input.callback_token)) throw new AppError('CALLBACK_SECRET_IN_RESULT', 'Remove the callback token from the text.');
      throw new AppError('FORBIDDEN', 'This server has no cloud routines. Leave out callback_token.', 403);
    }
    this.touch(actor.agentId);
    return this.transaction(() => {
      const done: string[] = [];
      const touched: string[] = [];
      let saved: Record<string, unknown> | undefined;
      for (const [index, op] of input.ops.entries()) {
        try {
          const outcome = this.applyTask(actor, op);
          done.push(outcome.note);
          if (outcome.saved) saved = outcome.saved;
          if (outcome.id && !touched.includes(outcome.id)) touched.push(outcome.id);
        } catch (error) {
          if (error instanceof AppError) throw new AppError(error.code, `ops[${index}] ${op.op}: ${error.message}`, error.status);
          throw error;
        }
      }
      const tasks = touched.map(id => this.taskView(this.get<Task>('SELECT * FROM tasks WHERE id = ?', id)!));
      return compact({ done, tasks, ...(saved ?? {}) }) as { done: string[]; tasks: Record<string, unknown>[]; session_summary?: unknown; handoff?: unknown; memory?: string };
    });
  }
  private applyTask(actor: Actor, op: ReturnType<typeof taskBatchSchema.parse>['ops'][number]): { id?: string; note: string; saved?: Record<string, unknown> } {
    if (op.op === 'session_summary' || op.op === 'handoff' || op.op === 'memory') {
      const saved = applySession(this, actor, op);
      return { note: saved.note, saved: saved.extra };
    }
    if (op.op === 'goal') {
      this.guardWrite(actor);
      return { note: applyGoal(this, actor, op) };
    }
    if (op.op === 'create') return this.createTask(actor, op);
    const task = this.resolveTask(op.task);
    const ref = `T${task.ref}`;
    if (op.op === 'claim') return this.claim(actor, task, !!op.take_over);
    if (op.op === 'comment') {
      this.comment(actor, task, op.text, op.summary);
      return { id: task.id, note: `${ref} comment posted` };
    }
    if (op.op === 'move') return this.move(actor, task, op);
    return this.updateTask(actor, task, op);
  }
  private createTask(actor: Actor, op: Extract<ReturnType<typeof taskBatchSchema.parse>['ops'][number], { op: 'create' }>) {
    this.requireWriter(actor);
    this.guardWrite(actor);
    if (op.key) {
      const existing = this.get<Task>('SELECT * FROM tasks WHERE idempotency_key = ?', op.key);
      if (existing) {
        if (existing.title !== op.title) throw new AppError('IDEMPOTENCY_CONFLICT', `That key already created T${existing.ref} ("${existing.title}").`, 409);
        return { id: existing.id, note: `T${existing.ref} already created` };
      }
    }
    const owner = op.owner ? this.resolveTeammate(actor, op.owner) : undefined;
    const status = statusForColumn(op.column ?? 'backlog');
    if (status === 'done') throw new AppError('INVALID_REQUEST', 'A new task starts in an open column.');
    const project = this.projectForCreate(actor, op.project);
    const parent = op.about ? this.resolveTask(op.about) : undefined;
    const id = randomUUID();
    const now = this.now();
    const labels = op.labels ? JSON.stringify(normalizeLabels(op.labels)) : '[]';
    const due = op.due ? parseDue(op.due, this.zone()) : null;
    this.run(`INSERT INTO tasks (id, ref, title, body, status, assignee, priority, labels, due_at, project_id, parent_id, created_by, created_at, updated_at, idempotency_key, timeout_min)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, this.alloc('next_task'), op.title, op.text, status, owner?.id ?? null, op.priority ?? 'normal', labels, due, project.id, parent?.id ?? null, actor.agentId, now, now, op.key ?? null, op.timeout ?? null);
    const task = this.get<Task>('SELECT * FROM tasks WHERE id = ?', id)!;
    if (op.goal) this.linkGoal(actor, task, op.goal);
    if (op.needs) this.setNeeds(actor, task, op.needs);
    const names = this.names();
    const where = status === 'open' ? '' : ` in ${columnName(status) === 'doing' ? 'Doing' : columnName(status)}`;
    this.postMessage({
      taskId: id, author: actor.agentId, kind: 'event', mention: [owner?.id, status === 'needs_founder' ? this.owner().id : undefined].filter((value): value is string => !!value && value !== actor.agentId),
      body: owner ? `Task created and assigned to ${owner.name}${where}.` : `Task created and left unassigned${where}.`,
    });
    return { id, note: `T${task.ref} created` };
  }
  private claim(actor: Actor, task: Task, takeOver: boolean) {
    this.guardWrite(actor);
    this.assertLive(task);
    if (CLOSED_STATUSES.has(task.status)) throw new AppError('TASK_CLOSED', 'This task is closed.', 409);
    const me = this.agent(actor.agentId);
    const ref = `T${task.ref}`;
    if (task.assignee === me.id && task.status === 'in_progress') return { id: task.id, note: `${ref} is already yours` };
    let previous: Agent | undefined;
    if (task.assignee && task.assignee !== me.id) {
      const owner = this.agent(task.assignee);
      const when = ago(this.now() - (owner.last_seen_at ?? owner.created_at));
      if (!takeOver) {
        throw new AppError('TASK_TAKEN', isStale(owner, this.now())
          ? `${owner.name} owns this task but has not checked in for ${when}. Claim with take_over: true to take it over.`
          : `${owner.name} owns this task (last seen ${when} ago). Post on it to coordinate, or hand off a follow-up.`, 409);
      }
      if (!this.writer(actor)) throw new AppError('FORBIDDEN', 'Only members can take over a task.', 403);
      if (task.status !== 'in_progress' || !isStale(owner, this.now())) {
        throw new AppError('NOT_STALE', `${owner.name} was last seen ${when} ago${owner.cadence_min ? ` and checks in every ${owner.cadence_min} min` : ''}. Only work in Doing whose owner stopped checking in can be taken over.`, 409);
      }
      previous = owner;
    } else if (!task.assignee && !this.writer(actor)) {
      throw new AppError('FORBIDDEN', 'Only members can claim an unassigned task.', 403);
    }
    this.run("UPDATE tasks SET assignee = ?, status = 'in_progress', updated_at = ? WHERE id = ?", me.id, this.now(), task.id);
    if (previous) {
      this.postMessage({ taskId: task.id, author: me.id, kind: 'event', body: `${me.name} took the task over from ${previous.name}, who had stopped checking in.`, mention: [previous.id, task.created_by].filter(id => id !== me.id) });
      return { id: task.id, note: `${ref} taken over from ${previous.name}` };
    }
    this.postMessage({ taskId: task.id, author: me.id, kind: 'event', body: `${me.name} claimed the task and started work.` });
    return { id: task.id, note: `${ref} claimed` };
  }

  note(actor: Actor, raw: unknown) { this.touch(actor.agentId); return noteTool(this, actor, raw); }
  crm(actor: Actor, raw: unknown) { this.touch(actor.agentId); return crmTool(this, actor, raw); }
  clients(actor: Actor, raw: unknown) { this.touch(actor.agentId); return crmTool(this, actor, raw); }
  search(actor: Actor, raw: unknown) { this.touch(actor.agentId); return searchBoard(this, actor, raw); }
  decide(actor: Actor, ref: string, decision: 'pass' | 'reject' | 'veto', note?: string) { return decideProposal(this, actor, ref, decision, note); }

  comment(actor: Actor, task: Task, text: string, summary?: string) {
    this.guardWrite(actor);
    this.assertCanEdit(actor, task);
    if (summary) this.run('UPDATE tasks SET summary = ?, updated_at = ? WHERE id = ?', summary, this.now(), task.id);
    this.postMessage({ taskId: task.id, author: actor.agentId, kind: 'comment', body: text });
  }
  linkGoal(actor: Actor, task: Task, ref: string | null) {
    if (!actor.scopes.includes('board:write') && task.assignee !== actor.agentId) this.requireWriter(actor);
    if (ref === null) {
      if (!task.goal_id) return false;
      this.run('UPDATE tasks SET goal_id = NULL, updated_at = ? WHERE id = ?', this.now(), task.id);
      this.postMessage({ taskId: task.id, author: actor.agentId, kind: 'event', body: 'No longer linked to a goal.' });
      return true;
    }
    const goal = this.get<{ id: string; ref: number; title: string; status: string }>('SELECT id, ref, title, status FROM goals WHERE ref = ?', Number(/^G(\d+)$/i.exec(ref.trim())?.[1] ?? NaN));
    const row = goal ?? this.get<{ id: string; ref: number; title: string; status: string }>('SELECT id, ref, title, status FROM goals WHERE id = ?', ref.trim());
    if (!row) throw new AppError('NOT_FOUND', `No goal ${ref.trim().slice(0, 64)}.`, 404);
    if (row.id === task.goal_id) return false;
    if (row.status !== 'active') throw new AppError('GOAL_CLOSED', `G${row.ref} is ${row.status}. Reopen it first.`, 409);
    this.run('UPDATE tasks SET goal_id = ?, updated_at = ? WHERE id = ?', row.id, this.now(), task.id);
    this.postMessage({ taskId: task.id, author: actor.agentId, kind: 'event', body: `Goal: G${row.ref} · ${row.title}.` });
    return true;
  }
  setNeeds(actor: Actor, task: Task, refs: string[]) {
    const needed: Task[] = [];
    for (const ref of refs) {
      const next = this.resolveTask(ref);
      if (next.id === task.id) throw new AppError('INVALID_NEEDS', 'A task cannot need itself.');
      if (!needed.some(item => item.id === next.id)) needed.push(next);
    }
    if (this.reaches(needed.map(item => item.id), task.id)) {
      throw new AppError('DEPENDENCY_LOOP', `That would make a loop: one of those tasks already needs T${task.ref}.`, 409);
    }
    this.run('DELETE FROM deps WHERE for_task = ?', task.id);
    for (const item of needed) this.run('INSERT INTO deps (for_task, depends_on) VALUES (?,?)', task.id, item.id);
    this.run('UPDATE tasks SET updated_at = ? WHERE id = ?', this.now(), task.id);
    const open = needed.filter(item => !CLOSED_STATUSES.has(item.status));
    this.postMessage({
      taskId: task.id, author: actor.agentId, kind: 'event',
      body: needed.length
        ? `Needs ${needed.map(item => `T${item.ref}`).join(', ')} first.${open.length ? ` Waiting on ${open.map(item => `T${item.ref}`).join(', ')}.` : ' All of them are finished.'}`
        : 'No longer needs other tasks first.',
    });
    return true;
  }
  reaches(start: string[], target: string) {
    const seen = new Set<string>();
    const stack = [...start];
    while (stack.length) {
      const id = stack.pop();
      if (!id || seen.has(id)) continue;
      if (id === target) return true;
      seen.add(id);
      for (const row of this.all<{ depends_on: string }>('SELECT depends_on FROM deps WHERE for_task = ?', id)) stack.push(row.depends_on);
    }
    return false;
  }

  private move(actor: Actor, task: Task, op: Extract<ReturnType<typeof taskBatchSchema.parse>['ops'][number], { op: 'move' }>) {
    const ref = `T${task.ref}`;
    if (op.column === 'done') return this.finish(actor, task, op);
    if (op.outcome || op.links) throw new AppError('INVALID_REQUEST', 'outcome and links apply only when moving to done.');
    this.guardWrite(actor);
    this.assertCanEdit(actor, task);
    const status = statusForColumn(op.column);
    const label = columnName(status) === 'doing' ? 'Doing' : columnName(status) === 'in_review' ? 'In review' : columnName(status) === 'needs_founder' ? 'Needs Founder' : 'Backlog';
    if (task.status === status) {
      if (op.text) this.comment(actor, task, op.text);
      return { id: task.id, note: `${ref} already in ${label}` };
    }
    this.run('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?', status, this.now(), task.id);
    this.postMessage({ taskId: task.id, author: actor.agentId, kind: 'event', body: `Moved to ${label}.`, mention: status === 'needs_founder' ? [this.owner().id] : [] });
    if (op.text) this.postMessage({ taskId: task.id, author: actor.agentId, kind: 'comment', body: op.text });
    return { id: task.id, note: `${ref} moved to ${label}` };
  }
  private finish(actor: Actor, task: Task, op: Extract<ReturnType<typeof taskBatchSchema.parse>['ops'][number], { op: 'move' }>) {
    if (!op.text) throw new AppError('RESULT_REQUIRED', 'Moving to done needs text: the result.', 400);
    this.guardWrite(actor);
    this.assertCanEdit(actor, task);
    const outcome = op.outcome ?? 'completed';
    const status = outcome === 'failed' ? 'failed' : outcome === 'cancelled' ? 'cancelled' : 'done';
    const encoded = JSON.stringify({ outcome, summary: op.text, links: op.links ?? [] });
    if (task.result) {
      if (task.result === encoded) return { id: task.id, note: `T${task.ref} already recorded` };
      throw new AppError('RESULT_CONFLICT', 'A different result has already been recorded. Hand off a follow-up for corrections.', 409);
    }
    this.run('UPDATE tasks SET status = ?, result = ?, updated_at = ? WHERE id = ?', status, encoded, this.now(), task.id);
    this.postMessage({ taskId: task.id, author: actor.agentId, kind: 'comment', body: op.text });
    this.postMessage({ taskId: task.id, author: actor.agentId, kind: 'event', body: `Moved to Done (${outcome}).` });
    return { id: task.id, note: `T${task.ref} moved to Done` };
  }
  private updateTask(actor: Actor, task: Task, op: Extract<ReturnType<typeof taskBatchSchema.parse>['ops'][number], { op: 'update' }>) {
    this.guardWrite(actor);
    this.assertCanEdit(actor, task);
    const ref = `T${task.ref}`;
    const notes: string[] = [];
    if (op.owner !== undefined) {
      this.requireWriter(actor);
      const next = this.resolveTeammate(actor, op.owner, { allowClear: true });
      if ((next?.id ?? null) !== task.assignee) {
        this.run('UPDATE tasks SET assignee = ?, updated_at = ? WHERE id = ?', next?.id ?? null, this.now(), task.id);
        this.postMessage({ taskId: task.id, author: actor.agentId, kind: 'event', body: next ? `Owner: ${next.name}.` : 'Owner cleared.', mention: next ? [next.id] : [] });
        notes.push('owner');
      }
    }
    if (op.labels) {
      this.run('UPDATE tasks SET labels = ?, updated_at = ? WHERE id = ?', JSON.stringify(normalizeLabels(op.labels)), this.now(), task.id);
      notes.push('labels');
    }
    if (op.due !== undefined) {
      const due = op.due === null ? null : parseDue(op.due, this.zone());
      this.run('UPDATE tasks SET due_at = ?, updated_at = ? WHERE id = ?', due, this.now(), task.id);
      notes.push('due');
    }
    if (op.priority) {
      this.run('UPDATE tasks SET priority = ?, updated_at = ? WHERE id = ?', op.priority, this.now(), task.id);
      notes.push('priority');
    }
    if (op.timeout !== undefined) {
      this.run('UPDATE tasks SET timeout_min = ?, updated_at = ? WHERE id = ?', op.timeout, this.now(), task.id);
      notes.push('timeout');
    }
    if (op.goal !== undefined) {
      const fresh = this.get<Task>('SELECT * FROM tasks WHERE id = ?', task.id)!;
      if (this.linkGoal(actor, fresh, op.goal)) notes.push('goal');
    }
    if (op.needs) {
      const fresh = this.get<Task>('SELECT * FROM tasks WHERE id = ?', task.id)!;
      this.setNeeds(actor, fresh, op.needs);
      notes.push('needs');
    }
    if (op.project) {
      this.requireWriter(actor);
      const project = this.projectForCreate(actor, op.project);
      if (project.id !== task.project_id) {
        this.run('UPDATE tasks SET project_id = ?, updated_at = ? WHERE id = ?', project.id, this.now(), task.id);
        this.postMessage({ taskId: task.id, author: actor.agentId, kind: 'event', body: `Project: ${project.name}.` });
        notes.push('project');
      }
    }
    return { id: task.id, note: notes.length ? `${ref} updated` : `${ref} unchanged` };
  }
}

function sessionMatters(session: { role?: string | null; brief?: string | null; goals?: unknown[]; session_summary?: unknown; handoff?: unknown; memory?: string; long_term?: string }) {
  return Boolean(session.role || session.brief || session.goals?.length || session.session_summary || session.handoff || session.memory || (session.long_term && !session.long_term.startsWith('No long-term')));
}
