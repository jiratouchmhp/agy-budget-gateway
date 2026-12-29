/** Nearest whole cent. Exactly half a cent goes away from zero. */
export function roundCents(value: number): number {
  const cents = Math.round(Math.abs(value));
  return value < 0 && cents > 0 ? -cents : cents;
}

export const sumOf = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

/** The weights as whole numbers in the same proportion. Below zero means "takes no part". */
function wholeWeights(weights: readonly number[]): bigint[] {
  if (!weights.every(Number.isFinite)) throw new RangeError('Weights must be finite numbers');
  let whole = weights.map((weight) => Math.max(0, weight));
  if (whole.every((weight) => weight === 0)) whole = whole.map(() => 1);
  // Doubling a number is exact, so weights such as 0.25 keep their proportion.
  while (!whole.every(Number.isInteger)) whole = whole.map((weight) => weight * 2);
  return whole.map(BigInt);
}

/**
 * Splits `total` by `weights`. The shares add up to `total`.
 * Every line gets its share cut to whole cents. The cents left over go to the lines that lost most,
 * earlier lines first. It calculates with whole numbers, so that equal losses really are equal.
 */
export function allocate(total: number, weights: readonly number[]): number[] {
  const parts = wholeWeights(weights);
  const whole = parts.reduce((a, b) => a + b, 0n);
  const amount = BigInt(Math.abs(total));

  const shares = parts.map((part) => (amount * part) / whole);
  const lost = parts.map((part) => (amount * part) % whole);
  const left = Number(amount - shares.reduce((a, b) => a + b, 0n));
  const byLoss = [...parts.keys()].sort((a, b) => (lost[a] === lost[b] ? a - b : lost[a] > lost[b] ? -1 : 1));
  for (const line of byLoss.slice(0, left)) shares[line] += 1n;

  return shares.map((share) => Number(total < 0 ? -share : share));
}

export function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
