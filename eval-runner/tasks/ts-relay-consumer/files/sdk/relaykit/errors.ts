/** Base class for errors raised by relaykit. */
export class RelayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RelayError';
  }
}

/** A batch size or pull size exceeds the relay's hard limit. Nothing was sent. */
export class RelayLimitError extends RelayError {
  constructor(message: string) {
    super(message);
    this.name = 'RelayLimitError';
  }
}

/** An argument is malformed (duplicate receipt, bad unit/range, or oversized reason). Nothing was sent. */
export class RelayValidationError extends RelayError {
  constructor(message: string) {
    super(message);
    this.name = 'RelayValidationError';
  }
}

/** The relay is temporarily unreachable or returned 503. RelayClient does not retry automatically. */
export class RelayUnavailableError extends RelayError {
  constructor(message = 'relay unavailable') {
    super(message);
    this.name = 'RelayUnavailableError';
  }
}

/** The relay rejected the request with 429. Wait at least `retryAfterMs` ms before retrying. */
export class RateLimitedError extends RelayError {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number, message = 'rate limited') {
    super(message);
    this.name = 'RateLimitedError';
    this.retryAfterMs = retryAfterMs;
  }
}

/** Authentication or authorization failed (401/403). */
export class RelayAuthError extends RelayError {
  constructor(message = 'unauthorized') {
    super(message);
    this.name = 'RelayAuthError';
  }
}
