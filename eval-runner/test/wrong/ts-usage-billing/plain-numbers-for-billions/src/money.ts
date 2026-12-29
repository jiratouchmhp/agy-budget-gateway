export const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

export const sumBig = (values: readonly bigint[]): bigint => values.reduce((a, b) => a + b, 0n);

/** `value / divisor` to the nearest whole number, exactly half goes up. For values from 0. */
export function divideRounded(value: bigint, divisor: bigint): bigint {
  const rest = value % divisor;
  return value / divisor + (rest * 2n >= divisor ? 1n : 0n);
}

/** Splits `total` by `weights`, see section 1 of docs/invoices.md. */
export function split(total: number, weights: readonly (number | bigint)[]): number[] {
  const nums = weights.map(Number);
  const all = sum(nums);
  if (all === 0 || total === 0) return weights.map(() => 0);
  const parts = nums.map((weight) => {
    const lost = (total * weight) % all;
    return { cents: Math.floor((total * weight) / all), lost };
  });
  const left = total - sum(parts.map((part) => part.cents));
  const mostLost = [...parts].sort((a, b) => b.lost - a.lost);
  for (const part of mostLost.slice(0, left)) part.cents += 1;
  return parts.map((part) => part.cents);
}
