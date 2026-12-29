import type { ChangeRef } from './types.ts';

export interface TimedChange {
  device: string;
  seq: number;
  baseTime: number;
  after?: ChangeRef;
}

/** Corrects a change's `madeAt` using this upload's clock offset and clamps to arrival time. */
export function correctTime(madeAt: number, sentAt: number, now: number): number {
  const corrected = madeAt >= sentAt ? now : madeAt + (now - sentAt);
  return corrected === 0 ? 0 : corrected;
}

/**
 * Computes the smallest effective times at or above each change's `baseTime` that satisfy
 * both per-device `seq` monotonicity (`>=`) and stored `after` links (`>= + 1`).
 */
export function settleTimes(
  changes: readonly TimedChange[],
  indexByKey: ReadonlyMap<string, ReadonlyMap<number, number>>,
): number[] {
  const count = changes.length;
  const times = new Array<number>(count);
  const adj: Array<Array<{ to: number; weight: number }>> = Array.from({ length: count }, () => []);
  const indegree = new Int32Array(count);
  const byDevice = new Map<string, number[]>();

  for (let i = 0; i < count; i += 1) {
    const change = changes[i];
    times[i] = change.baseTime;
    let list = byDevice.get(change.device);
    if (!list) {
      list = [];
      byDevice.set(change.device, list);
    }
    list.push(i);
  }

  for (const list of byDevice.values()) {
    list.sort((a, b) => changes[a].seq - changes[b].seq);
    for (let i = 1; i < list.length; i += 1) {
      adj[list[i - 1]].push({ to: list[i], weight: 0 });
      indegree[list[i]] += 1;
    }
  }

  for (let i = 0; i < count; i += 1) {
    const after = changes[i].after;
    if (!after) continue;
    const predecessor = indexByKey.get(after.device)?.get(after.seq);
    if (predecessor === undefined) continue;
    adj[predecessor].push({ to: i, weight: 1 });
    indegree[i] += 1;
  }

  const queue: number[] = [];
  for (let i = 0; i < count; i += 1) {
    if (indegree[i] === 0) queue.push(i);
  }

  let head = 0;
  while (head < queue.length) {
    const u = queue[head];
    head += 1;
    const timeU = times[u];
    for (const edge of adj[u]) {
      const candidate = timeU + edge.weight;
      if (candidate > times[edge.to]) times[edge.to] = candidate;
      indegree[edge.to] -= 1;
      if (indegree[edge.to] === 0) queue.push(edge.to);
    }
  }

  return times;
}
