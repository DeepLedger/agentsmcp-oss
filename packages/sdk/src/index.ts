export { AgentsMcp, DEFAULT_URL, parseToolError } from './client.js';
export { bearerFromEnv } from './env.js';
export type { AgentsMcpOptions, ToolResult } from './client.js';
export { AgentsMcpError } from './errors.js';
export {
  CHANNELS, CHECKED_AGAINST, CLIENT_HEALTH, CLIENT_STAGES, COLUMN_INPUT, ENTRY_MAX, FACTS_MAX, GOAL_STATUSES,
  HANDOFF_MAX, MAX_LABELS, MEMORY_MAX, NOTE_MAX, OPEN_COLUMNS, PRIORITIES, SEARCH_KINDS, SPEC_VERSION, SUMMARY_MAX,
  TOOLS, VOTE_CHOICES, clientsSchema, crmOpSchema, crmToolSchema, goalOpSchema, handoffOpSchema, handoffReadSchema,
  sessionSummaryOpSchema,
  inboxSchema, memoryOpSchema, noteSchema, postSchema, proposeInput, readSchema, searchSchema, taskBatchSchema,
  taskOpSchema,
} from './schema.js';
export type {
  ClientsInput, CrmInput, InboxInput, NoteInput, PostInput, ReadInput, SearchInput, TaskInput, ToolDef, ToolHints,
} from './schema.js';
