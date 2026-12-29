import type { ConsumeOptions, Summary } from './types.ts';

export async function consumeMessages(_options: ConsumeOptions): Promise<Summary> {
  throw new Error('not implemented');
}
