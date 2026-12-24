import type { IdpProvider, IdpSyncResult, OnboardingHierarchySummary } from '@agy/shared';
import { FolderSync, KeyRound, RefreshCw, ShieldCheck, UserPlus } from 'lucide-react';
import { formatDateTime, formatIdpProviderLabel, formatSyncModeLabel } from '../../utils/format';
import { PasswordInput } from '../auth/PasswordInput';
import { Callout } from '../ui/Callout';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { CountUp } from '../ui/CountUp';
import { LaptopsCard } from './LaptopsCard';
import { AddPersonButton, NewPeople } from './NewPeople';
import { CheckRow, Disclosure, Field } from './parts';
import { PeopleCard } from './PeopleCard';
import { isStandaloneProvider } from './types';
import { MIN_PASSWORD, type PeopleStep } from './usePeopleStep';

export function SetupStepActivate({
  people,
  provider,
  citizen,
  ruleCount,
  summary,
  canRetirePassword,
  verifiedAt,
  verifiedEmail,
  addresses,
}: {
  people: PeopleStep;
  provider: IdpProvider;
  citizen: boolean;
  /** Group rules in use, or null when roles are set in this console. */
  ruleCount: number | null;
  summary: OnboardingHierarchySummary | undefined;
  /** Google sign-in in front of the console has no setup password to turn off. */
  canRetirePassword: boolean;
  /** When an administrator last proved that company sign-in works. */
  verifiedAt: string | null;
  verifiedEmail: string | null;
  addresses: { gateway: string; broker: string; portal: string; home: string };
}) {
  const local = isStandaloneProvider(provider);
  const isSaml = provider === 'saml_sso';
  const teams = summary?.teams ?? [];
  const verified = Boolean(verifiedAt?.trim());

  return (
    <div data-testid="onboarding-step-4" className="space-y-[18px]">
      {local ? (
        <Card
          icon={UserPlus}
          title="Add your first people"
          finding="Platform sign-in is active. You can also invite people or connect Google Workspace, Entra ID, Okta, or SAML 2.0 later."
          action={<AddPersonButton people={people} />}
        >
          {people.rows.length > 0 ? <NewPeople people={people} teams={teams} withPassword /> : null}
        </Card>
      ) : isSaml ? (
        <Card
          testId="onboarding-idp-sync-card"
          icon={ShieldCheck}
          title="SAML 2.0 sign-in ready"
          finding={
            ruleCount === null
              ? 'Roles are managed in this console — no directory group mapping is required to finish setup.'
              : `Mapped to **${ruleCount} ${ruleCount === 1 ? 'group rule' : 'group rules'}**.`
          }
          info="SAML 2.0 creates or links accounts on first sign-in. You can also turn on SCIM push provisioning in Identity & Access."
        >
          <p className="text-small text-mid">
            Finish setup to stay in Hybrid mode, then open <strong className="font-semibold text-ink">Identity &amp; Access</strong> to run a live{' '}
            <strong className="font-semibold text-ink">Test SSO Sign-In</strong> before disabling platform passwords.
          </p>
        </Card>
      ) : (
        <Card
          testId="onboarding-idp-sync-card"
          icon={FolderSync}
          title={`Sync from ${formatIdpProviderLabel(provider)}`}
          finding={
            ruleCount === null
              ? 'Roles are managed in this console — no directory group mapping is required to finish setup.'
              : `Brings in the members of **${ruleCount} mapped ${ruleCount === 1 ? 'group' : 'groups'}**.`
          }
          info="People who left your directory lose access. After setup this runs by itself."
          action={
            <button
              type="button"
              id="btn-onboarding-sync-idp-users"
              data-testid="btn-onboarding-sync-idp-users"
              disabled={people.syncing}
              onClick={() => void people.sync()}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <RefreshCw className={`size-3.5 ${people.syncing ? 'animate-spin' : ''}`} strokeWidth={1.75} aria-hidden="true" />
              {people.syncing ? 'Syncing…' : 'Sync now'}
            </button>
          }
        >
          {people.syncResult ? <SyncResult result={people.syncResult} /> : null}
        </Card>
      )}

      <PeopleCard people={people} summary={summary} />

      {!local ? (
        <Disclosure
          testId="onboarding-exception-users-details"
          icon={UserPlus}
          title="Add someone outside your directory"
          finding={people.rows.length > 0 ? `${people.rows.length} not saved yet` : 'For a contractor or a backup account'}
        >
          <div className="space-y-3 px-[18px] pb-[18px]">
            <AddPersonButton people={people} />
            <NewPeople people={people} teams={teams} withPassword={false} />
          </div>
        </Disclosure>
      ) : null}

      <LaptopsCard
        people={people}
        citizen={citizen}
        gateway={addresses.gateway}
        broker={addresses.broker}
        portal={addresses.portal}
        shareLink={local ? addresses.portal : addresses.home}
      />

      {local ? (
        <Card
          testId="onboarding-standalone-password-card"
          icon={KeyRound}
          tone="plain"
          title="Replace the setup password (optional)"
          info="Changes your own password when you finish setup. Leave it empty to keep the one you signed in with."
        >
          <Field id="onboarding-new-admin-password" label={`New password (at least ${MIN_PASSWORD} characters)`} className="max-w-md">
            <PasswordInput
              id="onboarding-new-admin-password"
              minLength={MIN_PASSWORD}
              autoComplete="new-password"
              value={people.adminPassword}
              onChange={(e) => people.setAdminPassword(e.target.value)}
              showLabel="Show password"
              hideLabel="Hide password"
            />
          </Field>
        </Card>
      ) : canRetirePassword ? (
        <Card
          testId="onboarding-bootstrap-handoff"
          icon={KeyRound}
          tone="plain"
          title="Platform password transition"
          info="Platform passwords remain active in Hybrid mode until an organization administrator completes a live SSO sign-in test so nobody is locked out."
        >
          <CheckRow
            id="onboarding-retire-bootstrap"
            checked={people.retirePassword}
            onChange={people.setRetirePassword}
            disabled={!verified}
            detail={
              verified ? (
                <span data-testid="onboarding-sso-verified-meta" className="block text-caption font-medium text-good">
                  Corporate SSO proved by {verifiedEmail || 'an organization administrator'} on {formatDateTime(verifiedAt)}
                </span>
              ) : (
                <span className="block text-caption font-medium text-mid">
                  Leave unchecked to finish in Hybrid mode, then run Test SSO Sign-In and switch to IdP-Only in Identity &amp; Access.
                </span>
              )
            }
          >
            Disable Platform Auth (switch to IdP-Only) when setup finishes
          </CheckRow>
        </Card>
      ) : null}
    </div>
  );
}

function SyncResult({ result }: { result: IdpSyncResult }) {
  const figures = [
    { label: 'Groups', value: result.groupsDiscovered },
    { label: 'Added', value: result.usersCreated },
    { label: 'Updated', value: result.usersUpdated },
    { label: 'Keys revoked', value: result.keysRevoked },
  ];
  const mode = result.syncMode;
  return (
    <div data-testid="onboarding-sync-result" className="space-y-3">
      <Chip tone={mode === 'directory_api_live' ? 'good' : mode === 'jit_claims_only' ? 'warn' : 'plain'}>{formatSyncModeLabel(mode)}</Chip>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {figures.map((f) => (
          <div key={f.label} className="anim-pop rounded-xl bg-well/70 px-3.5 py-3">
            <dt className="text-small text-mid">{f.label}</dt>
            <dd className="font-mono-tabular text-title font-semibold text-secondary-ink">
              <CountUp value={f.value} format={(n) => Math.round(n).toLocaleString('en-US')} />
            </dd>
          </div>
        ))}
      </dl>
      {result.warning || result.actionRequired ? (
        <Callout tone="warn" testId="onboarding-sync-action-required" title={result.warning || undefined}>
          {result.actionRequired ? <p>{result.actionRequired}</p> : null}
        </Callout>
      ) : null}
    </div>
  );
}
