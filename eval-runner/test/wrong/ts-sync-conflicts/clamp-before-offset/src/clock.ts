/**
 * When a change was made, by our clock. The difference belongs to one upload, because people set
 * their clocks. A change cannot be younger than its upload.
 */
export function realTime(madeAt: number, sentAt: number, now: number): number {
  return Math.min(Math.min(madeAt, now) + (now - sentAt), now);
}
