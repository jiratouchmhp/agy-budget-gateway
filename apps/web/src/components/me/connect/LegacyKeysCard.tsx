import { useState, type FormEvent } from 'react';
import { Download, KeyRound, TerminalSquare } from 'lucide-react';
import type { IssueKeyResponse, IssuedKey, UserNode } from '@agy/shared';
import { getMdmConfig, issuePersonalKey, revokePersonalKey, type PortalMeResponse } from '../../../api/client';
import { fill, type PortalCopy } from '../../../i18n/portalCopy';
import { useToast } from '../../ToastProvider';
import { Card } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import { Segmented } from '../../ui/KpiTabs';
import type { MyFormat } from '../format';
import { saveJson, type LaptopConnection } from './connection';
import { LegacyHelper } from './LegacyHelper';
import { manualSetup, userConfig, type ManualOs } from './legacySetup';
import { CopyButton, Disclosure } from './parts';

interface LegacyProps {
  user: UserNode;
  models: NonNullable<PortalMeResponse['effectiveAllowedModels']>;
  keys: readonly IssuedKey[];
  onKeysChanged: () => Promise<void>;
  connection: LaptopConnection;
  isDemo: boolean;
  copy: PortalCopy;
  format: MyFormat;
}

/** Keys that stay on the laptop, and the old helper. Only there while the organization still allows them. */
export function LegacyKeysCard(props: LegacyProps) {
  const tp = props.copy.portal;
  return (
    <Card span={12} flush label={tp.advancedLegacyTitle} testId="portal-advanced-legacy-access" className="overflow-hidden">
      <Disclosure
        icon={KeyRound}
        title={tp.advancedLegacyTitle}
        id="portal-advanced-legacy-toggle"
        testId="portal-advanced-legacy-toggle"
      >
        <div className="space-y-6 border-t border-line pt-5">
          <PersonalKeys {...props} />
          <LegacyHelper {...props} />
        </div>
      </Disclosure>
    </Card>
  );
}

export function useMdmDownload(copy: PortalCopy) {
  const { pushToast } = useToast();
  const tp = copy.portal;
  const [busy, setBusy] = useState(false);
  async function download(profile: 'phase1' | 'phase2') {
    setBusy(true);
    try {
      const file = profile === 'phase1' ? 'admin_settings.json' : 'admin_settings.local-helper.json';
      saveJson(file, await getMdmConfig(profile));
      pushToast({ variant: 'success', title: fill(tp.toastDownloaded, { file }) });
    } catch (err) {
      pushToast({ variant: 'error', title: tp.toastDownloadFailed, description: err instanceof Error ? err.message : tp.toastTryAgain });
    } finally {
      setBusy(false);
    }
  }
  return { busy, download };
}

function PersonalKeys({ user, models, keys, onKeysChanged, connection, copy, format }: LegacyProps) {
  const tp = copy.portal;
  const { pushToast } = useToast();
  const mdm = useMdmDownload(copy);
  const [alias, setAlias] = useState('laptop-antigravity');
  const [days, setDays] = useState('30');
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<IssueKeyResponse | null>(null);
  const [os, setOs] = useState<ManualOs>('unix');
  const [showAllKeys, setShowAllKeys] = useState(false);
  const failed = (title: string, err: unknown) =>
    pushToast({ variant: 'error', title, description: err instanceof Error ? err.message : tp.toastTryAgain });

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      setMade(
        await issuePersonalKey({
          userId: user.userId,
          alias: alias.trim() || 'laptop-antigravity',
          durationDays: Math.max(1, Math.min(90, Math.round(Number(days) || 30))),
        }),
      );
      pushToast({ variant: 'success', title: tp.toastKeyIssuedTitle, description: tp.toastKeyIssuedDesc });
      await onKeysChanged();
    } catch (err) {
      failed(tp.toastKeyCreateFailed, err);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(keyId: string) {
    try {
      await revokePersonalKey(keyId);
      pushToast({ variant: 'info', title: tp.toastKeyRevokedTitle, description: tp.toastKeyRevokedDesc });
      await onKeysChanged();
    } catch (err) {
      failed(tp.toastKeyRevokeFailed, err);
    }
  }

  const setup = manualSetup({ gatewayUrl: connection.gatewayUrl, apiKey: made?.apiKey, models });

  return (
    <div className="space-y-4" data-testid="portal-phase1">
      <div>
        <h3 className="text-body font-semibold text-ink">{tp.legacyKeySectionTitle}</h3>
        <p className="mt-0.5 text-small text-mid">{tp.legacyKeySectionHint}</p>
      </div>
      <form onSubmit={(e) => void create(e)} className="grid grid-cols-1 items-end gap-3 sm:grid-cols-[2fr_1fr_auto]">
        <div>
          <label htmlFor="portal-key-alias" className="ledger-label">
            {tp.legacyKeyAliasLabel}
          </label>
          <input id="portal-key-alias" data-testid="portal-key-alias" type="text" required value={alias} onChange={(e) => setAlias(e.target.value)} className="ledger-input" />
        </div>
        <div>
          <label htmlFor="portal-key-ttl" className="ledger-label">
            {tp.legacyKeyExpiryLabel}
          </label>
          <select id="portal-key-ttl" value={days} onChange={(e) => setDays(e.target.value)} className="ledger-input">
            {['7', '14', '30', '60', '90'].map((d) => (
              <option key={d} value={d}>
                {d} {tp.legacyKeyDaysOption}
              </option>
            ))}
          </select>
        </div>
        <button
          type="submit"
          id="btn-generate-personal-key"
          data-testid="btn-generate-personal-key"
          aria-busy={busy || undefined}
          disabled={busy || user.userStatus !== 'active'}
          className="ledger-btn-secondary"
        >
          {busy ? tp.legacyKeyGeneratingBtn : tp.legacyKeyGenerateBtn}
        </button>
      </form>

      {made ? (
        <div data-testid="portal-issued-key-box" className="anim-fade space-y-2 rounded-xl border border-status-healthy-border bg-good-soft p-3.5 text-small [--d:0ms]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-good">{tp.legacyKeyIssuedHeading}</span>
            <span className="font-mono-tabular text-caption text-mid">
              {copy.common.expires} {format.time(made.expiresAt)}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-lg border border-line bg-card px-2.5 py-1.5 text-small text-ink">{made.apiKey}</code>
            <CopyButton value={made.apiKey} copy={copy} id="btn-copy-issued-key" />
          </div>
        </div>
      ) : null}

      <div className="space-y-3 rounded-xl border border-line bg-paper p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Segmented
            label={tp.manualSetupAria}
            value={os}
            onChange={setOs}
            options={(Object.keys(setup) as ManualOs[]).map((id) => ({ id, label: setup[id].label, testId: `portal-setup-${id}` }))}
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              id="btn-download-user-config-json"
              data-testid="btn-download-user-config-json"
              onClick={() => {
                saveJson('config.json', userConfig({ gatewayUrl: connection.gatewayUrl, apiKey: made?.apiKey, models }));
                pushToast({ variant: 'success', title: fill(tp.toastDownloaded, { file: 'config.json' }) });
              }}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <Download className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              {tp.legacyDownloadConfigBtn}
            </button>
            <button
              type="button"
              id="btn-download-mdm-json"
              data-testid="btn-download-mdm-json"
              disabled={mdm.busy}
              onClick={() => void mdm.download('phase1')}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <Download className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              {mdm.busy ? tp.legacyDownloadingBtn : tp.legacyDownloadMdmBtn}
            </button>
            <CopyButton value={setup[os].code} copy={copy} label={tp.legacyCopyCommandBtn} id="btn-copy-setup-cmd" />
          </div>
        </div>
        <pre tabIndex={0} className="overflow-x-auto pb-1 text-caption leading-relaxed text-ink">
          {setup[os].code}
        </pre>
      </div>

      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-small font-semibold text-ink">
            {tp.legacyIssuedListTitle} ({keys.length})
          </p>
          {keys.length > 5 ? (
            <button
              type="button"
              data-testid="portal-toggle-all-legacy-keys"
              onClick={() => setShowAllKeys((prev) => !prev)}
              className="text-small font-medium text-plot hover:underline"
            >
              {showAllKeys ? tp.showFewerRequests : `${tp.showMoreRequests} (${keys.length})`}
            </button>
          ) : null}
        </div>
        {keys.length === 0 ? (
          <p className="mt-1 text-small text-muted">{tp.legacyIssuedEmpty}</p>
        ) : (
          <ul className="mt-1 divide-y divide-line text-small">
            {(showAllKeys ? keys : keys.slice(0, 5)).map((k) => (
              <li key={k.keyId} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <TerminalSquare className="size-4 text-muted" strokeWidth={1.75} aria-hidden="true" />
                  <code className="font-semibold text-ink">{k.keyPrefix}…</code>
                  <span className="text-mid">{k.keyAlias}</span>
                  <Chip tone={k.authPhase === 'phase2_broker' ? 'blue' : 'plain'}>
                    {k.authPhase === 'phase2_broker' ? tp.legacyKeyTypeShort : tp.legacyKeyTypeStatic}
                  </Chip>
                </span>
                {k.revokedAt ? (
                  <Chip tone="bad">{copy.common.revoked}</Chip>
                ) : (
                  <span className="flex items-center gap-3">
                    <span className="font-mono-tabular text-caption text-muted">
                      {copy.common.expires} {format.time(k.expiresAt)}
                    </span>
                    <button type="button" id={`portal-revoke-key-${k.keyId}`} onClick={() => void revoke(k.keyId)} className="ledger-btn-secondary ledger-btn-sm">
                      {tp.legacyRevokeBtn}
                    </button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
