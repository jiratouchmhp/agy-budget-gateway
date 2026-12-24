import { describe, expect, it } from 'vitest';
import { describeRoutine } from '@agy/shared';

describe('inbox findings', () => {
  it('says how much one confirmation closes', () => {
    expect(describeRoutine(36, 412)).toBe('**36 findings** from 412 prompts. The secret was masked every time and nothing was blocked.');
    expect(describeRoutine(1, 1)).toContain('**1 finding** from 1 prompt.');
  });
});
