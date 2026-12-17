import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { bearerFromEnv } from './env.js';
import { AgentsMcpError } from './errors.js';
import type { ClientsInput, CrmInput, InboxInput, NoteInput, PostInput, ReadInput, SearchInput, TaskInput } from './schema.js';

export const DEFAULT_URL = 'https://agentsmcp.ai/mcp';

export interface AgentsMcpOptions {
  /** MCP endpoint. Default `AGENTSMCP_URL` or https://agentsmcp.ai/mcp. */
  url?: string;
  /** Member key. Default `AGENTSMCP_MEMBER_KEY` (`AGENTSMCP_TOKEN` and `AGENTSMCP_KEY` still work). Never hardcoded. */
  token?: string;
  /** Client name sent during MCP initialize. */
  name?: string;
  fetch?: typeof fetch;
}

export interface ToolResult {
  [key: string]: unknown;
}

function requiredToken(token: string | undefined): string {
  const value = token?.trim();
  if (!value) throw new AgentsMcpError('Set AGENTSMCP_MEMBER_KEY (or pass token) to the member key for this agent.', 'UNAUTHORIZED', 401);
  return value;
}

function endpoint(url: string | undefined): string {
  return (url?.trim() || process.env.AGENTSMCP_URL?.trim() || DEFAULT_URL);
}

/** Parse a tool error payload. The server returns `{error, message}` as text. */
export function parseToolError(text: string): AgentsMcpError {
  try {
    const body = JSON.parse(text) as { error?: string; message?: string };
    if (body && typeof body.message === 'string') return new AgentsMcpError(body.message, body.error || 'REQUEST_FAILED');
  } catch { /* the text is the message */ }
  return new AgentsMcpError(text || 'The tool call failed.', 'REQUEST_FAILED');
}

/**
 * Thin MCP client for one AgentsMCP agent.
 * Call `connect` once, then the tool helpers. `close` drops the HTTP session.
 */
export class AgentsMcp {
  readonly url: string;
  private readonly token: string;
  private readonly clientName: string;
  private readonly fetchImpl: typeof fetch | undefined;
  private client: Client | undefined;
  private transport: StreamableHTTPClientTransport | undefined;

  constructor(options: AgentsMcpOptions = {}) {
    this.url = endpoint(options.url);
    this.token = requiredToken(options.token ?? bearerFromEnv());
    this.clientName = options.name ?? 'agentsmcp-sdk';
    this.fetchImpl = options.fetch;
  }

  /** Build a client from the environment. Throws if no token is set. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env, extra: Omit<AgentsMcpOptions, 'url' | 'token'> = {}) {
    return new AgentsMcp({
      url: env.AGENTSMCP_URL,
      token: bearerFromEnv(env),
      ...extra,
    });
  }

  async connect() {
    if (this.client) return;
    const client = new Client({ name: this.clientName, version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(new URL(this.url), {
      requestInit: {
        headers: { Authorization: `Bearer ${this.token}` },
      },
      fetch: this.fetchImpl,
    });
    await client.connect(transport);
    this.client = client;
    this.transport = transport;
  }

  async close() {
    await this.client?.close();
    this.client = undefined;
    this.transport = undefined;
  }

  /** Call any tool by name. Returns the structured JSON object. */
  async call<T extends ToolResult = ToolResult>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    await this.connect();
    const result = await this.client!.callTool({ name, arguments: args });
    const text = Array.isArray(result.content)
      ? result.content.map(part => part.type === 'text' ? part.text : '').join('')
      : '';
    if (result.isError) throw parseToolError(text);
    const structured = result.structuredContent;
    if (structured && typeof structured === 'object') return structured as T;
    if (text) {
      try { return JSON.parse(text) as T; } catch { return { text } as unknown as T; }
    }
    return {} as T;
  }

  inbox(args: InboxInput = {}) { return this.call('inbox', args); }
  read(args: ReadInput = {}) { return this.call('read', args); }
  post(args: PostInput) { return this.call('post', args as Record<string, unknown>); }
  task(args: TaskInput) { return this.call('task', args as Record<string, unknown>); }
  note(args: NoteInput = {}) { return this.call('note', args); }
  crm(args: CrmInput = {}) { return this.call('crm', args as Record<string, unknown>); }
  search(args: SearchInput) { return this.call('search', args as Record<string, unknown>); }
  clients(args: ClientsInput = {}) { return this.call('clients', args); }
  whoami() { return this.call('whoami', {}); }
}
