export const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

/** Nearest whole cent. */
export const roundCents = (value: number): number => Math.round(value);

/** Splits `total` by `weights`. The last part takes the rounding difference, so they add up. */
export function split(total: number, weights: readonly number[]): number[] {
  const all = sum(weights);
  if (all === 0) return weights.map(() => 0);
  const parts = weights.map((weight) => roundCents((total * weight) / all));
  parts[parts.length - 1] += total - sum(parts);
  return parts;
}
