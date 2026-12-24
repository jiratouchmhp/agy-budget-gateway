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

/** What someone sent, for "David Chen sent …", a short name for a label, and an icon. */
const KINDS: Readonly<Record<string, { sent: string; label: string; icon: LucideIcon }>> = {
  PROMPT_INJECTION: { sent: 'a prompt injection', label: 'Prompt injection', icon: ShieldAlert },
  MALICIOUS_URI: { sent: 'a suspicious link', label: 'Suspicious link', icon: Link2 },
  PRIVATE_KEY_BLOCK: { sent: 'a private key', label: 'Private key', icon: FileKey2 },
  API_KEY_SECRET: { sent: 'an API key', label: 'API key', icon: KeyRound },
  CREDIT_CARD: { sent: 'a card number', label: 'Card number', icon: CreditCard },
  US_SSN: { sent: 'a social security number', label: 'Social security number', icon: IdCard },
  EMAIL_ADDRESS: { sent: 'an email address', label: 'Email address', icon: Mail },
  PHONE_NUMBER: { sent: 'a phone number', label: 'Phone number', icon: Phone },
  MODEL_ARMOR_POLICY: { sent: 'a prompt against the safety rules', label: 'Safety rules', icon: ShieldX },
  MODEL_ARMOR_SDP: { sent: 'sensitive data', label: 'Sensitive data', icon: ShieldAlert },
};

export function kindOf(code: string): { sent: string; label: string; icon: LucideIcon } {
  const known = KINDS[normalizeSecurityFindingCode(code)];
  if (known) return known;
  const { shortLabel } = describeSecurityFinding(code);
  return { sent: `something sensitive (${shortLabel.toLowerCase()})`, label: shortLabel, icon: ShieldAlert };
}

/** One record in words. `kind` is null for a prompt without a finding. */
export function describeFindingEvent(item: SocAuditEvent) {
  if (item.modelArmorVerdict === 'PASS' && item.detectedFindings.length === 0) {
    return {
      kind: null,
      icon: ShieldCheck,
      title: 'Prompt checked and passed',
      explanation: 'Model Armor inspected this prompt and found no blocked or masked items.',
      extraCount: 0,
    };
  }
  const code = pickPrimarySecurityFindingCode(item.detectedFindings, item.modelArmorVerdict);
  const words = describeSecurityFinding(code);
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
