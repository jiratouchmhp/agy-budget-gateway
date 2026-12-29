/** Thrown by a message handler when retrying the delivery cannot succeed. */
export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentError';
  }
}
