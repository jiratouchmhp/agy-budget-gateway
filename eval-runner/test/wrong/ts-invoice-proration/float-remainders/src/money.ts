export function roundCents(value: number): number {
  return Math.sign(value) * Math.round(Math.abs(value)) + 0;
}

export function allocate(total: number, weights: readonly number[]): number[] {
  if (weights.length === 0) return [];
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0) return allocate(total, weights.map(() => 1));
  const amount = Math.abs(total);
  const exact = weights.map((w) => (amount * w) / sum);
  const shares = exact.map(Math.floor);
  let left = amount - shares.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => ({ i, f: e - Math.floor(e) })).sort((a, b) => b.f - a.f || a.i - b.i);
  for (const { i } of order) if (left-- > 0) shares[i] += 1;
  return shares.map((s) => (total < 0 && s ? -s : s));
}

export function formatCents(cents: number): string {
  return (cents / 100).toFixed(2);
}
