import { useState } from 'react';
import { countOf, type IdpLiveTestResponse, type IdpSourceConfig, type IdpStatusSummary } from '@agy/shared';
import {
  ArrowUpRight,
  Building2,
  Eye,
  KeyRound,
  Pencil,
  Plug,
  RefreshCw,
  ShieldCheck,
  Star,
  Trash2,
  TriangleAlert,
  Wand2,
  X,
} from 'lucide-react';
import { cn } from '../../utils/cn';
import { IdpLiveTestChecklist } from '../identity/IdpLiveTestChecklist';
import { Card } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { MenuButton, type MenuItem } from '../ui/Menu';
import type { Tone } from '../ui/tones';
import { SCIM_UNREACHABLE_TEXT } from './AccessSourceDrawer';
import { CopyChip, Notice, useCopy } from './controls';
import {
  buildInteractiveSsoTestUrl,
  isLocalProvider,
  resolveSourceAdminSsoVerification,
  sourceTarget,
  sourceTypeLabel,
} from './signInData';
import { useWhen } from './useWhen';

export interface SourceActions {
  test: (source: IdpSourceConfig) => void;
  sync: (source: IdpSourceConfig, preview: boolean) => void;
  edit: (source: IdpSourceConfig) => void;
  openWizard: (source: IdpSourceConfig) => void;
  makePrimary: (source: IdpSourceConfig) => void;
  remove: (source: IdpSourceConfig) => void;
  toggleScim: (source: IdpSourceConfig) => void;
  rotateScimToken: (source: IdpSourceConfig) => void;
}

const TEST: Record<string, { label: string; tone: Tone }> = {
  passed: { label: 'Preflight passed', tone: 'good' },
  warning: { label: 'Preflight warnings', tone: 'warn' },
  failed: { label: 'Preflight failed', tone: 'bad' },
};

/** The value an admin has to give to the other side. */
function valueToCopy(source: IdpSourceConfig, status: IdpStatusSummary): { name: string; value: string } | null {
  if (source.provider === 'gcp_cloud_identity') {
    return status.controlPlaneServiceAccountEmail ? { name: 'Service account', value: status.controlPlaneServiceAccountEmail } : null;
  }
  if (source.provider === 'saml_sso') {
    return {
      name: 'Metadata URL',
      value: `${window.location.origin}/api/v1/auth/saml/metadata/${encodeURIComponent(source.sourceId)}`,
    };
  }
  return isLocalProvider(source.provider) ? null : { name: 'Redirect URI', value: status.oidcRedirectUri };
}

export function SourcesCard({
  status,
  sources,
  canManage,
  scimBaseUrl,
  testingId,
  syncingId,
  scimBusyId,
  scimTokens,
  onForgetToken,
  testResult,
  onCloseTest,
  actions,
  onConnect,
}: {
  status: IdpStatusSummary;
  /** Primary first. */
  sources: readonly IdpSourceConfig[];
  canManage: boolean;
  scimBaseUrl: string | null;
  testingId: string | null;
  syncingId: string | null;
  scimBusyId: string | null;
  /** New tokens by source. The server never shows them again. */
  scimTokens: Record<string, string>;
  onForgetToken: (sourceId: string) => void;
  testResult: { sourceId: string; result: IdpLiveTestResponse } | null;
  onCloseTest: () => void;
  actions: SourceActions;
  onConnect: () => void;
}) {
  const when = useWhen();
  const { copied, copy } = useCopy();
  const broken = status.sources.filter((s) => s.overallStatus === 'action_required' || s.overallStatus === 'not_configured').length;
  const testedSource = sources.find((s) => s.sourceId === (testingId ?? testResult?.sourceId)) ?? null;

  function menuFor(source: IdpSourceConfig): MenuItem[] {
    const synced = !isLocalProvider(source.provider) && source.provider !== 'saml_sso' && source.enabled;
    return [
      ...(synced
        ? [
            { id: 'sync', label: 'Sync now', icon: RefreshCw, disabled: Boolean(syncingId), onSelect: () => actions.sync(source, false) },
            { id: 'preview', label: 'Preview sync', icon: Eye, disabled: Boolean(syncingId), onSelect: () => actions.sync(source, true) },
          ]
        : []),
      { id: 'edit', label: 'Edit settings', icon: Pencil, onSelect: () => actions.edit(source) },
      { id: 'wizard', label: 'Open setup wizard', icon: Wand2, onSelect: () => actions.openWizard(source) },
      ...(source.isPrimary ? [] : [{ id: 'primary', label: 'Make primary', icon: Star, onSelect: () => actions.makePrimary(source) }]),
      ...(!source.isPrimary && sources.length > 1
        ? [{ id: 'remove', label: 'Remove provider', icon: Trash2, danger: true, onSelect: () => actions.remove(source) }]
        : []),
    ];
  }

  return (
    <Card
      span={12}
      flush
      icon={Plug}
      tone={broken > 0 ? 'warn' : 'blue'}
      title="Identity providers"
      finding={sources.length === 0 ? null : broken > 0 ? `**${broken} of ${sources.length}** need attention.` : `${sources.length} connected.`}
      info="Identity providers used for user authentication, directory sync, and group role mapping."
    >
      {sources.length === 0 ? (
        <EmptyArt
          size="sm"
          scene="list"
          title="No identity providers configured"
          detail="Connect Google Workspace, Microsoft Entra ID, Okta, or SAML 2.0 so users can sign in with corporate accounts."
          action={
            canManage ? (
              <button type="button" onClick={onConnect} className="ledger-btn-secondary">
                Connect identity provider
              </button>
            ) : undefined
          }
        />
      ) : (
        <ul data-testid="idp-sources-list" className="divide-y divide-line border-t border-line">
          {sources.map((source) => {
            const item = status.sources.find((s) => s.sourceId === source.sourceId);
            const outside = !isLocalProvider(source.provider);
            const type = sourceTypeLabel(source.provider);
            const attention = item?.overallStatus === 'action_required' || item?.overallStatus === 'not_configured';
            const test = TEST[source.lastLiveTestStatus ?? ''];
            const toCopy = valueToCopy(source, status);
            const verification = outside
              ? resolveSourceAdminSsoVerification(source, item, status)
              : { verifiedAt: null, verifiedEmail: null };
            const ssoTestHref = outside && source.enabled ? buildInteractiveSsoTestUrl(source, '/access') : null;

            return (
              <li key={source.sourceId} data-testid={`idp-source-row-${source.sourceId}`} className="px-[18px] py-4">
                <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
                  <IconTile icon={outside ? Building2 : KeyRound} tone={attention ? 'warn' : source.enabled ? 'blue' : 'plain'} />
                  <div className="min-w-0 flex-1 basis-56">
                    <p className="flex flex-wrap items-center gap-1.5">
                      <span className="text-body font-semibold text-secondary-ink">{source.name}</span>
                      {source.isPrimary ? <Chip tone="blue">Primary</Chip> : <Chip>Priority {source.priority}</Chip>}
                      {source.provider === 'saml_sso' ? <Chip tone="plain">SAML 2.0</Chip> : null}
                      {source.enabled ? null : <Chip>Off</Chip>}
                      {attention ? <Chip tone="warn">{item?.overallStatus === 'not_configured' ? 'Incomplete' : 'Needs attention'}</Chip> : null}
                    </p>
                    <p className="mt-0.5 text-small break-words text-mid">
                      {[
                        source.name.trim().toLowerCase() === type.toLowerCase() ? '' : type,
                        sourceTarget(source, item),
                        source.allowedDomains.map((d) => `@${d}`).join(', '),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      {item ? <Chip>{countOf(item.linkedUsersCount, 'account', 'accounts')}</Chip> : null}
                      {outside && source.enabled ? (
                        verification.verifiedAt ? (
                          <span data-testid={`source-sso-verified-${source.sourceId}`}>
                            <Chip
                              tone="good"
                              icon={ShieldCheck}
                              title={`Verified admin SSO ${when.time(verification.verifiedAt)}${verification.verifiedEmail ? ` by ${verification.verifiedEmail}` : ''}`}
                            >
                              Verified admin SSO
                              {verification.verifiedEmail ? ` · ${verification.verifiedEmail}` : ''}
                              {`, ${when.ago(verification.verifiedAt)}`}
                            </Chip>
                          </span>
                        ) : (
                          <span data-testid={`source-sso-unverified-${source.sourceId}`}>
                            <Chip tone="warn" icon={TriangleAlert}>
                              Needs live SSO test
                            </Chip>
                          </span>
                        )
                      ) : null}
                      {outside && source.provider !== 'saml_sso' ? (
                        <Chip title={source.lastSyncAt ? when.time(source.lastSyncAt) : undefined}>
                          {source.lastSyncAt ? `Synced ${when.ago(source.lastSyncAt)}` : 'Not synced yet'}
                        </Chip>
                      ) : null}
                      <Chip tone={test?.tone} title={source.lastLiveTestAt ? when.time(source.lastLiveTestAt) : undefined}>
                        {test ? `${test.label}${source.lastLiveTestAt ? `, ${when.ago(source.lastLiveTestAt)}` : ''}` : 'Not tested'}
                      </Chip>
                      {toCopy ? (
                        <CopyChip
                          testId={`copy-target-${source.sourceId}`}
                          name={toCopy.name}
                          value={toCopy.value}
                          copied={copied === `target-${source.sourceId}`}
                          onCopy={() => copy(`target-${source.sourceId}`, toCopy.value)}
                        />
                      ) : null}
                    </div>
                  </div>
                  {canManage ? (
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {ssoTestHref ? (
                        <a
                          href={ssoTestHref}
                          data-testid={`btn-sso-test-source-${source.sourceId}`}
                          className="ledger-btn-secondary ledger-btn-sm"
                        >
                          Test live SSO
                          <ArrowUpRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                        </a>
                      ) : null}
                      <button
                        type="button"
                        data-testid={`btn-live-test-source-${source.sourceId}`}
                        disabled={Boolean(testingId)}
                        onClick={() => actions.test(source)}
                        className="ledger-btn-secondary ledger-btn-sm"
                      >
                        {testingId === source.sourceId ? 'Running…' : 'Run preflight'}
                      </button>
                      <MenuButton label={`More actions for ${source.name}`} icon items={menuFor(source)} />
                    </div>
                  ) : null}
                </div>

                {outside ? (
                  <ScimRow
                    source={source}
                    scimBaseUrl={scimBaseUrl}
                    canManage={canManage}
                    busy={scimBusyId === source.sourceId}
                    token={scimTokens[source.sourceId]}
                    copied={copied}
                    copy={copy}
                    actions={actions}
                    onForgetToken={() => onForgetToken(source.sourceId)}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {testingId || testResult ? (
        <div data-testid="idp-hero-inline-live-test" className="border-t border-line p-[18px]">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h3 className="text-body font-semibold text-secondary-ink">Preflight check{testedSource ? `: ${testedSource.name}` : ''}</h3>
            <button type="button" data-testid="btn-close-inline-live-test" onClick={onCloseTest} className="ledger-btn-secondary ledger-btn-sm">
              Close
            </button>
          </div>
          <IdpLiveTestChecklist
            result={testResult && (!testingId || testResult.sourceId === testingId) ? testResult.result : null}
            loading={Boolean(testingId)}
            onRerun={testedSource ? () => actions.test(testedSource) : undefined}
            compact
          />
        </div>
      ) : null}
    </Card>
  );
}

/** Lets the other side add and remove people by itself. */
function ScimRow({
  source,
  scimBaseUrl,
  canManage,
  busy,
  token,
  copied,
  copy,
  actions,
  onForgetToken,
}: {
  source: IdpSourceConfig;
  scimBaseUrl: string | null;
  canManage: boolean;
  busy: boolean;
  token: string | undefined;
  copied: string | null;
  copy: (key: string, value: string) => void;
  actions: SourceActions;
  onForgetToken: () => void;
}) {
  const [showWhy, setShowWhy] = useState(false);
  const state: { label: string; tone: Tone } = !source.scimEnabled
    ? { label: 'Off', tone: 'plain' }
    : !scimBaseUrl
      ? { label: 'Not reachable', tone: 'warn' }
      : source.scimTokenConfigured
        ? { label: 'Active', tone: 'good' }
        : { label: 'Token required', tone: 'warn' };
  const id = source.sourceId;
  return (
    <div data-testid={`scim-panel-${id}`} className="mt-3 space-y-2.5 rounded-xl bg-paper px-3.5 py-2.5 sm:ml-[50px]">
      <div className="flex flex-wrap items-center gap-2 text-small">
        <span className="font-medium text-ink">SCIM provisioning</span>
        <Chip tone={state.tone}>{state.label}</Chip>
        {scimBaseUrl ? (
          <CopyChip testId={`copy-scim-url-${id}`} name="Endpoint URL" value={scimBaseUrl} copied={copied === `scim-${id}`} onCopy={() => copy(`scim-${id}`, scimBaseUrl)} />
        ) : (
          <button
            type="button"
            aria-expanded={showWhy}
            onClick={() => setShowWhy((v) => !v)}
            className="rounded text-small font-medium text-plot underline-offset-2 hover:underline"
          >
            Why is it unavailable?
          </button>
        )}
        {canManage ? (
          <span className="ml-auto flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid={`btn-rotate-scim-token-${id}`}
              disabled={busy}
              onClick={() => actions.rotateScimToken(source)}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              {busy ? 'Updating…' : source.scimTokenConfigured ? 'Rotate token' : 'Generate token'}
            </button>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(source.scimEnabled)}
              aria-label={`SCIM provisioning for ${source.name}`}
              data-testid={`toggle-scim-${id}`}
              disabled={busy}
              onClick={() => actions.toggleScim(source)}
              className="grid min-h-10 place-items-center px-1 disabled:opacity-60 sm:min-h-7"
            >
              <span className={cn('block h-5 w-9 rounded-full p-0.5 transition-colors duration-200', source.scimEnabled ? 'bg-plot-fill' : 'bg-line-strong')}>
                <span className={cn('block size-4 rounded-full bg-white shadow-sm transition-transform duration-200', source.scimEnabled && 'translate-x-4')} />
              </span>
            </button>
          </span>
        ) : null}
      </div>
      {!scimBaseUrl ? (
        <p data-testid={`scim-unreachable-${id}`} hidden={!showWhy} className="text-small text-mid">
          {SCIM_UNREACHABLE_TEXT}
        </p>
      ) : null}
      {token ? (
        <Notice
          tone="good"
          role="status"
          testId={`scim-token-reveal-${id}`}
          action={
            <span className="flex items-center gap-1.5">
              <button type="button" data-testid={`btn-copy-scim-token-${id}`} onClick={() => copy(`token-${id}`, token)} className="ledger-btn-secondary ledger-btn-sm">
                {copied === `token-${id}` ? 'Copied' : 'Copy token'}
              </button>
              <button
                type="button"
                aria-label="Dismiss one-time SCIM token"
                onClick={onForgetToken}
                className="grid size-10 place-items-center rounded-lg text-mid transition-colors hover:bg-well hover:text-ink sm:size-8"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </span>
          }
        >
          <p className="font-semibold">Copy this token now. You cannot see it again.</p>
          <code className="mt-1.5 block overflow-x-auto rounded-lg border border-line bg-card px-2.5 py-1.5 text-caption select-all">{token}</code>
        </Notice>
      ) : null}
    </div>
  );
}
