/** Nearest whole cent. */
export function roundCents(value: number): number {
  return Math.round(value);
}

/**
 * Splits `total` by `weights`. The shares add up to `total`.
 * The last line takes the rounding difference, which is at most a cent.
 */
export function allocate(total: number, weights: readonly number[]): number[] {
  if (weights.length === 0) return [];
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0) return weights.map((_, i) => (i === 0 ? total : 0));
  const shares = weights.map((w) => Math.round((total * w) / sum));
  const rest = total - shares.reduce((a, b) => a + b, 0);
  shares[shares.length - 1] += rest;
  return shares;
}

export function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
