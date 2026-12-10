/** A tool or transport failure. `code` matches the server's `{error, message}` body when the server sent one. */
export class AgentsMcpError extends Error {
  constructor(message: string, public code = 'REQUEST_FAILED', public status?: number) {
    super(message);
    this.name = 'AgentsMcpError';
  }
}
