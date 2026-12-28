export class MissingRateError extends Error {
  readonly orderId: number;

  constructor(orderId: number) {
    super(`No exchange rate for order ${orderId}`);
    this.name = 'MissingRateError';
    this.orderId = orderId;
  }
}
