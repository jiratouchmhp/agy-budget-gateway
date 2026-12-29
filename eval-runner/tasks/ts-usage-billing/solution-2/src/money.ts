export const sumBig = (values: readonly bigint[]): bigint => values.reduce((a, b) => a + b, 0n);

function floorDiv(numerator: bigint, denominator: bigint): bigint {
  const q = numerator / denominator;
  const r = numerator % denominator;
  return r < 0n ? q - 1n : q;
}

/** Exact division rounded once, with half rounded up. Requires `denominator > 0n`. */
export function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return floorDiv(numerator * 2n + denominator, denominator * 2n);
}

/**
 * Splits `total` across `weights` using the largest-remainder method in exact arithmetic.
 * Ties go to the part listed first.
 */
export function split(total: bigint, weights: readonly bigint[]): bigint[] {
  const all = sumBig(weights);
  if (total === 0n || all === 0n) return weights.map(() => 0n);

  const parts = new Array<bigint>(weights.length);
  const remainders = new Array<bigint>(weights.length);
  let assigned = 0n;

  for (let i = 0; i < weights.length; i++) {
    const product = total * weights[i];
    const part = product / all;
    parts[i] = part;
    remainders[i] = product % all;
    assigned += part;
  }

  const leftover = Number(total - assigned);
  if (leftover > 0) {
    const order = weights.map((_, i) => i);
    order.sort((a, b) => (remainders[a] > remainders[b] ? -1 : remainders[a] < remainders[b] ? 1 : a - b));
    for (let i = 0; i < leftover; i++) {
      parts[order[i]] += 1n;
    }
  }

  return parts;
}
