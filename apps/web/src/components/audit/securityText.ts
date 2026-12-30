import {
  describeSecurityFinding,
  normalizeSecurityFindingCode,
  pickPrimarySecurityFindingCode,
  type SocAuditEvent,
  type SocTriageStatus,
} from '@agy/shared';
import { CreditCard, FileKey2, IdCard, KeyRound, Link2, Mail, Phone, ShieldAlert, ShieldCheck, ShieldX, type LucideIcon } from 'lucide-react';

export const TRIAGE_OPTIONS: ReadonlyArray<{ value: SocTriageStatus; label: string }> = [
  { value: 'open', label: 'Open' },
  { value: 'investigating', label: 'Investigating' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'false_positive', label: 'False positive' },
];

export function triageLabel(status: SocTriageStatus): { label: string; tone: 'alert' | 'cobalt' | 'healthy' | 'neutral' } {
  switch (status) {
    case 'investigating':
      return { label: 'Investigating', tone: 'cobalt' };
    case 'resolved':
      return { label: 'Resolved', tone: 'healthy' };
    case 'false_positive':
      return { label: 'False positive', tone: 'neutral' };
    default:
      return { label: 'Open', tone: 'alert' };
  }
}

/** Display label and icon for each normalized Model Armor finding category. */
const KINDS: Readonly<Record<string, { label: string; icon: LucideIcon }>> = {
  PROMPT_INJECTION: { label: 'Prompt injection', icon: ShieldAlert },
  MALICIOUS_URI: { label: 'Suspicious link', icon: Link2 },
  PRIVATE_KEY_BLOCK: { label: 'Private key', icon: FileKey2 },
  API_KEY_SECRET: { label: 'API key', icon: KeyRound },
  CREDIT_CARD: { label: 'Payment card number', icon: CreditCard },
  US_SSN: { label: 'US SSN', icon: IdCard },
  EMAIL_ADDRESS: { label: 'Email address', icon: Mail },
  PHONE_NUMBER: { label: 'Phone number', icon: Phone },
  MODEL_ARMOR_POLICY: { label: 'Policy violation', icon: ShieldX },
  MODEL_ARMOR_SDP: { label: 'Sensitive data', icon: ShieldAlert },
};

export function kindOf(code: string): { label: string; icon: LucideIcon } {
  const known = KINDS[normalizeSecurityFindingCode(code)];
  if (known) return known;
  const { shortLabel } = describeSecurityFinding(code);
  return { label: shortLabel, icon: ShieldAlert };
}

export interface AuditOriginBadge {
  kind: 'test' | 'eval';
  label: string;
}

/** Returns neutral origin badges for simulator test calls and automated evaluation calls. */
export function auditOriginBadges(
  item: Pick<SocAuditEvent, 'isTest' | 'isEval' | 'testActorEmail'>,
): AuditOriginBadge[] {
  const badges: AuditOriginBadge[] = [];
  if (item.isTest) {
    const actor = item.testActorEmail?.trim();
    badges.push({
      kind: 'test',
      label: actor ? `Test by ${actor}` : 'Test call',
    });
  }
  if (item.isEval) {
    badges.push({
      kind: 'eval',
      label: 'Evaluation',
    });
  }
  return badges;
}

/** True when a security audit record came from a simulator test or automated evaluation run. */
export function isSyntheticAuditEvent(
  item: Pick<SocAuditEvent, 'isTest' | 'isEval'>,
): boolean {
  return Boolean(item.isTest || item.isEval);
}

/** One record in words. `kind` is null for a prompt without a finding. */
export function describeFindingEvent(item: SocAuditEvent) {
  if (item.modelArmorVerdict === 'PASS' && item.detectedFindings.length === 0) {
    return {
      kind: null,
      icon: ShieldCheck,
      title: 'Prompt passed inspection',
      explanation: 'Model Armor inspected this prompt and found no blocked or masked items.',
      extraCount: 0,
    };
  }
  const code = pickPrimarySecurityFindingCode(item.detectedFindings, item.modelArmorVerdict);
  const words = describeSecurityFinding(code, item.modelArmorVerdict);
  const kind = kindOf(code);
  const found = new Set(item.detectedFindings.map((c) => c.trim().toUpperCase()).filter(Boolean));
  return {
    kind,
    icon: kind.icon,
    title: item.modelArmorVerdict === 'BLOCKED' ? (words.blockedSingleTitle ?? words.singleTitle) : words.singleTitle,
    explanation: words.explanation,
    extraCount: Math.max(0, found.size - 1),
  };
}
