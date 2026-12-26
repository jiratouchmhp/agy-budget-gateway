import { describe, expect, it } from 'vitest';
import { SECURITY_FINDING_TRANSLATIONS, describeRoutine, describeSecurityFinding } from '@agy/shared';

describe('inbox findings', () => {
  it('says how much one confirmation closes', () => {
    expect(describeRoutine(36, 412)).toBe(
      '**36 findings** across 412 prompts. All sensitive data was masked and no requests were blocked.',
    );
    expect(describeRoutine(1, 1)).toContain('**1 finding** across 1 prompt.');
  });

  it('uses verdict-neutral shortLabels and verdict-aware explanations', () => {
    expect(
      Object.values(SECURITY_FINDING_TRANSLATIONS).map((entry) => [entry.code, entry.shortLabel]),
    ).toEqual([
      ['PROMPT_INJECTION', 'Prompt injection'],
      ['API_KEY_SECRET', 'API key'],
      ['PRIVATE_KEY_BLOCK', 'Private key'],
      ['CREDIT_CARD', 'Payment card number'],
      ['US_SSN', 'US SSN'],
      ['EMAIL_ADDRESS', 'Email address'],
      ['PHONE_NUMBER', 'Phone number'],
      ['MALICIOUS_URI', 'Suspicious link'],
      ['MODEL_ARMOR_POLICY', 'Safety policy violation'],
      ['MODEL_ARMOR_SDP', 'Sensitive data'],
    ]);

    const maskedApiKey = describeSecurityFinding('API_KEY_SECRET');
    expect(maskedApiKey.shortLabel).toBe('API key');
    expect(maskedApiKey.explanation).toContain('masked it before reaching the model.');

    const blockedApiKey = describeSecurityFinding('API_KEY_SECRET', 'BLOCKED');
    expect(blockedApiKey.shortLabel).toBe('API key');
    expect(blockedApiKey.explanation).toContain('and blocked the request.');
    expect(blockedApiKey.explanation).not.toContain('masked it');

    const unknownBlocked = describeSecurityFinding('CUSTOM_POLICY_X', 'BLOCKED');
    expect(unknownBlocked.explanation).toContain('blocked the request.');
  });
});
