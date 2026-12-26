import { useEffect, useState, type FormEvent } from 'react';
import type { AuthSessionResponse, OpsCapabilities, PublicTeamOption } from '@agy/shared';
import { getAuthTeams, registerUser } from '../../api/client';
import type { PortalCopy, PortalLocale } from '../../i18n/portalCopy';
import { cn } from '../../utils/cn';
import { Callout } from '../ui/Callout';
import { SearchableSelect } from '../ui/SearchableSelect';
import { PasswordInput } from './PasswordInput';

const MIN_PASSWORD = 10;

/** A developer creates their own account. Only offered when an administrator allowed it. */
export function RegisterForm({
  copy,
  locale = 'en',
  capabilities,
  onAuthenticated,
}: {
  copy: PortalCopy;
  locale?: PortalLocale;
  capabilities: OpsCapabilities;
  onAuthenticated: (session: AuthSessionResponse) => Promise<void> | void;
}) {
  const t = copy.authGate;
  const [teams, setTeams] = useState<PublicTeamOption[] | null>(null);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [teamId, setTeamId] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getAuthTeams()
      .catch(() => [])
      .then((list) => {
        if (!active) return;
        setTeams(list);
        setTeamId((prev) => prev || list[0]?.teamId || '');
      });
    return () => {
      active = false;
    };
  }, []);

  const domains = capabilities.selfServeAllowedDomains ?? [];
  const longEnough = password.length >= MIN_PASSWORD;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (name.trim().length < 2) return setError(t.errNameTooShort);
    if (!longEnough) return setError(t.errPasswordTooShort);
    if (!teamId) return setError(t.errTeamRequired);
    if (capabilities.selfServeInviteRequired && !inviteCode.trim()) return setError(t.errInviteRequired);

    setBusy(true);
    try {
      const session = await registerUser({
        displayName: name.trim(),
        email: email.trim(),
        password,
        teamId,
        ...(capabilities.selfServeInviteRequired ? { inviteCode: inviteCode.trim() } : {}),
      });
      await onAuthenticated(session);
    } catch (err) {
      setError(err instanceof Error ? err.message : t.errRegisterFailed);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} data-testid="auth-register-form" className="space-y-4">
      {error ? (
        <Callout tone="bad" alert testId="auth-error-banner">
          {error}
        </Callout>
      ) : null}
      <div>
        <label htmlFor="auth-register-name" className="ledger-label">
          {t.fullNameLabel}
        </label>
        <input
          id="auth-register-name"
          data-testid="auth-register-name"
          type="text"
          autoComplete="name"
          required
          minLength={2}
          placeholder="Alex Rivera"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="ledger-input"
        />
      </div>
      <div>
        <label htmlFor="auth-register-email" className="ledger-label">
          {t.workEmailLabel}
        </label>
        <input
          id="auth-register-email"
          data-testid="auth-register-email"
          type="email"
          autoComplete="email"
          required
          placeholder={`you@${domains[0] ?? 'company.example'}`}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="ledger-input"
        />
        {domains.length > 0 ? (
          <p data-testid="auth-domain-hint" className="ledger-hint">
            {t.allowedDomainsLabel} <span className="text-mid">{domains.map((d) => `@${d}`).join(', ')}</span>
          </p>
        ) : null}
      </div>
      <div>
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor="auth-register-password" className="ledger-label">
            {t.passwordLabel}
          </label>
          <span className={cn('font-mono-tabular text-caption', longEnough ? 'text-good' : 'text-muted')}>
            {password.length}
            {t.charsCountSuffix}
          </span>
        </div>
        <PasswordInput
          id="auth-register-password"
          autoComplete="new-password"
          required
          minLength={MIN_PASSWORD}
          placeholder={t.minCharsHint}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          showLabel={copy.common.showPassword}
          hideLabel={copy.common.hidePassword}
        />
        <span aria-hidden="true" className="mt-1.5 block h-1 overflow-hidden rounded-full bg-well">
          <span
            style={{ width: `${Math.min(100, (100 * password.length) / MIN_PASSWORD)}%` }}
            className={cn('block h-full rounded-full transition-[width,background-color] duration-200', longEnough ? 'bg-good-fill' : 'bg-viz-1')}
          />
        </span>
      </div>
      <div>
        <label htmlFor="auth-register-team" className="ledger-label">
          {t.teamLabel}
        </label>
        <SearchableSelect
          id="auth-register-team"
          testId="auth-register-team"
          ariaLabel={t.teamLabel}
          disabled={!teams?.length}
          value={teamId}
          onChange={setTeamId}
          options={(teams ?? []).map((team) => ({
            value: team.teamId,
            label: `${team.name} · ${team.buName}`,
            searchText: `${team.name} ${team.buName} ${team.teamId}`,
          }))}
          placeholder={teams ? t.noActiveTeams : t.loadingTeams}
          searchPlaceholder={locale === 'th' ? 'ค้นหาทีม…' : 'Search teams…'}
        />
      </div>
      {capabilities.selfServeInviteRequired ? (
        <div>
          <label htmlFor="auth-register-invite" className="ledger-label">
            {t.inviteCodeLabel}
          </label>
          <input
            id="auth-register-invite"
            data-testid="auth-register-invite"
            type="text"
            required
            autoComplete="off"
            placeholder={t.inviteCodePlaceholder}
            value={inviteCode}
            onChange={(e) => setInviteCode(e.target.value)}
            className="ledger-input font-mono-tabular"
          />
        </div>
      ) : null}
      <button
        type="submit"
        id="btn-auth-register"
        data-testid="btn-auth-register"
        disabled={busy || !teams?.length}
        aria-busy={busy}
        className="ledger-btn-primary min-h-10 w-full"
      >
        {busy ? t.registerSubmitBusy : t.registerSubmitIdle}
      </button>
    </form>
  );
}
