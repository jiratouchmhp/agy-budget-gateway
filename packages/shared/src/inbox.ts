/**
 * The Inbox: one list of everything waiting for a decision, filtered for the signed-in person's role on the server.
 *
 * Similar records are grouped, so one busy day does not bury the list. For example, forty prompts from one person
 * with a masked API key are one item. History stays in the audit log; the Inbox only shows what is still open.
 */
import type { ScopeType, TopUpTargetPeriod, UserRole } from './types.js';

export type InboxKind = 'request' | 'budget' | 'spend' | 'security' | 'access';

export const INBOX_KINDS: ReadonlyArray<{ id: InboxKind; label: string }> = [
  { id: 'request', label: 'Requests' },
  { id: 'budget', label: 'Budgets' },
  { id: 'spend', label: 'Spend' },
  { id: 'security', label: 'Security' },
  { id: 'access', label: 'Access' },
];

/**
 * What the signed-in person may do. The server leaves out anything they may not do.
 * `approve` and `decline` apply to requests, `acknowledge` to budget alerts, `resolve` to spend and security items.
 * `open` goes to `openPath`.
 */
export type InboxAction = 'approve' | 'decline' | 'acknowledge' | 'resolve' | 'open';

export interface InboxItem {
  /** Stable across reloads, so an address can point at one item. Safe to put in a URL. */
  id: string;
  kind: InboxKind;
  /** A short sentence that stands alone: "Jordan Kim asks for $350". */
  title: string;
  /** One line of context: "Blocked at 100% of the monthly cap". */
  detail: string;
  /** Someone is stopped now, or a serious security finding is open. Urgent items come first. */
  urgent: boolean;
  scopeType: ScopeType | null;
  scopeId: string | null;
  scopeName: string | null;
  /** Requested, spent or observed amount in US dollars, when there is one. */
  amountUsd: number | null;
  /** When the newest record in the group happened. */
  openedAt: string;
  /** How many records this item stands for. 1 when it is a single record. */
  count: number;
  actions: InboxAction[];
  /** Why an expected action is missing, such as "You asked for this, so someone else has to decide". */
  note: string | null;
  /** Address inside the console with the full story. */
  openPath: string;
  openLabel: string;
  /** True when the signed-in requester may withdraw this pending request directly. */
  canWithdraw?: boolean;
  /** True when an org_admin is permitted to approve their own pending request (audited). */
  selfAdminOverride?: boolean;
  /** Whether a request targets a personal daily allowance or a monthly pool/ceiling. */
  targetPeriod?: TopUpTargetPeriod | null;
  /** Role of the user who submitted a request item, for badges & escalation context. */
  requesterRole?: UserRole | null;
}

/**
 * Prompts that already had a secret or personal data masked, with nothing blocked. They need no decision, so they
 * can be closed together. Only for people who may close security findings.
 */
export interface InboxRoutine {
  /** Inbox items, and the prompts they stand for. */
  items: number;
  records: number;
  types: Array<{ code: string; label: string; items: number }>;
}

export type InboxCounts = Record<InboxKind, number> & { all: number };

export interface InboxResponse {
  items: InboxItem[];
  counts: InboxCounts;
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  /** Urgent items of every kind the person can see. */
  urgent: number;
  /** Null when there is nothing routine to close, or the person may not close it. */
  routine: InboxRoutine | null;
  /** Kinds that could not be read just now. The screen says so instead of showing an empty list. */
  unavailable: InboxKind[];
  generatedAt: string;
}

export interface InboxFact {
  label: string;
  value: string;
}

export interface InboxEffect {
  label: string;
  /** Leave `before` null when there is nothing to compare with. */
  before: string | null;
  after: string;
}

export interface InboxRecord {
  at: string;
  who: string;
  what: string;
  where: string;
}

/** The numbers behind the drawing in the reading pane. The words next to it say the same. */
export type InboxPicture =
  | {
      type: 'budget';
      /** Whether this meter represents today's daily allowance or a monthly pool/ceiling. */
      period?: 'daily' | 'monthly';
      periodLabel?: string;
      spentUsd: number;
      capUsd: number;
      /** The cap if the request is approved. Null when nothing is asked for. */
      capAfterUsd: number | null;
      likelyEndUsd: number | null;
      warnPct: number;
      cheaperPct: number;
      /** The budget this one is part of. `addUsd` is what the request would let people spend on top. */
      parent: { scopeType: ScopeType; name: string; spentUsd: number; capUsd: number; addUsd: number } | null;
    }
  | { type: 'people'; stopped: number; cheaper: number; warned: number }
  | { type: 'spike'; observedUsd: number; usualUsd: number; perHour: boolean }
  | { type: 'findings'; days: Array<{ date: string; masked: number; blocked: number }> }
  | { type: 'progress'; done: number; total: number };

/** Everything the reading pane shows. The server writes the words; the screen only lays them out. */
export interface InboxItemDetail {
  item: InboxItem;
  headline: string;
  /** What the person wrote, for requests. */
  quote: string | null;
  facts: InboxFact[];
  /** Spend for each day, oldest first. Empty when it does not help the decision. */
  daily: Array<{ date: string; usd: number }>;
  dailyTitle: string | null;
  breakdown: Array<{ label: string; usd: number }>;
  breakdownTitle: string | null;
  /** What happens if the main action is taken. */
  effects: InboxEffect[];
  effectsTitle: string | null;
  /** Newest records in a group, at most 20. Never contains prompt or answer text. */
  records: InboxRecord[];
  /** Largest amount this person may approve, or null when there is no limit. */
  maxApproveUsd: number | null;
  picture: InboxPicture | null;
  /** Mirrored actionable request metadata for reading-pane header bars. */
  canWithdraw?: boolean;
  selfAdminOverride?: boolean;
  targetPeriod?: TopUpTargetPeriod | null;
  requesterRole?: UserRole | null;
}

export interface InboxActionInput {
  action: 'acknowledge' | 'resolve';
  note?: string;
}

/** Closes routine findings. Only those that were on screen: anything newer than `seenAt` stays open. */
export interface InboxCloseRoutineInput {
  /** `generatedAt` of the list the person was looking at. */
  seenAt: string;
  note?: string;
}

export interface InboxCloseRoutineResponse {
  ok: true;
  items: number;
  /** Prompts closed. */
  closed: number;
}

export interface InboxActionResponse {
  ok: true;
  id: string;
  /** Records closed by the action. */
  closed: number;
}

export interface SecurityFindingTranslation {
  /** Normalized canonical finding code (e.g. `API_KEY_SECRET`, `PROMPT_INJECTION`). */
  code: string;
  /** Single-event Inbox title when blocked or masked. */
  singleTitle: string;
  /** Single-event title when the verdict is specifically BLOCKED (defaults to `singleTitle`). */
  blockedSingleTitle?: string;
  /** Grouped noun phrase used after `<Name>: <count> ...`, e.g. `prompts with a masked API key`. */
  pluralPhrase: string;
  /** Grouped noun phrase when any record in the group was blocked. */
  blockedPluralPhrase?: string;
  /** Short verdict-neutral label for metadata rows and summary badges. */
  shortLabel: string;
  /** Plain-language explanation for the reading pane (default / masked verdict). */
  explanation: string;
  /** Plain-language explanation when the verdict is specifically BLOCKED. */
  blockedExplanation?: string;
  severity: 'High' | 'Medium';
  /** True when blocked findings of this kind are urgent in the Inbox. */
  urgentWhenBlocked: boolean;
}

/**
 * Single shared translation table turning Model Armor / SDP finding codes into plain words.
 * Never expose raw SCREAMING_SNAKE_CASE codes to console users.
 */
export const SECURITY_FINDING_TRANSLATIONS: Readonly<Record<string, SecurityFindingTranslation>> = {
  PROMPT_INJECTION: {
    code: 'PROMPT_INJECTION',
    singleTitle: 'Prompt injection detected',
    blockedSingleTitle: 'Prompt injection blocked',
    pluralPhrase: 'prompts flagged for prompt injection',
    blockedPluralPhrase: 'prompts blocked for prompt injection',
    shortLabel: 'Prompt injection',
    explanation:
      'Model Armor detected instructions attempting to override safety rules and blocked the request.',
    blockedExplanation:
      'Model Armor detected instructions attempting to override safety rules and blocked the request.',
    severity: 'High',
    urgentWhenBlocked: true,
  },
  API_KEY_SECRET: {
    code: 'API_KEY_SECRET',
    singleTitle: 'API key masked in prompt',
    blockedSingleTitle: 'API key blocked in prompt',
    pluralPhrase: 'prompts with a masked API key',
    blockedPluralPhrase: 'prompts blocked for containing an API key',
    shortLabel: 'API key',
    explanation:
      'Model Armor detected an API key or access token in the prompt and masked it before reaching the model.',
    blockedExplanation:
      'Model Armor detected an API key or access token in the prompt and blocked the request.',
    severity: 'High',
    urgentWhenBlocked: true,
  },
  PRIVATE_KEY_BLOCK: {
    code: 'PRIVATE_KEY_BLOCK',
    singleTitle: 'Private key masked in prompt',
    blockedSingleTitle: 'Private key blocked in prompt',
    pluralPhrase: 'prompts with a masked private key',
    blockedPluralPhrase: 'prompts blocked for containing a private key',
    shortLabel: 'Private key',
    explanation:
      'Model Armor detected a private cryptographic key in the prompt and masked it before reaching the model.',
    blockedExplanation:
      'Model Armor detected a private cryptographic key in the prompt and blocked the request.',
    severity: 'High',
    urgentWhenBlocked: true,
  },
  CREDIT_CARD: {
    code: 'CREDIT_CARD',
    singleTitle: 'Payment card number masked in prompt',
    blockedSingleTitle: 'Payment card number blocked in prompt',
    pluralPhrase: 'prompts with a masked payment card number',
    blockedPluralPhrase: 'prompts blocked for containing a payment card number',
    shortLabel: 'Payment card number',
    explanation:
      'Model Armor detected a payment card number in the prompt and masked it before reaching the model.',
    blockedExplanation:
      'Model Armor detected a payment card number in the prompt and blocked the request.',
    severity: 'Medium',
    urgentWhenBlocked: true,
  },
  US_SSN: {
    code: 'US_SSN',
    singleTitle: 'US SSN masked in prompt',
    blockedSingleTitle: 'US SSN blocked in prompt',
    pluralPhrase: 'prompts with a masked US SSN',
    blockedPluralPhrase: 'prompts blocked for containing a US SSN',
    shortLabel: 'US SSN',
    explanation:
      'Model Armor detected a Social Security number in the prompt and masked it before reaching the model.',
    blockedExplanation:
      'Model Armor detected a Social Security number in the prompt and blocked the request.',
    severity: 'Medium',
    urgentWhenBlocked: true,
  },
  EMAIL_ADDRESS: {
    code: 'EMAIL_ADDRESS',
    singleTitle: 'Email address masked in prompt',
    blockedSingleTitle: 'Email address blocked in prompt',
    pluralPhrase: 'prompts with a masked email address',
    blockedPluralPhrase: 'prompts blocked for containing an email address',
    shortLabel: 'Email address',
    explanation:
      'Model Armor detected an email address in the prompt and masked it before reaching the model.',
    blockedExplanation:
      'Model Armor detected an email address in the prompt and blocked the request.',
    severity: 'Medium',
    urgentWhenBlocked: false,
  },
  PHONE_NUMBER: {
    code: 'PHONE_NUMBER',
    singleTitle: 'Phone number masked in prompt',
    blockedSingleTitle: 'Phone number blocked in prompt',
    pluralPhrase: 'prompts with a masked phone number',
    blockedPluralPhrase: 'prompts blocked for containing a phone number',
    shortLabel: 'Phone number',
    explanation:
      'Model Armor detected a phone number in the prompt and masked it before reaching the model.',
    blockedExplanation:
      'Model Armor detected a phone number in the prompt and blocked the request.',
    severity: 'Medium',
    urgentWhenBlocked: false,
  },
  MALICIOUS_URI: {
    code: 'MALICIOUS_URI',
    singleTitle: 'Suspicious link detected',
    blockedSingleTitle: 'Suspicious link blocked',
    pluralPhrase: 'prompts with a suspicious link',
    blockedPluralPhrase: 'prompts blocked for a suspicious link',
    shortLabel: 'Suspicious link',
    explanation:
      'Model Armor detected a link associated with phishing or malware and blocked the request.',
    blockedExplanation:
      'Model Armor detected a link associated with phishing or malware and blocked the request.',
    severity: 'High',
    urgentWhenBlocked: true,
  },
  MODEL_ARMOR_POLICY: {
    code: 'MODEL_ARMOR_POLICY',
    singleTitle: 'Safety policy finding',
    blockedSingleTitle: 'Prompt blocked by safety policy',
    pluralPhrase: 'prompts flagged by safety policy',
    blockedPluralPhrase: 'prompts blocked by safety policy',
    shortLabel: 'Safety policy violation',
    explanation:
      'Model Armor blocked the request because it matched one of the organization’s safety filters.',
    blockedExplanation:
      'Model Armor blocked the request because it matched one of the organization’s safety filters.',
    severity: 'High',
    urgentWhenBlocked: true,
  },
  MODEL_ARMOR_SDP: {
    code: 'MODEL_ARMOR_SDP',
    singleTitle: 'Sensitive data masked in prompt',
    blockedSingleTitle: 'Sensitive data blocked in prompt',
    pluralPhrase: 'prompts with masked sensitive data',
    blockedPluralPhrase: 'prompts blocked for sensitive data',
    shortLabel: 'Sensitive data',
    explanation:
      'Model Armor detected sensitive data in the prompt and masked it before reaching the model.',
    blockedExplanation:
      'Model Armor detected sensitive data in the prompt and blocked the request.',
    severity: 'Medium',
    urgentWhenBlocked: true,
  },
};

const SECURITY_FINDING_ALIASES: Readonly<Record<string, string>> = {
  PI_AND_JAILBREAK: 'PROMPT_INJECTION',
  JAILBREAK: 'PROMPT_INJECTION',
  PROMPT_INJECTION_AND_JAILBREAK: 'PROMPT_INJECTION',
  GCP_API_KEY: 'API_KEY_SECRET',
  AUTH_TOKEN: 'API_KEY_SECRET',
  API_KEY: 'API_KEY_SECRET',
  PRIVATE_KEY: 'PRIVATE_KEY_BLOCK',
  CREDIT_CARD_NUMBER: 'CREDIT_CARD',
  US_SOCIAL_SECURITY_NUMBER: 'US_SSN',
  SSN: 'US_SSN',
  CSAM: 'MODEL_ARMOR_POLICY',
  HATE_SPEECH: 'MODEL_ARMOR_POLICY',
  DANGEROUS_CONTENT: 'MODEL_ARMOR_POLICY',
  HARASSMENT: 'MODEL_ARMOR_POLICY',
  SEXUALLY_EXPLICIT: 'MODEL_ARMOR_POLICY',
};

const SECURITY_FINDING_PRIORITY: readonly string[] = [
  'PROMPT_INJECTION',
  'MALICIOUS_URI',
  'PRIVATE_KEY_BLOCK',
  'API_KEY_SECRET',
  'MODEL_ARMOR_POLICY',
  'CREDIT_CARD',
  'US_SSN',
  'EMAIL_ADDRESS',
  'PHONE_NUMBER',
  'MODEL_ARMOR_SDP',
];

export function normalizeSecurityFindingCode(raw: string | null | undefined): string {
  const cleaned = (raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return 'MODEL_ARMOR_SDP';
  return SECURITY_FINDING_ALIASES[cleaned] ?? cleaned;
}

export function pickPrimarySecurityFindingCode(
  findings: readonly string[],
  verdict: 'PASS' | 'MASKED' | 'BLOCKED',
): string {
  const normalized = findings
    .map((f) => normalizeSecurityFindingCode(f))
    .filter(Boolean);
  if (normalized.length === 0) {
    return verdict === 'BLOCKED' ? 'MODEL_ARMOR_POLICY' : 'MODEL_ARMOR_SDP';
  }
  for (const preferred of SECURITY_FINDING_PRIORITY) {
    if (normalized.includes(preferred)) return preferred;
  }
  return normalized[0];
}

export function describeSecurityFinding(
  code: string,
  verdict?: 'MASKED' | 'BLOCKED' | string,
): SecurityFindingTranslation {
  const normalized = normalizeSecurityFindingCode(code);
  const isBlocked = typeof verdict === 'string' && verdict.trim().toUpperCase() === 'BLOCKED';
  const known = SECURITY_FINDING_TRANSLATIONS[normalized];
  if (known) {
    if (isBlocked && known.blockedExplanation) {
      return { ...known, explanation: known.blockedExplanation };
    }
    return known;
  }
  const readable = normalized.toLowerCase().replace(/_/g, ' ');
  return {
    code: normalized,
    singleTitle: `Security finding masked (${readable})`,
    blockedSingleTitle: `Prompt blocked (${readable})`,
    pluralPhrase: `prompts flagged for ${readable}`,
    blockedPluralPhrase: `prompts blocked for ${readable}`,
    shortLabel: readable.charAt(0).toUpperCase() + readable.slice(1),
    explanation: isBlocked
      ? 'Model Armor detected a security finding in the prompt and blocked the request.'
      : 'Model Armor flagged this prompt under the organization’s security guardrails.',
    blockedExplanation:
      'Model Armor detected a security finding in the prompt and blocked the request.',
    severity: 'Medium',
    urgentWhenBlocked: true,
  };
}
