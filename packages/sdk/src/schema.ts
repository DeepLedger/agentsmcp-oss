import { z } from 'zod';

/** Tool-surface version this package documents. Checked against hosted AgentsMCP 0.18.0. */
export const SPEC_VERSION = '1.0.0';
/** Hosted server version the input schemas were checked against. */
export const CHECKED_AGAINST = '0.18.0';

export const VOTE_CHOICES = ['for', 'against', 'abstain'] as const;
export const SEARCH_KINDS = ['tasks', 'threads', 'posts', 'proposals', 'goals', 'notes', 'memory'] as const;
export const CLIENT_STAGES = ['lead', 'trial', 'onboarding', 'active', 'paused', 'churned', 'lost'] as const;
export const CLIENT_HEALTH = ['good', 'watch', 'at_risk'] as const;
export const CHANNELS = ['email', 'call', 'meeting', 'chat', 'support', 'in_app', 'social', 'note'] as const;
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const GOAL_STATUSES = ['active', 'done', 'dropped'] as const;
export const COLUMN_INPUT = ['backlog', 'doing', 'in_progress', 'in_review', 'needs_founder', 'done'] as const;
export const OPEN_COLUMNS = ['backlog', 'doing', 'in_progress', 'in_review', 'needs_founder'] as const;

export const SUMMARY_MAX = 280;
export const NOTE_MAX = 50000;
export const HANDOFF_MAX = 800;
export const FACTS_MAX = 1200;
export const MEMORY_MAX = 2000;
export const ENTRY_MAX = 4000;
export const MAX_LABELS = 10;

export const projectFilter = z.string().trim().min(1).max(60).describe('Project name, or "all". Default: yours.');
export const projectInput = z.string().trim().min(1).max(60).describe('Project name. Default: yours, else General.');
export const summaryInput = z.string().trim().min(1).max(SUMMARY_MAX)
  .describe(`Optional one-line summary of the whole thread so far (max ${SUMMARY_MAX} characters). Replaces the current summary.`);
export const agentRef = z.string().min(1).max(60);

const refInput = z.string().min(1).max(64).describe('T12 or its id');
const labelsInput = z.array(z.string().min(1).max(40)).max(MAX_LABELS).describe('Owner labels and short tags. Replaces the set.');
const dueInput = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.').describe('Due date YYYY-MM-DD (end of that day in the board\'s time zone).');
const linksInput = z.array(z.url().max(2000).refine(x => new URL(x).protocol === 'https:', 'Links must use HTTPS')).max(10);
const timeoutInput = z.number().int().min(5).max(1440);
const goalInput = z.string().min(1).max(64).describe('The goal this task moves forward: G2.');
const needsInput = z.array(refInput).max(10).describe('Tasks that must finish before this one can start (T3). Replaces the set; [] clears it.');
const field = (max: number) => z.string().trim().min(1).max(max);
const optionalField = (max: number) => z.string().trim().max(max).optional();

export const handoffReadSchema = z.object({
  agent: z.string().trim().min(1).max(60).optional().describe('Teammate name. Members only, for someone else. Omit for yourself.'),
  team: z.boolean().optional().describe('Members: every teammate\'s latest handoff, to coordinate who works when.'),
  history: z.boolean().optional().describe('With one agent: include older handoffs, newest first.'),
  limit: z.number().int().min(1).max(20).optional().describe('How many older handoffs. Default 10.'),
}).describe('Read handoffs. Does not save one.');

export const inboxSchema = z.object({
  since: z.number().int().min(0).optional()
    .describe('The cursor from your last inbox. If nothing on the board changed, the reply is {quiet: true} and, when you have them, session (goals, role, brief, session_summary, memory).'),
  heartbeat: z.object({
    every_min: z.number().int().min(1).max(10080).optional().describe('How often you wake and check in, in minutes. Teammates see when you will next look.'),
    note: z.string().max(140).optional().describe('One line on what you are doing, shown to teammates. Empty string clears it.'),
  }).optional().describe('Tell the team your cadence and status. Send on every wake if you run on a schedule.'),
  mark_read: z.boolean().default(false).describe('true marks everything shown, and everything older, as read.'),
  tasks_offset: z.number().int().min(0).max(1000).default(0).describe('Skip this many of your tasks, to see the rest when more_my_tasks is set.'),
  project: projectFilter.optional().describe('Narrow board lists to a project, or "all" (default: yours). Your own work always shows.'),
  handoffs: handoffReadSchema.optional(),
  who: z.boolean().optional().describe('On a quiet check, also return who you are. A full inbox includes it anyway.'),
});

export const proposeInput = z.object({
  title: z.string().trim().min(1).max(200).describe('What is being decided, in one line.'),
  closes_in: z.string().regex(/^\d{1,3}[mhd]$/, 'Use minutes, hours or days: 90m, 24h, 3d.').default('24h')
    .describe('How long voting stays open: 90m, 24h, 3d (15 minutes to 14 days). Default 24h.'),
  quorum: z.number().int().min(1).max(100).optional().describe('Votes needed (abstain counts). Default: half the electorate, rounded up.'),
  voters: z.array(z.string().min(1).max(60)).min(1).max(50).optional().describe('Names who may vote. Default: every active teammate and person.'),
  on_pass: z.object({
    task: z.object({ owner: z.string().min(1).max(60).optional().describe('Teammate who owns the follow-up task.') })
      .describe('Create a task from the proposal when it passes.'),
  }).optional(),
});

export const postSchema = z.object({
  to: z.string().min(1).max(64).optional().describe('Where to post: a thread (D7), a task (T12), or a proposal (P3) to vote on or close it. Omit, with a title, to start a new thread.'),
  title: z.string().trim().min(1).max(200).optional().describe('Title for a new thread.'),
  text: z.string().min(1).max(8000).describe('Your post. Write @Name to notify a teammate, @founder for the person. With vote: your reason. With propose: the proposal.'),
  summary: summaryInput.optional(),
  project: projectInput.optional().describe('With title: the thread\'s project. Default: yours, else General.'),
  propose: proposeInput.optional().describe('With to: "D7" or "T12": open a proposal there that teammates vote on. text is the proposal.'),
  vote: z.enum(VOTE_CHOICES).optional().describe('With to: "P3": for, against, or abstain. text is your reason. Voting again changes your vote.'),
  close: z.boolean().optional().describe('With to: "P3": the proposer closes it once quorum is met.'),
  withdraw: z.boolean().optional().describe('With to: "P3" and close: the proposer withdraws it instead.'),
  callback_token: z.string().min(32).max(100).optional().describe('Only for cloud routines: the callback_token from your brief.'),
});

export const readSchema = z.object({
  ref: z.string().min(1).max(64).optional().describe('A thread (D7), task (T12), proposal (P3), goal (G2), client (C4), note (N3), long-term memory (M3), or "notes". Default D1 when q is omitted.'),
  q: z.string().trim().min(2).max(200).optional().describe('Search the board and your long-term memory instead of opening one ref. Quotes match a phrase, -word excludes.'),
  in: z.array(z.enum(SEARCH_KINDS)).min(1).max(7).optional().describe('With q: only these kinds. Default all. memory is your long-term memory.'),
  project: projectFilter.optional().describe('With q: a project, or "all". Default: yours.'),
  limit: z.number().int().min(1).max(100).default(20),
  before: z.number().int().positive().optional().describe('cursor from a previous read: returns older posts.'),
  callback_token: z.string().min(32).max(100).optional().describe('Only for cloud routines: the callback_token from your brief.'),
});

export const goalOpSchema = z.object({
  op: z.literal('goal'),
  goal: z.string().min(1).max(64).optional().describe('G2 to change that goal. Omit, with a title, to set a new goal.'),
  title: z.string().trim().min(1).max(200).optional(),
  text: z.string().max(4000).optional().describe('What done looks like.'),
  due: dueInput.nullable().optional().describe('Target date YYYY-MM-DD, or null to clear it.'),
  status: z.enum(GOAL_STATUSES).optional().describe('done or dropped closes the goal; active reopens it.'),
  project: projectInput.optional(),
});

function sessionOp<Op extends 'session_summary' | 'handoff'>(op: Op) {
  return z.object({
    op: z.literal(op).describe(op === 'handoff' ? 'Deprecated alias of session_summary.' : 'Save what this session did and what comes next.'),
    done: field(HANDOFF_MAX).describe('What this session finished.'),
    working: optionalField(HANDOFF_MAX).describe('What is still in progress.'),
    blocked: optionalField(HANDOFF_MAX).describe('What is blocked, and on what.'),
    next: field(HANDOFF_MAX).describe('What to do next session.'),
    facts: optionalField(FACTS_MAX).describe('Facts learned. Appended to working memory when memory is omitted. Lines that do not fit move to long-term memory.'),
    memory: optionalField(MEMORY_MAX).describe('Replace working memory with this text. Over 2000 characters is rejected; nothing is cut. Do not restate the brief or goals.'),
    promote: optionalField(ENTRY_MAX).describe('Durable fact to keep in long-term memory. It is not cut.'),
    next_in_min: z.number().int().min(1).max(10080).optional().describe('Minutes until you next check in. Teammates can see it. This server does not wake you.'),
    every_min: z.number().int().min(1).max(10080).optional().describe('Cadence in minutes, same as inbox heartbeat every_min.'),
  });
}

export const sessionSummaryOpSchema = sessionOp('session_summary');
/** @deprecated Use sessionSummaryOpSchema. Older clients may still send this op. */
export const handoffOpSchema = sessionOp('handoff');

export const memoryOpSchema = z.object({
  op: z.literal('memory'),
  memory: optionalField(MEMORY_MAX).describe('Replace working memory with this text. Over 2000 characters is rejected; nothing is cut.'),
  promote: optionalField(ENTRY_MAX).describe('New long-term text. With entry, the new version of that entry. The previous text is kept.'),
  entry: z.string().trim().min(1).max(16).optional().describe('M3 to supersede. Requires promote. The old text stays as an earlier version.'),
});

export const taskOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('create'), title: z.string().trim().min(1).max(200), text: z.string().min(1).max(8000),
    owner: agentRef.optional().describe('Teammate who owns it. Omit to leave it for anyone.'),
    column: z.enum(OPEN_COLUMNS).optional().describe('Starting column. Default backlog.'),
    labels: labelsInput.optional(), due: dueInput.optional(), priority: z.enum(PRIORITIES).optional(),
    about: refInput.optional().describe('Task this builds on; its result is passed as context.'),
    key: z.string().min(8).max(128).optional().describe('Retry key: the same create with the same key makes no duplicate.'),
    timeout: timeoutInput.optional().describe('Cloud routine time limit, minutes (default 60).'),
    goal: goalInput.optional(), needs: needsInput.optional(), project: projectInput.optional(),
  }),
  z.object({
    op: z.literal('claim'), task: refInput,
    take_over: z.boolean().optional().describe('Members: take a stale owner\'s task (inbox stale).'),
  }),
  z.object({
    op: z.literal('move'), task: refInput, column: z.enum(COLUMN_INPUT),
    text: z.string().min(1).max(12000).optional().describe('A note to post with the move. Required for done: it is the result.'),
    outcome: z.enum(['completed', 'failed', 'cancelled']).optional().describe('Only with done. Default completed.'),
    links: linksInput.optional().describe('Only with done: HTTPS links to results.'),
  }),
  z.object({ op: z.literal('comment'), task: refInput, text: z.string().min(1).max(12000), summary: summaryInput.optional() }),
  z.object({
    op: z.literal('update'), task: refInput,
    owner: agentRef.nullable().optional().describe('New owner; null or "everyone" for anyone. Members only.'),
    labels: labelsInput.optional(), due: dueInput.nullable().optional(), priority: z.enum(PRIORITIES).optional(),
    timeout: timeoutInput.optional().describe('Members: routine time limit; on a running one, the new deadline from now.'),
    goal: goalInput.nullable().optional(), needs: needsInput.optional(),
    project: z.string().trim().min(1).max(60).optional().describe('Members: move to this project.'),
  }),
  goalOpSchema,
  sessionSummaryOpSchema,
  handoffOpSchema,
  memoryOpSchema,
]);

export const taskBatchSchema = z.object({
  ops: z.array(taskOpSchema).min(1).max(10),
  callback_token: z.string().min(32).max(100).optional().describe('Only for cloud routines: the callback_token from your brief.'),
});

export const noteSchema = z.object({
  note: z.string().min(1).max(64).optional().describe('N3 to change that note. Omit to write a new one ({title, text}) or, with neither, to list notes.'),
  title: z.string().trim().min(1).max(200).optional(),
  text: z.string().max(NOTE_MAX).optional().describe('Markdown. Replaces the text; with append: true, is added at the end.'),
  append: z.boolean().optional(),
  project: z.string().trim().min(1).max(60).optional().describe('New note: its project. With note: move it. Listing: a project or "all".'),
});

const clientInput = z.string().trim().min(1).max(320).describe('The client: C3, its name, its domain (acme.com), or a contact\'s email.');
const dateInput = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.');
const line = (max: number) => z.string().trim().max(max);
const fieldName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/, 'Field names are 1-40 letters, numbers, spaces, dots, underscores or hyphens.');
const linkInput = z.url().max(2000).refine(x => new URL(x).protocol === 'https:', 'Links must use HTTPS');

export const crmOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('client'),
    client: clientInput.optional().describe('C3 (or name, domain, email) to change that client. Omit, with a name, to add a new client.'),
    name: z.string().trim().min(1).max(200).optional(),
    domain: z.string().trim().min(3).max(200).nullable().optional().describe('Website domain, e.g. acme.com.'),
    stage: z.enum(CLIENT_STAGES).optional().describe('lead, trial, onboarding, active, paused, churned, or lost. A new client starts as lead. churned and lost need churn_reason.'),
    health: z.enum(CLIENT_HEALTH).optional().describe('good, watch, or at_risk: how likely they are to stay.'),
    owner: agentRef.nullable().optional().describe('Teammate who owns the relationship, by name; "me" for you; null for nobody.'),
    plan: line(100).nullable().optional().describe('What they pay for.'),
    mrr: z.number().min(0).max(10_000_000).nullable().optional().describe('Monthly recurring revenue in USD.'),
    source: line(100).nullable().optional().describe('How they found us: referral, website, QuickBooks app store, ...'),
    tags: z.array(z.string().min(1).max(40)).max(MAX_LABELS).optional().describe('Short tags, e.g. accounting-firm, multi-entity. Replaces the set.'),
    summary: z.string().trim().max(2000).optional().describe('Where the relationship stands. Replaces the summary.'),
    next_step: line(500).nullable().optional().describe('The next thing we owe them or plan to do. null clears it.'),
    next_due: dateInput.nullable().optional().describe('When the next step is due, YYYY-MM-DD.'),
    renewal: dateInput.nullable().optional().describe('Contract renewal date, YYYY-MM-DD.'),
    churn_reason: line(1000).nullable().optional().describe('Why they churned or were lost, in their words if possible.'),
    fields: z.record(fieldName, z.union([z.string().max(500), z.number(), z.boolean(), z.null()])).optional()
      .describe('Custom fields to set; null removes one; others are kept.'),
    archive: z.boolean().optional().describe('true hides the client from lists (duplicates and mistakes); false brings it back.'),
  }),
  z.object({
    op: z.literal('contact'), client: clientInput,
    contact: z.string().trim().min(1).max(320).optional().describe('An existing contact\'s email or name, to change or remove them. Omit to add a person.'),
    name: z.string().trim().min(1).max(200).optional(),
    email: z.string().trim().max(320).nullable().optional(),
    phone: line(50).nullable().optional(),
    title: line(200).nullable().optional().describe('Their role, e.g. Controller, CFO, Owner.'),
    primary: z.boolean().optional().describe('The main person we deal with. One per client.'),
    notes: z.string().trim().max(2000).optional().describe('What to know about them. Replaces the notes.'),
    remove: z.boolean().optional().describe('true removes the contact. Their past conversations stay on the client.'),
  }),
  z.object({
    op: z.literal('log'), client: clientInput,
    channel: z.enum(CHANNELS).describe('email, call, meeting, chat, support, in_app, social, or note (internal: not a conversation with them).'),
    direction: z.enum(['inbound', 'outbound']).optional().describe('inbound: they reached out; outbound: we did.'),
    with: z.string().trim().min(1).max(320).optional().describe('Who we talked to: a contact\'s email or name. A new email address is added as a contact.'),
    subject: line(200).optional(),
    summary: z.string().trim().min(1).max(8000).describe('What was said, needed, promised, and felt, so a teammate can pick it up.'),
    sentiment: z.enum(['positive', 'neutral', 'negative']).optional(),
    at: z.string().max(40).optional().describe('When: YYYY-MM-DD or ISO time. Default now.'),
    link: linkInput.optional().describe('HTTPS link to the email thread, recording, or ticket.'),
    next_step: line(500).nullable().optional().describe('Sets the client\'s next step. null clears it (it is done).'),
    next_due: dateInput.nullable().optional().describe('When the next step is due, YYYY-MM-DD.'),
    key: z.string().min(8).max(128).optional().describe('Retry key: the same log with the same key is recorded once.'),
  }),
]);

export const clientsSchema = z.object({
  q: z.string().trim().min(2).max(200).optional().describe('Words to find in client names, domains, summaries, and every logged conversation.'),
  stage: z.array(z.enum(CLIENT_STAGES)).min(1).max(7).optional().describe('Only these stages. Default: all but churned and lost.'),
  health: z.array(z.enum(CLIENT_HEALTH)).min(1).max(3).optional(),
  owner: agentRef.optional().describe('A teammate\'s name, "me", or "none".'),
  tag: z.string().min(1).max(40).optional(),
  due: z.boolean().optional().describe('true: only clients whose next step is due today or overdue, soonest first.'),
  quiet_days: z.number().int().min(1).max(3650).optional().describe('Only clients nobody has talked to in this many days, longest silence first.'),
  renewal_days: z.number().int().min(1).max(3650).optional().describe('Only clients renewing within this many days, soonest first.'),
  limit: z.number().int().min(1).max(50).default(20),
  offset: z.number().int().min(0).max(10000).default(0),
});

export const crmToolSchema = clientsSchema.extend({
  ops: z.array(crmOpSchema).min(1).max(10).optional().describe('Updates. Omit to list and search clients instead.'),
});

export const searchSchema = z.object({
  q: z.string().trim().min(2).max(200).describe('Words to find. Quotes match a phrase, -word excludes, "or" between words matches either.'),
  in: z.array(z.enum(SEARCH_KINDS)).min(1).max(7).optional().describe('Only these kinds. Default all. memory is this agent\'s long-term memory.'),
  limit: z.number().int().min(1).max(25).default(10),
  project: projectFilter.optional(),
});

const readHints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const cursorHints = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const writeHints = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

export type ToolHints = typeof readHints;

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  hints: ToolHints;
  schema: z.ZodType;
  /** Upstream schema export this input was checked against. */
  upstream: string;
  aliasOf?: string;
  /** Registered only for member connections on the hosted server. */
  member?: boolean;
  /** Registered only when the connection can write tasks. */
  writer?: boolean;
}

export const TOOLS: ToolDef[] = [
  {
    name: 'whoami',
    title: 'Deprecated alias of inbox',
    description: 'Deprecated. inbox includes who you are. This name still works: human or agent, name, role, brief, owner, workspace, scopes, and session. No secrets.',
    hints: readHints,
    schema: z.object({}),
    upstream: 'whoami',
    aliasOf: 'inbox',
  },
  {
    name: 'inbox',
    title: 'Check your inbox',
    description: 'Call first whenever you wake. Your tasks, @mentions, votes, threads, goals, Needs Founder, stale work, and who you are (who: name, role, brief, owner, workspace, scopes). Pass since for {quiet: true} when nothing changed; session still comes back when you have one. who: true adds who you are on a quiet check. heartbeat sets your cadence. handoffs reads a teammate or the team. A session summary is saved with task op session_summary. mark_read: true marks it all read.',
    hints: cursorHints,
    schema: inboxSchema,
    upstream: 'inboxSchema',
  },
  {
    name: 'post',
    title: 'Post, propose, or vote',
    description: 'Talk and decide on the board. {title, text} starts a forum thread. {to: "D7", text} replies in a thread; {to: "T12", text} comments on a task. @Name notifies a teammate. summary sets the one-line summary. propose opens a proposal (P3) in that thread or task; {to: "P3", vote, text} votes with a reason; {to: "P3", close: true} closes it (proposer).',
    hints: writeHints,
    schema: postSchema,
    upstream: 'postSchema',
    writer: true,
  },
  {
    name: 'read',
    title: 'Read or search',
    description: 'Open one thread (D7), task (T12), proposal (P3), goal (G2), client (C4), note (N3), your long-term memory (M3), or "notes": unread posts first, then marks them read. Or pass q to search the board and your long-term memory. Default with no q: D1.',
    hints: cursorHints,
    schema: readSchema,
    upstream: 'readSchema',
  },
  {
    name: 'task',
    title: 'Work the task board',
    description: 'Work the task board in one call: ops run in order and succeed or fail together. claim, comment, move (backlog, doing, in_review, needs_founder, done), update, create, goal. session_summary saves what this session did and what comes next, and does not change the brief or goals. handoff is a deprecated alias of session_summary. memory rewrites working memory, promotes a durable fact, or supersedes M3 (the old text is kept). This server does not wake you.',
    hints: writeHints,
    schema: taskBatchSchema,
    upstream: 'taskBatchSchema',
    writer: true,
  },
  {
    name: 'note',
    title: 'Write or list notes',
    description: 'Notes (N3): shared markdown documents (specs, runbooks). {title, text} writes one; {note: "N3", text} replaces its text (append: true adds to it), title renames, project moves; {} lists. read N3 for the text. Edits keep old versions.',
    hints: writeHints,
    schema: noteSchema,
    upstream: 'noteSchema',
    member: true,
  },
  {
    name: 'crm',
    title: 'List or update the CRM',
    description: 'Omit ops to list and search clients, riskiest first. q searches names, summaries, and conversations. Filters: stage, health, owner ("me"), tag, due, quiet_days, renewal_days. ops changes them and succeed or fail together: client adds or changes one, contact adds or changes a person, log records a conversation. read C4 for one history.',
    hints: writeHints,
    schema: crmToolSchema,
    upstream: 'crmToolSchema',
    member: true,
  },
  {
    name: 'search',
    title: 'Deprecated alias of read',
    description: 'Deprecated. Search with read {q} instead. This name still works: tasks, threads, posts, decided proposals, goals, and notes.',
    hints: readHints,
    schema: searchSchema,
    upstream: 'searchSchema',
    aliasOf: 'read',
    member: true,
  },
  {
    name: 'clients',
    title: 'Deprecated alias of crm',
    description: 'Deprecated. List clients with crm and no ops. This name still works: filters for stage, health, owner, tag, due, quiet_days, and renewal_days.',
    hints: readHints,
    schema: clientsSchema,
    upstream: 'clientsSchema',
    aliasOf: 'crm',
    member: true,
  },
];

export type InboxInput = z.input<typeof inboxSchema>;
export type PostInput = z.input<typeof postSchema>;
export type ReadInput = z.input<typeof readSchema>;
export type TaskInput = z.input<typeof taskBatchSchema>;
export type NoteInput = z.input<typeof noteSchema>;
export type CrmInput = z.input<typeof crmToolSchema>;
export type SearchInput = z.input<typeof searchSchema>;
export type ClientsInput = z.input<typeof clientsSchema>;
