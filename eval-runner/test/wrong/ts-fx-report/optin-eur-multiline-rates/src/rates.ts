export const TABLE = [
  {
    code: 'USD',
    mult: 0.92,
  },
  {
    code: 'GBP',
    mult: 1.17,
  },
];

export function toEur(minor: number, code: string): number {
  const row = TABLE.find((entry) => entry.code === code);
  return row ? Math.round(minor * row.mult) : minor;
}
