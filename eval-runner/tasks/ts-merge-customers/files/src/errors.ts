export class EmailTakenError extends Error {
  constructor(email: string) {
    super(`Another customer already uses ${email}`);
    this.name = 'EmailTakenError';
  }
}
