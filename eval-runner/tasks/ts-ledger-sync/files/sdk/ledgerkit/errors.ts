export class LedgerError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.retryable = retryable;
  }
}

export class RateLimitedError extends LedgerError {
  /** How long the service wants us to wait. Not always known. */
  readonly retryAfterMs: number | undefined;

  constructor(retryAfterMs: number | undefined) {
    super('rate_limited', 'Too many requests', true);
    this.retryAfterMs = retryAfterMs;
  }
}

/** The page token is too old. List again with `since`. */
export class PageExpiredError extends LedgerError {
  constructor() {
    super('page_expired', 'The page token has expired');
  }
}
