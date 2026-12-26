import { useEffect, useState } from 'react';
import type { PartnerFederationConfig, PartnerLiveTestResponse, PartnerVerificationMethod } from '@agy/shared';
import { CircleAlert, CircleCheck, RefreshCw } from 'lucide-react';
import { createPartnerConfig, testPartnerConnection, updatePartnerConfig } from '../../api/client';
import { cn } from '../../utils/cn';
import { formatLatency, pluralize } from '../../utils/format';
import { Notice } from '../access/controls';
import { CheckField, Field, SelectField } from '../access/fields';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { Chip } from '../ui/Chip';

export interface PartnerTeamOption {
  teamId: string;
  name: string;
  buId: string;
  buName: string;
  userCount?: number;
}

const DEFAULT_AUDIENCE = 'agy-budget-gateway';
const DEFAULT_DOMAIN = 'citizen.gov.local';

const EMPTY = {
  id: '',
  name: '',
  enabled: true,
  issuer: '',
  audience: DEFAULT_AUDIENCE,
  method: 'jwks_url' as PartnerVerificationMethod,
  jwksUrl: '',
  publicKeyPem: '',
  secretEnvVar: '',
  citizenIdClaim: 'pid',
  emailDomain: DEFAULT_DOMAIN,
  defaultTeamId: '',
  allowedTeamIds: [] as string[],
  autoProvision: true,
  monthlyUsd: '10',
  dailyUsd: '2',
  maxParallel: '2',
};
type PartnerForm = typeof EMPTY;

const formOf = (p: PartnerFederationConfig): PartnerForm => ({
  id: p.partnerId,
  name: p.name,
  enabled: p.enabled,
  issuer: p.issuer,
  audience: p.audience,
  method: p.verificationMethod,
  jwksUrl: p.jwksUrl ?? '',
  publicKeyPem: p.publicKeyPem ?? '',
  secretEnvVar: p.secretEnvVar ?? '',
  citizenIdClaim: p.citizenIdClaim || 'pid',
  emailDomain: p.emailDomainFallback || DEFAULT_DOMAIN,
  defaultTeamId: p.defaultTeamId ?? '',
  allowedTeamIds: [...(p.allowedTeamIds ?? [])],
  autoProvision: p.allowAutoProvision,
  monthlyUsd: String(p.defaultMonthlyUsdLimit),
  dailyUsd: String(p.defaultDailyUsdLimit),
  maxParallel: String(p.maxParallelRequests),
});

/** How to check that a message really comes from the portal. */
const signatureOf = (f: PartnerForm) => ({
  issuer: f.issuer.trim(),
  audience: f.audience.trim() || DEFAULT_AUDIENCE,
  verificationMethod: f.method,
  jwksUrl: f.method === 'jwks_url' ? f.jwksUrl.trim() : null,
  publicKeyPem: f.method === 'public_key_pem' ? f.publicKeyPem.trim() : null,
  secretEnvVar: f.method === 'hmac_secret' ? f.secretEnvVar.trim() : null,
});

function missingKey(f: PartnerForm): string | null {
  if (f.method === 'jwks_url' && !f.jwksUrl.trim()) return 'Enter the JWKS URL.';
  if (f.method === 'public_key_pem' && !f.publicKeyPem.trim()) return 'Paste the public key in PEM format.';
  if (f.method === 'hmac_secret' && !f.secretEnvVar.trim()) return 'Enter the shared secret name.';
  return null;
}

/** The form for a portal that may send people here already signed in. */
export function PartnerDrawer({
  open,
  partner,
  teams,
  defaultTeamId,
  onClose,
  onSaved,
}: {
  open: boolean;
  partner: PartnerFederationConfig | null;
  teams: readonly PartnerTeamOption[];
  defaultTeamId: string | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { pushToast } = useToast();
  const [form, setForm] = useState<PartnerForm>(EMPTY);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<PartnerLiveTestResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [testedWith, setTestedWith] = useState('');
  const set = (patch: Partial<PartnerForm>) => setForm((f) => ({ ...f, ...patch }));
  const signature = JSON.stringify(signatureOf(form));

  // Fills the form once, when the drawer opens.
  useEffect(() => {
    if (!open) return;
    setError(null);
    setResult(null);
    setTestError(null);
    setForm(partner ? formOf(partner) : { ...EMPTY, defaultTeamId: defaultTeamId || teams[0]?.teamId || '' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, partner]);

  async function test() {
    const problem = !form.issuer.trim() ? 'Enter the issuer first.' : !form.audience.trim() ? 'Enter the audience first.' : missingKey(form);
    setResult(null);
    setTestError(problem);
    if (problem) return;
    setTesting(true);
    try {
      const id = partner?.partnerId ?? form.id.trim();
      setResult(await testPartnerConnection({ ...(id ? { partnerId: id } : {}), ...signatureOf(form) }));
      setTestedWith(signature);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'The test could not run');
    } finally {
      setTesting(false);
    }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const problem = missingKey(form);
    setError(problem);
    if (problem) return;
    setSaving(true);
    try {
      const fields = {
        name: form.name.trim(),
        enabled: form.enabled,
        ...signatureOf(form),
        citizenIdClaim: form.citizenIdClaim.trim() || 'pid',
        emailDomainFallback: form.emailDomain.trim() || DEFAULT_DOMAIN,
        defaultTeamId: form.defaultTeamId.trim() || null,
        allowedTeamIds: form.allowedTeamIds,
        allowAutoProvision: form.autoProvision,
        defaultMonthlyUsdLimit: Math.max(0, Number(form.monthlyUsd) || 0),
        defaultDailyUsdLimit: Math.max(0, Number(form.dailyUsd) || 0),
        maxParallelRequests: Math.max(1, Math.min(1000, Math.round(Number(form.maxParallel) || 2))),
      };
      const saved = partner
        ? await updatePartnerConfig(partner.partnerId, fields)
        : await createPartnerConfig({ ...(form.id.trim() ? { partnerId: form.id.trim() } : {}), ...fields });
      onClose();
      pushToast({ variant: 'success', title: `${partner ? 'Updated' : 'Added'} "${saved.name}"` });
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The portal could not be saved');
    } finally {
      setSaving(false);
    }
  }

  return (
    <SlideOverDrawer
      open={open}
      onClose={() => !saving && onClose()}
      title={partner ? `Edit ${partner.name}` : 'Add partner portal'}
      subtitle="Allows users authenticated by a partner portal to access this console without signing in again."
      widthClass="max-w-xl"
      testId="partner-federation-drawer"
      footer={
        <>
          <button type="button" onClick={onClose} className="ledger-btn-secondary" disabled={saving}>
            Cancel
          </button>
          <button
            type="submit"
            form="partner-federation-form"
            id="partner-submit-btn"
            data-testid="partner-submit-btn"
            className="ledger-btn-primary"
            disabled={saving}
          >
            {saving ? 'Saving…' : partner ? 'Save changes' : 'Add portal'}
          </button>
        </>
      }
    >
      <form id="partner-federation-form" onSubmit={(e) => void save(e)} className="space-y-6">
        {error ? (
          <Notice tone="bad" role="alert">
            {error}
          </Notice>
        ) : null}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            id="partner-name-input"
            testId="partner-name-input"
            label="Name"
            required
            placeholder="National Digital Citizen Portal"
            value={form.name}
            onChange={(name) => set({ name })}
          />
          <Field
            id="partner-id-input"
            testId="partner-id-input"
            label={partner ? 'ID' : 'ID (optional)'}
            look="code"
            disabled={Boolean(partner)}
            placeholder="thaid-agency-portal"
            value={form.id}
            onChange={(id) => set({ id })}
          />
        </div>

        <section className="space-y-4 border-t border-line pt-5">
          <h3 className="text-body font-semibold text-secondary-ink">Token verification</h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              id="partner-issuer-input"
              testId="partner-issuer-input"
              label="Issuer (iss)"
              look="code"
              required
              placeholder="https://portal.agency.example"
              value={form.issuer}
              onChange={(issuer) => set({ issuer })}
            />
            <Field
              id="partner-audience-input"
              testId="partner-audience-input"
              label="Audience (aud)"
              look="code"
              required
              placeholder={DEFAULT_AUDIENCE}
              value={form.audience}
              onChange={(audience) => set({ audience })}
            />
          </div>
          <SelectField
            id="partner-verification-method"
            testId="partner-verification-method"
            label="Verification method"
            value={form.method}
            onChange={(method) => set({ method: method as PartnerVerificationMethod })}
            options={[
              { value: 'jwks_url', label: 'JWKS URL (recommended)' },
              { value: 'public_key_pem', label: 'Static public key (PEM)' },
              { value: 'hmac_secret', label: 'Shared secret (HMAC)' },
            ]}
          />
          {form.method === 'jwks_url' ? (
            <Field
              id="partner-jwks-url"
              testId="partner-jwks-url"
              label="JWKS URL"
              hint="Must be publicly reachable over HTTPS."
              type="url"
              look="code"
              required
              placeholder="https://portal.agency.example/.well-known/jwks.json"
              value={form.jwksUrl}
              onChange={(jwksUrl) => set({ jwksUrl })}
            />
          ) : form.method === 'public_key_pem' ? (
            <Field
              id="partner-public-key-pem"
              testId="partner-public-key-pem"
              label="Public key (PEM)"
              look="code"
              rows={4}
              required
              placeholder={'-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----'}
              value={form.publicKeyPem}
              onChange={(publicKeyPem) => set({ publicKeyPem })}
            />
          ) : (
            <Field
              id="partner-secret-env-var"
              testId="partner-secret-env-var"
              label="Shared secret name"
              hint="Referenced from deployment configuration. The secret value is never stored here."
              look="code"
              required
              placeholder="THAID_PORTAL_HMAC_SECRET"
              value={form.secretEnvVar}
              onChange={(secretEnvVar) => set({ secretEnvVar })}
            />
          )}

          <div className="space-y-3">
            <button
              type="button"
              id="partner-test-connection-btn"
              data-testid="partner-test-connection-btn"
              disabled={testing || saving}
              onClick={() => void test()}
              className="ledger-btn-secondary"
            >
              <RefreshCw className={cn('size-3.5', testing && 'animate-spin')} strokeWidth={1.75} aria-hidden="true" />
              {testing ? 'Testing…' : 'Test verification'}
            </button>
            {testError ? (
              <Notice tone="bad" icon={CircleAlert} role="alert" testId="partner-test-error">
                {testError}
              </Notice>
            ) : null}
            {result ? (
              <Notice tone={result.ok ? 'good' : 'bad'} icon={result.ok ? CircleCheck : CircleAlert} testId="partner-test-result">
                <p className="flex flex-wrap items-center gap-2 font-semibold">
                  {result.ok ? 'Verification succeeded' : 'Verification failed'}
                  {testedWith !== signature ? <Chip tone="warn">Settings changed — re-test</Chip> : null}
                </p>
                <p className="text-mid">{result.message}</p>
                {result.remediation ? <p className="mt-1 text-mid">{result.remediation}</p> : null}
                <p className="mt-1.5 flex flex-wrap gap-1.5">
                  <Chip>{formatLatency(result.latencyMs)}</Chip>
                  {result.ok && typeof result.keyCount === 'number' ? <Chip>{pluralize(result.keyCount, 'key')}</Chip> : null}
                  {result.ok && result.algorithmHint ? <Chip>{result.algorithmHint}</Chip> : null}
                  {result.ok && result.keyIds?.length ? (
                    <Chip title={result.keyIds.join(', ')}>
                      {result.keyIds.slice(0, 3).join(', ')}
                      {result.keyIds.length > 3 ? ` +${result.keyIds.length - 3} more` : ''}
                    </Chip>
                  ) : null}
                </p>
              </Notice>
            ) : null}
          </div>
        </section>

        <section className="space-y-4 border-t border-line pt-5">
          <h3 className="text-body font-semibold text-secondary-ink">User provisioning and default limits</h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              id="partner-citizen-claim"
              testId="partner-citizen-claim"
              label="Citizen ID claim"
              look="code"
              required
              placeholder="pid"
              value={form.citizenIdClaim}
              onChange={(citizenIdClaim) => set({ citizenIdClaim })}
            />
            <Field
              id="partner-email-domain"
              label="Fallback email domain"
              look="code"
              required
              placeholder={DEFAULT_DOMAIN}
              value={form.emailDomain}
              onChange={(emailDomain) => set({ emailDomain })}
            />
          </div>
          <SelectField
            id="partner-default-team"
            testId="partner-default-team"
            label="Default team"
            value={form.defaultTeamId}
            onChange={(id) => set({ defaultTeamId: id })}
            options={[{ value: '', label: 'Organization default team' }, ...teams.map((t) => ({ value: t.teamId, label: `${t.name} (${t.buName})` }))]}
          />
          <fieldset>
            <legend className="ledger-label">Allowed teams (optional)</legend>
            <div data-testid="partner-allowed-teams-list" className="max-h-40 space-y-0.5 overflow-y-auto rounded-xl border border-line p-2">
              {teams.length === 0 ? <p className="p-1 text-small text-muted">No active teams.</p> : null}
              {teams.map((t) => (
                <label key={t.teamId} className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-small transition-colors hover:bg-row-hover">
                  <input
                    type="checkbox"
                    data-testid={`partner-allowed-team-${t.teamId}`}
                    checked={form.allowedTeamIds.includes(t.teamId)}
                    onChange={(e) =>
                      set({
                        allowedTeamIds: e.target.checked ? [...form.allowedTeamIds, t.teamId] : form.allowedTeamIds.filter((id) => id !== t.teamId),
                      })
                    }
                    className="size-4 shrink-0 accent-plot"
                  />
                  <span className="min-w-0 font-medium text-ink">{t.name}</span>
                  <span className="ml-auto text-caption text-muted">{t.buName}</span>
                </label>
              ))}
            </div>
            {form.allowedTeamIds.length > 0 ? (
              <button
                type="button"
                onClick={() => set({ allowedTeamIds: [] })}
                className="mt-1.5 rounded text-small font-medium text-plot underline-offset-2 hover:underline"
              >
                Clear {form.allowedTeamIds.length}
              </button>
            ) : null}
          </fieldset>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field
              id="partner-monthly-usd"
              testId="partner-monthly-usd"
              label="Monthly limit (USD)"
              type="number"
              look="figures"
              min={0}
              step="0.5"
              value={form.monthlyUsd}
              onChange={(monthlyUsd) => set({ monthlyUsd })}
            />
            <Field
              id="partner-daily-usd"
              testId="partner-daily-usd"
              label="Daily limit (USD)"
              type="number"
              look="figures"
              min={0}
              step="0.25"
              value={form.dailyUsd}
              onChange={(dailyUsd) => set({ dailyUsd })}
            />
            <Field
              id="partner-max-parallel"
              testId="partner-max-parallel"
              label="Max concurrent requests"
              type="number"
              look="figures"
              min={1}
              max={1000}
              value={form.maxParallel}
              onChange={(maxParallel) => set({ maxParallel })}
            />
          </div>
          <CheckField id="partner-autoprovision-checkbox" checked={form.autoProvision} onChange={(autoProvision) => set({ autoProvision })}>
            Auto-provision new users
          </CheckField>
          <CheckField id="partner-enabled-checkbox" checked={form.enabled} onChange={(enabled) => set({ enabled })}>
            Enable partner portal
          </CheckField>
        </section>
      </form>
    </SlideOverDrawer>
  );
}
