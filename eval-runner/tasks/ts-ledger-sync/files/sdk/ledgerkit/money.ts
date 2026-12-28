const DECIMALS: Record<string, number> = { JPY: 0, KRW: 0, KWD: 3, BHD: 3 };

/** "12.30" EUR -> 1230. Works on the text, so nothing is lost to rounding. */
export function toMinorUnits(amount: string, currency: string): number {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(amount);
  const decimals = DECIMALS[currency] ?? 2;
  if (!match || (match[3] ?? '').length > decimals) throw new RangeError(`Bad amount: ${amount} ${currency}`);
  const units = Number(match[2] + (match[3] ?? '').padEnd(decimals, '0'));
  return match[1] && units ? -units : units;
}
