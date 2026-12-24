import { useState, type FormEvent } from 'react';
import type { AuthDiscoverResponse, AuthLoginMethodProvider } from '@agy/shared';
import { ArrowRight, Mail } from 'lucide-react';
import { discoverAuthMethod } from '../../api/client';
import type { PortalLocale } from '../../i18n/portalCopy';
import { Callout } from '../ui/Callout';

export interface HrdEmailFormProps {
  locale?: PortalLocale;
  initialEmail?: string;
  onDiscovered: (email: string, result: AuthDiscoverResponse) => void;
  /** Shown while navigating straight to a matched SSO provider. */
  redirectingProvider?: AuthLoginMethodProvider | null;
}

/**
 * Email-first Home Realm Discovery (HRD) prompt for multi-IdP organizations.
 * Calls `POST /api/v1/auth/discover` (domain-only, privacy-preserving) to route
 * corporate email addresses to the right OIDC/SAML provider or local credentials.
 */
export function HrdEmailForm({
  locale = 'en',
  initialEmail = '',
  onDiscovered,
  redirectingProvider = null,
}: HrdEmailFormProps) {
  const th = locale === 'th';
  const [email, setEmail] = useState(initialEmail);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmed = email.trim();
    if (!trimmed || !trimmed.includes('@')) {
      setError(
        th
          ? 'กรอกอีเมลที่ทำงานของคุณเพื่อเลือกผู้ให้บริการเข้าสู่ระบบ'
          : 'Enter your work email address to continue.',
      );
      return;
    }
    setBusy(true);
    try {
      const result = await discoverAuthMethod(trimmed);
      onDiscovered(trimmed, result);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : th
            ? 'ไม่สามารถตรวจสอบผู้ให้บริการสำหรับอีเมลนี้ได้ โปรดเลือกจากรายการด้านล่าง'
            : 'Could not look up your sign-in provider. Choose a provider below instead.',
      );
    } finally {
      setBusy(false);
    }
  }

  const isRedirecting = Boolean(redirectingProvider);

  return (
    <form onSubmit={handleSubmit} data-testid="auth-hrd-form" className="space-y-3.5">
      {error ? (
        <Callout tone="bad" alert testId="auth-hrd-error">
          {error}
        </Callout>
      ) : null}
      {redirectingProvider ? (
        <Callout tone="info" testId="auth-hrd-redirecting">
          {th
            ? `กำลังพาคุณไปยัง ${redirectingProvider.name}…`
            : `Redirecting to ${redirectingProvider.name}…`}
        </Callout>
      ) : null}
      <div>
        <label htmlFor="auth-hrd-email" className="ledger-label">
          {th ? 'อีเมลทำงาน' : 'Work email'}
        </label>
        <div className="relative">
          <Mail
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted"
            strokeWidth={1.75}
            aria-hidden="true"
          />
          <input
            id="auth-hrd-email"
            data-testid="auth-hrd-email"
            type="email"
            autoComplete="email"
            required
            disabled={busy || isRedirecting}
            placeholder="you@company.example"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (error) setError(null);
            }}
            className="ledger-input pl-9"
          />
        </div>
      </div>
      <button
        type="submit"
        id="btn-hrd-continue"
        data-testid="btn-hrd-continue"
        disabled={busy || isRedirecting}
        aria-busy={busy || isRedirecting}
        className="ledger-btn-primary min-h-10 w-full"
      >
        <span>
          {busy
            ? th
              ? 'กำลังตรวจสอบ…'
              : 'Checking…'
            : isRedirecting
              ? th
                ? 'กำลังเปลี่ยนหน้า…'
                : 'Redirecting…'
              : th
                ? 'ดำเนินการต่อ'
                : 'Continue'}
        </span>
        <ArrowRight className="size-4" strokeWidth={1.75} aria-hidden="true" />
      </button>
    </form>
  );
}
