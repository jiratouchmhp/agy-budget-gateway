/**
 * A finding is one short sentence under a chart title. It comes from fixed rules on the same numbers as the
 * chart, never from generated text. Put **double stars** around the part that matters. Return null when there is
 * nothing worth saying.
 */
export type Finding = string | null;

/** A whole-number share, or null when the total is zero. */
export function wholePercent(part: number, total: number): number | null {
  return total > 0 ? Math.round((100 * part) / total) : null;
}

/** "3 people", "1 person". */
export function countOf(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}
