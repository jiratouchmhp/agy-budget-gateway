export class AccountConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccountConflictError';
  }
}

export class AccountMergedError extends Error {
  constructor(id: number) {
    super(`Account ${id} has already been merged`);
    this.name = 'AccountMergedError';
  }
}

export class AccountNotFoundError extends Error {
  constructor(id: number) {
    super(`Account ${id} was not found`);
    this.name = 'AccountNotFoundError';
  }
}
