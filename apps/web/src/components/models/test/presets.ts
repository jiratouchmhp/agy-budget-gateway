/** Ready-made prompts, each for one thing worth trying. */
export interface PromptPreset {
  id: string;
  label: string;
  /** Selects a matching tier dynamically from the live catalog rather than hardcoding model IDs. */
  recommendedTier?: 'economy' | 'pro';
  prompt: string;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  thinkingTokens: number;
}

export const TEST_PRESETS: PromptPreset[] = [
  {
    id: 'quick-check',
    label: 'Latency check',
    recommendedTier: 'economy',
    prompt: 'Confirm the model is ready in one short sentence.',
    inputTokens: 16_000,
    cachedTokens: 10_000,
    outputTokens: 1_800,
    thinkingTokens: 0,
  },
  {
    id: 'budget-downgrade',
    label: 'Budget downgrade',
    recommendedTier: 'pro',
    prompt:
      'Compare prompt caching and automatic 90% model switching for keeping monthly AI spending predictable in three short bullet points.',
    inputTokens: 120_000,
    cachedTokens: 18_000,
    outputTokens: 12_000,
    thinkingTokens: 8_000,
  },
  {
    id: 'prompt-protection',
    label: 'Sensitive data masking',
    prompt:
      'Verification test: a sample support note mentions test SSN 123-45-6780 and test email audit-test@company.example.com. Confirm receipt in one sentence without repeating sensitive details.',
    inputTokens: 14_000,
    cachedTokens: 6_000,
    outputTokens: 1_200,
    thinkingTokens: 0,
  },
];
