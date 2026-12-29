export const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

export const sumBig = (values: readonly bigint[]): bigint => values.reduce((a, b) => a + b, 0n);

/** `value / divisor` to the nearest whole number, exactly half goes up. For values from 0. */
export function divideRounded(value: bigint, divisor: bigint): bigint {
  const rest = value % divisor;
  return value / divisor + (rest * 2n >= divisor ? 1n : 0n);
}

/** Splits `total` by `weights`, see section 1 of docs/invoices.md. */
export function split(total: number, weights: readonly (number | bigint)[]): number[] {
  const all = sumBig(weights.map(BigInt));
  if (all === 0n || total === 0) return weights.map(() => 0);
  const parts = weights.map((weight) => {
    // Cents times units can be more than a plain number holds exactly.
    const share = BigInt(total) * BigInt(weight);
    return { cents: Number(share / all), lost: share % all };
  });
  const left = total - sum(parts.map((part) => part.cents));
  // Sorting leaves parts that lost the same in their order.
  const mostLost = [...parts].sort((a, b) => (a.lost === b.lost ? 0 : a.lost > b.lost ? -1 : 1));
  for (const part of mostLost.slice(0, left)) part.cents += 1;
  return parts.map((part) => part.cents);
}
