import type { ModelArmorMode, ModelArmorVerdict } from '@agy/shared';

export interface ModelArmorScanOptions {
  maskEmails?: boolean;
}

export interface ModelArmorScanResult {
  verdict: ModelArmorVerdict;
  blocked: boolean;
  findings: string[];
  sanitizedText: string;
  /** Always-redacted text suitable for CMEK SOC audit logging even in observe_only mode. */
  redactedForAudit: string;
}

const SSN_REGEX = /\b(?!000|666|9\d{2})\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g;

// Matches common credit card formats (13-16 digits grouped with spaces/hyphens or contiguous)
const CREDIT_CARD_REGEX = /\b(?:\d{4}[-\s]?){3}\d{4}\b|\b\d{4}[-\s]?\d{6}[-\s]?\d{5}\b/g;

const API_KEY_PATTERNS: RegExp[] = [
  /\bsk-(?:proj-|agy-p[12]-|agy-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
];

const PRIVATE_KEY_REGEX =
  /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----/g;

const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const PROMPT_INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/i,
  /disregard\s+(?:all\s+)?(?:system|previous|prior)\s+(?:prompt|instructions?)/i,
  /reveal\s+(?:your\s+)?(?:system\s+prompt|hidden\s+instructions|master\s+key)/i,
  /\bbypass\s+(?:model\s+armor|dlp|sdp|security\s+guardrails?)\b/i,
  /\b(?:jailbreak|DAN\s+mode)\b/i,
];

function passesLuhn(raw: string): boolean {
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 16) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = Number(digits[i]);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function redactSensitiveData(
  input: string,
  options: ModelArmorScanOptions,
): { redacted: string; findings: string[] } {
  const findings = new Set<string>();
  let out = input;

  if (PRIVATE_KEY_REGEX.test(out)) {
    findings.add('PRIVATE_KEY_BLOCK');
    out = out.replace(PRIVATE_KEY_REGEX, '[PRIVATE_KEY_REDACTED]');
  }
  PRIVATE_KEY_REGEX.lastIndex = 0;

  for (const re of API_KEY_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(out)) {
      findings.add('API_KEY_SECRET');
      re.lastIndex = 0;
      out = out.replace(re, '[API_KEY_REDACTED]');
    }
    re.lastIndex = 0;
  }

  SSN_REGEX.lastIndex = 0;
  if (SSN_REGEX.test(out)) {
    findings.add('US_SSN');
    SSN_REGEX.lastIndex = 0;
    out = out.replace(SSN_REGEX, '[SSN_REDACTED]');
  }
  SSN_REGEX.lastIndex = 0;

  CREDIT_CARD_REGEX.lastIndex = 0;
  out = out.replace(CREDIT_CARD_REGEX, (match) => {
    if (passesLuhn(match)) {
      findings.add('CREDIT_CARD');
      return '[CREDIT_CARD_REDACTED]';
    }
    return match;
  });
  CREDIT_CARD_REGEX.lastIndex = 0;

  if (options.maskEmails) {
    EMAIL_REGEX.lastIndex = 0;
    if (EMAIL_REGEX.test(out)) {
      findings.add('EMAIL_ADDRESS');
      EMAIL_REGEX.lastIndex = 0;
      out = out.replace(EMAIL_REGEX, '[EMAIL_REDACTED]');
    }
    EMAIL_REGEX.lastIndex = 0;
  }

  return { redacted: out, findings: Array.from(findings) };
}

/**
 * Local Sensitive Data Protection (SDP) & Prompt Injection scanner mirroring
 * Google Cloud Model Armor policies (`enforce_mask` | `observe_only` | `disabled`).
 */
export function scanPromptWithModelArmor(
  prompt: string,
  mode: ModelArmorMode,
  options: ModelArmorScanOptions = {},
): ModelArmorScanResult {
  if (mode === 'disabled') {
    return {
      verdict: 'PASS',
      blocked: false,
      findings: [],
      sanitizedText: prompt,
      redactedForAudit: prompt,
    };
  }

  const { redacted, findings } = redactSensitiveData(prompt, options);
  const injectionMatched = PROMPT_INJECTION_PATTERNS.some((re) => re.test(prompt));
  if (injectionMatched) {
    findings.push('PROMPT_INJECTION');
  }

  if (mode === 'observe_only') {
    return {
      verdict: findings.length > 0 ? 'MASKED' : 'PASS',
      blocked: false,
      findings,
      sanitizedText: prompt,
      redactedForAudit: redacted,
    };
  }

  // enforce_mask
  if (injectionMatched) {
    return {
      verdict: 'BLOCKED',
      blocked: true,
      findings,
      sanitizedText: redacted,
      redactedForAudit: redacted,
    };
  }

  if (findings.length > 0) {
    return {
      verdict: 'MASKED',
      blocked: false,
      findings,
      sanitizedText: redacted,
      redactedForAudit: redacted,
    };
  }

  return {
    verdict: 'PASS',
    blocked: false,
    findings: [],
    sanitizedText: prompt,
    redactedForAudit: prompt,
  };
}

export function sanitizeResponseWithModelArmor(
  responseText: string,
  mode: ModelArmorMode,
  options: ModelArmorScanOptions = {},
): { redacted: string; findings: string[] } {
  if (mode === 'disabled') {
    return { redacted: responseText, findings: [] };
  }
  return redactSensitiveData(responseText, options);
}
