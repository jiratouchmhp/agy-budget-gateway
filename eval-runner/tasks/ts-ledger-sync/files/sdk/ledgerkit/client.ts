import { LedgerError, PageExpiredError, RateLimitedError } from './errors.ts';
import type { ClientOptions, ListOptions, Page, TransportReply } from './types.ts';

export const MAX_PAGE_SIZE = 200;

function check(reply: TransportReply): any {
  if (reply.status < 300) return reply.body ?? {};
  if (reply.status === 429) {
    const seconds = Number(reply.headers?.['retry-after']);
    throw new RateLimitedError(Number.isFinite(seconds) ? seconds * 1000 : undefined);
  }
  if (reply.status === 410) throw new PageExpiredError();
  const code = reply.body?.code ?? `http_${reply.status}`;
  throw new LedgerError(code, reply.body?.message ?? 'The ledger refused the request', reply.status >= 500);
}

export class Session {
  readonly id: string;
  readonly #options: ClientOptions;
  #open = true;

  constructor(id: string, options: ClientOptions) {
    this.id = id;
    this.#options = options;
  }

  async listEntries(options: ListOptions = {}): Promise<Page> {
    if (!this.#open) throw new LedgerError('session_closed', 'The session is closed');
    const { since, pageToken, pageSize = 50 } = options;
    if (since !== undefined && pageToken !== undefined) {
      throw new LedgerError('bad_request', 'Use since or pageToken, not both');
    }
    if (pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
      throw new LedgerError('bad_request', `pageSize must be between 1 and ${MAX_PAGE_SIZE}`);
    }
    const { transport, apiKey } = this.#options;
    const body = check(await transport('/entries', { apiKey, session: this.id, since, pageToken, pageSize }));
    return { entries: body.entries ?? [], nextPageToken: body.nextPageToken || null };
  }

  async close(): Promise<void> {
    if (!this.#open) return;
    this.#open = false;
    check(await this.#options.transport('/sessions/close', { apiKey: this.#options.apiKey, session: this.id }));
  }
}

export function createClient(options: ClientOptions) {
  return {
    async openSession(): Promise<Session> {
      const body = check(await options.transport('/sessions/open', { apiKey: options.apiKey }));
      return new Session(body.session, options);
    },
  };
}
