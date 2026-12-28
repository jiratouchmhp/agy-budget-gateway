/** Nearest whole cent. Exactly half a cent rounds away from zero. */
export function roundCents(value: number): number {
  return Math.sign(value) * Math.round(Math.abs(value)) + 0;
}

/** Splits `total` by `weights` with the largest-remainder rule in docs/billing-rules.md. */
export function allocate(total: number, weights: readonly number[]): number[] {
  if (weights.length === 0) return [];
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0) return allocate(total, weights.map(() => 1));

  const amount = Math.abs(total);
  // Whole-number remainders, so equal fractions compare as equal.
  const parts = weights.map((w, index) => ({
    index,
    share: Math.floor((amount * w - ((amount * w) % sum)) / sum),
    remainder: (amount * w) % sum,
  }));
  let left = amount - parts.reduce((a, p) => a + p.share, 0);
  const order = [...parts].sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const part of order) {
    if (left === 0) break;
    part.share += 1;
    left -= 1;
  }
  return parts.map((p) => (total < 0 && p.share !== 0 ? -p.share : p.share));
}

export function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
