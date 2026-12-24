import { useState } from 'react';
import type { OpsCapabilities, PartnerFederationConfig, PartnerVerificationMethod } from '@agy/shared';
import { Code, Globe, Pencil, Plus, Trash2 } from 'lucide-react';
import { deletePartnerConfig } from '../../api/client';
import { formatDisplayCurrency, pluralize } from '../../utils/format';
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
  onRefresh: () => Promise<void>;
}

const METHODS: Record<PartnerVerificationMethod, string> = {
  jwks_url: 'Public keys at an address',
  public_key_pem: 'One public key',
  hmac_secret: 'Shared secret',
};

/** Outside portals, for example ThaID, that may send people here already signed in. */
export function PartnerFederationTab({
  partners,
  allTeamsFlat,
  defaultTeamId = null,
  canManagePartners,
  capabilities = null,
  onRefresh,
}: PartnerFederationTabProps) {
  const { pushToast } = useToast();
  const [form, setForm] = useState<{ partner: PartnerFederationConfig | null } | null>(null);
  const [codeFor, setCodeFor] = useState<PartnerFederationConfig | null>(null);
  const [toDelete, setToDelete] = useState<PartnerFederationConfig | null>(null);
  const [deleting, setDeleting] = useState(false);
  const baseUrl = (capabilities?.setupBaseUrl?.replace(/\/api\/v1\/setup\/?$/, '') || window.location.origin).replace(/\/+$/, '');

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
    <div data-testid="partner-federation-section">
      {partners.length === 0 ? (
        <EmptyArt
          size="sm"
          scene="list"
          title="No portal yet"
          detail="Let a portal such as ThaID send people here without a second sign-in."
          action={addButton}
        />
      ) : (
        <div className="space-y-3">
          {addButton ? <div className="flex justify-end">{addButton}</div> : null}
          <div>
            <Table label="Portals" minWidth={820}>
              <thead>
                <tr>
                  <Th>Portal</Th>
                  <Th>Issuer</Th>
                  <Th>Signature</Th>
                  <Th>Team</Th>
                  <Th>Cap for each person</Th>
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
                        <p className="text-ink">{team?.name ?? 'The default team'}</p>
                        <p className="text-caption text-muted">
                          ID from {p.citizenIdClaim}
                          {others > 0 ? `, ${pluralize(others, 'more team')}` : ''}
                        </p>
                      </td>
                      <td className="whitespace-nowrap">
                        <p className="font-mono-tabular text-ink">
                          {formatDisplayCurrency(p.defaultMonthlyUsdLimit)} a month, {formatDisplayCurrency(p.defaultDailyUsdLimit)} a day
                        </p>
                        <p className="text-caption text-muted">
                          {pluralize(p.maxParallelRequests, 'request')} at once, {p.allowAutoProvision ? 'new people welcome' : 'known people only'}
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
          <p className="text-body text-mid">People can no longer come here from this portal. Their accounts stay.</p>
        </Dialog>
      ) : null}
    </div>
  );
}
