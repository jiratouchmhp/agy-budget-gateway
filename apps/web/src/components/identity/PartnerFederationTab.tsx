import { useEffect, useState } from 'react';
import type { OpsCapabilities, PartnerFederationConfig, PartnerVerificationMethod } from '@agy/shared';
import { Code, Globe, Pencil, Plus, Trash2, UserCheck } from 'lucide-react';
import { deletePartnerConfig, getOpsSettings, updateOpsSettings } from '../../api/client';
import { formatDisplayCurrency, pluralize } from '../../utils/format';
import { ToggleSwitch } from '../settings/SettingsShared';
import { useToast } from '../ToastProvider';
import { Chip, IconTile } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { EmptyArt } from '../ui/EmptyArt';
import { Table, Th } from '../ui/Table';
import { PartnerDrawer, type PartnerTeamOption } from './PartnerDrawer';
import { PartnerSnippetDrawer } from './PartnerSnippetDrawer';

export interface PartnerFederationTabProps {
  partners: PartnerFederationConfig[];
  allTeamsFlat: PartnerTeamOption[];
  defaultTeamId?: string | null;
  canManagePartners: boolean;
  capabilities?: OpsCapabilities | null;
  /** Optional initial value for unit tests; synced from ops settings on mount. */
  initialRequireCitizenIdDedup?: boolean;
  onRefresh: () => Promise<void>;
}

const METHODS: Record<PartnerVerificationMethod, string> = {
  jwks_url: 'JWKS URL',
  public_key_pem: 'Static public key (PEM)',
  hmac_secret: 'Shared secret (HMAC)',
};

/** Outside portals, for example ThaID, that may send people here already signed in. */
export function PartnerFederationTab({
  partners,
  allTeamsFlat,
  defaultTeamId = null,
  canManagePartners,
  capabilities = null,
  initialRequireCitizenIdDedup,
  onRefresh,
}: PartnerFederationTabProps) {
  const { pushToast } = useToast();
  const [form, setForm] = useState<{ partner: PartnerFederationConfig | null } | null>(null);
  const [codeFor, setCodeFor] = useState<PartnerFederationConfig | null>(null);
  const [toDelete, setToDelete] = useState<PartnerFederationConfig | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [citizenDedup, setCitizenDedup] = useState<boolean>(Boolean(initialRequireCitizenIdDedup));
  const [settingsUpdatedAt, setSettingsUpdatedAt] = useState<string | undefined>(undefined);
  const [loadingDedup, setLoadingDedup] = useState(initialRequireCitizenIdDedup === undefined);
  const [savingDedup, setSavingDedup] = useState(false);
  const baseUrl = (capabilities?.setupBaseUrl?.replace(/\/api\/v1\/setup\/?$/, '') || window.location.origin).replace(/\/+$/, '');

  useEffect(() => {
    if (initialRequireCitizenIdDedup !== undefined) return;
    let active = true;
    getOpsSettings()
      .then((ops) => {
        if (!active) return;
        setCitizenDedup(Boolean(ops.requireCitizenIdDedup));
        setSettingsUpdatedAt(ops.updatedAt);
      })
      .catch(() => {
        // Keep fallback state if ops settings are not readable for this role.
      })
      .finally(() => {
        if (active) setLoadingDedup(false);
      });
    return () => {
      active = false;
    };
  }, [initialRequireCitizenIdDedup]);

  async function handleToggleCitizenDedup(next: boolean) {
    if (!canManagePartners || savingDedup) return;
    setSavingDedup(true);
    try {
      const updated = await updateOpsSettings({
        requireCitizenIdDedup: next,
        expectedUpdatedAt: settingsUpdatedAt,
      });
      setCitizenDedup(Boolean(updated.requireCitizenIdDedup));
      setSettingsUpdatedAt(updated.updatedAt);
      pushToast({
        variant: 'success',
        title: next ? 'One grant per person enabled' : 'One grant per person disabled',
        description: next
          ? 'Verified national ID claims are now deduplicated across sign-in emails.'
          : 'Sign-in accounts are no longer deduplicated by national ID claim.',
      });
      await onRefresh();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not update deduplication setting',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setSavingDedup(false);
    }
  }

  async function remove() {
    if (!toDelete) return;
    setDeleting(true);
    try {
      await deletePartnerConfig(toDelete.partnerId);
      pushToast({ variant: 'info', title: `Removed "${toDelete.name}"` });
      setToDelete(null);
      await onRefresh();
    } catch (err) {
      pushToast({ variant: 'error', title: 'Could not remove the portal', description: err instanceof Error ? err.message : 'Try again in a moment.' });
    } finally {
      setDeleting(false);
    }
  }

  const addButton = canManagePartners ? (
    <button type="button" id="btn-add-partner" data-testid="btn-add-partner" onClick={() => setForm({ partner: null })} className="ledger-btn-secondary">
      <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
      Add portal
    </button>
  ) : null;

  return (
    <div data-testid="partner-federation-section" className="space-y-4">
      <div
        data-testid="partner-citizen-dedup-card"
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-paper px-4 py-3"
      >
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <IconTile icon={UserCheck} tone={citizenDedup ? 'blue' : 'plain'} size="sm" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-small font-semibold text-secondary-ink">One grant per person</p>
              <Chip tone={citizenDedup ? 'good' : 'plain'}>{citizenDedup ? 'On' : 'Off'}</Chip>
            </div>
            <p className="mt-0.5 text-caption text-mid">
              Deduplicate verified national ID claims at sign-in so users cannot claim multiple grants with different email addresses.
            </p>
          </div>
        </div>
        {canManagePartners ? (
          <ToggleSwitch
            id="toggle-require-citizen-dedup"
            testId="toggle-require-citizen-dedup"
            label="One grant per person"
            checked={citizenDedup}
            disabled={savingDedup || loadingDedup}
            onChange={(next) => void handleToggleCitizenDedup(next)}
          />
        ) : null}
      </div>

      {partners.length === 0 ? (
        <EmptyArt
          size="sm"
          scene="list"
          title="No partner portals configured"
          detail="Connect a trusted portal such as ThaID for federated sign-in."
          action={addButton}
        />
      ) : (
        <div className="space-y-3">
          {addButton ? <div className="flex justify-end">{addButton}</div> : null}
          <div>
            <Table label="Partner portals" minWidth={820}>
              <thead>
                <tr>
                  <Th>Portal</Th>
                  <Th>Issuer</Th>
                  <Th>Verification</Th>
                  <Th>Default team</Th>
                  <Th>Default limits</Th>
                  <Th align="right">Action</Th>
                </tr>
              </thead>
              <tbody>
                {partners.map((p) => {
                  const team = allTeamsFlat.find((t) => t.teamId === p.defaultTeamId);
                  const key = p.verificationMethod === 'jwks_url' ? p.jwksUrl : p.verificationMethod === 'hmac_secret' ? p.secretEnvVar : null;
                  const others = p.allowedTeamIds?.length ?? 0;
                  return (
                    <tr key={p.partnerId} data-testid={`partner-row-${p.partnerId}`}>
                      <td>
                        <div className="flex items-center gap-2.5">
                          <IconTile icon={Globe} size="sm" tone={p.enabled ? 'blue' : 'plain'} />
                          <div>
                            <p className="flex flex-wrap items-center gap-1.5 font-medium text-ink">
                              {p.name}
                              {p.enabled ? null : <Chip>Off</Chip>}
                            </p>
                            <p className="font-code text-caption text-muted">{p.partnerId}</p>
                          </div>
                        </div>
                      </td>
                      <td className="max-w-[220px]">
                        <p className="truncate text-ink" title={p.issuer}>
                          {p.issuer}
                        </p>
                        <p className="truncate text-caption text-muted" title={p.audience}>
                          For {p.audience}
                        </p>
                      </td>
                      <td className="max-w-[200px]">
                        <p className="text-ink">{METHODS[p.verificationMethod]}</p>
                        {key ? (
                          <p className="truncate font-code text-caption text-muted" title={key}>
                            {key}
                          </p>
                        ) : null}
                      </td>
                      <td>
                        <p className="text-ink">{team?.name ?? 'Default team'}</p>
                        <p className="text-caption text-muted">
                          Claim {p.citizenIdClaim}
                          {others > 0 ? ` · +${pluralize(others, 'allowed team')}` : ''}
                        </p>
                      </td>
                      <td className="whitespace-nowrap">
                        <p className="font-mono-tabular text-ink">
                          {formatDisplayCurrency(p.defaultMonthlyUsdLimit)}/mo · {formatDisplayCurrency(p.defaultDailyUsdLimit)}/day
                        </p>
                        <p className="text-caption text-muted">
                          Max {p.maxParallelRequests} concurrent · {p.allowAutoProvision ? 'auto-provisioning on' : 'pre-provisioned only'}
                        </p>
                      </td>
                      <td className="text-right whitespace-nowrap">
                        <span className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            data-testid={`snippet-partner-${p.partnerId}`}
                            onClick={() => setCodeFor(p)}
                            aria-label={`Code for ${p.name}`}
                            className="ledger-btn-secondary ledger-btn-sm"
                          >
                            <Code className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                            Code
                          </button>
                          {canManagePartners ? (
                            <>
                              <button
                                type="button"
                                data-testid={`edit-partner-${p.partnerId}`}
                                onClick={() => setForm({ partner: p })}
                                aria-label={`Edit ${p.name}`}
                                title="Edit"
                                className="grid size-10 place-items-center rounded-lg text-mid transition-colors hover:bg-well hover:text-ink sm:size-8"
                              >
                                <Pencil className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                data-testid={`delete-partner-${p.partnerId}`}
                                onClick={() => setToDelete(p)}
                                aria-label={`Remove ${p.name}`}
                                title="Remove"
                                className="grid size-10 place-items-center rounded-lg text-mid transition-colors hover:bg-bad-soft hover:text-bad sm:size-8"
                              >
                                <Trash2 className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                              </button>
                            </>
                          ) : null}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          </div>
        </div>
      )}

      <PartnerSnippetDrawer
        partner={codeFor}
        baseUrl={baseUrl}
        methodLabel={codeFor ? METHODS[codeFor.verificationMethod] : ''}
        onClose={() => setCodeFor(null)}
      />
      <PartnerDrawer
        open={form !== null}
        partner={form?.partner ?? null}
        teams={allTeamsFlat}
        defaultTeamId={defaultTeamId}
        onClose={() => setForm(null)}
        onSaved={onRefresh}
      />
      {toDelete ? (
        <Dialog
          title={`Remove "${toDelete.name}"?`}
          icon={Trash2}
          tone="bad"
          busy={deleting}
          onClose={() => setToDelete(null)}
          testId="delete-partner-dialog"
          footer={
            <>
              <button type="button" disabled={deleting} onClick={() => setToDelete(null)} className="ledger-btn-secondary">
                Cancel
              </button>
              <button
                type="button"
                data-testid={`confirm-delete-partner-${toDelete.partnerId}`}
                disabled={deleting}
                onClick={() => void remove()}
                className="ledger-btn-danger"
              >
                {deleting ? 'Removing…' : 'Remove portal'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            Users will no longer be able to sign in from this portal. Existing accounts will remain active.
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}
