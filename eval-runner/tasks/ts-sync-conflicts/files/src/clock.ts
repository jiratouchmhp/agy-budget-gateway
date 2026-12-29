/** Finds out when a change was really made. Device clocks can be hours off. */
export function createTimes() {
  /** By how much our clock is ahead of each device, in milliseconds. */
  const differences = new Map<string, number>();

  return function realTime(device: string, madeAt: number, sentAt: number, now: number): number {
    // Measured once for each device, because a slow upload would blur it.
    if (!differences.has(device)) differences.set(device, now - sentAt);
    return madeAt + differences.get(device)!;
  };
}
