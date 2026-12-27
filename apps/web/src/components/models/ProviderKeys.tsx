import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  describeProviderKeys,
  type ModelCatalogEntry,
  type OpsSettings,
  type ProviderCredential,
  type ProviderCredentialTestResponse,
} from '@agy/shared';
import { CircleCheck, KeyRound, Trash2, TriangleAlert } from 'lucide-react';
import {
  ApiError,
  deleteProviderCredential,
  getModels,
  getOpsSettings,
  getProviderCredentials,
  testProviderCredential,
} from '../../api/client';
import { useSession } from '../../session';
import { formatLatency, formatProviderLabel, pluralize } from '../../utils/format';
import { KeyPolicyCard } from '../guardrails/SmallCards';
import { useToast } from '../ToastProvider';
import { Legend, SplitBar } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { colorFor } from '../ui/colors';
import { Dialog } from '../ui/Dialog';
import { EmptyArt } from '../ui/EmptyArt';
import { MenuButton, type MenuItem } from '../ui/Menu';
import { LoadError, Skeleton } from '../ui/Page';
import { AddKeyDrawer } from './keys/AddKeyDrawer';
import { EditKeyDrawer } from './keys/EditKeyDrawer';
import { DaysRing, EndlessRing, KeyFrame, checkedText, expiresText, expiryBadgeOf, stateOf } from './keys/KeyCard';
import { ReplaceKeyDrawer } from './keys/ReplaceKeyDrawer';
import { daysLeft, storageModeLabel } from './keys/keyRules';

/** How the gateway gets into each vendor: one card per key, with its state and the days it has left. */
export function ProviderKeys({
  canManage,
  vaultAllowed: vaultAllowedAtStart,
  gcpProjectId,
  addOpen,
  onAddOpenChange,
}: {
  canManage: boolean;
  vaultAllowed?: boolean;
  gcpProjectId: string | null;
  addOpen: boolean;
  onAddOpenChange: (open: boolean) => void;
}) {
  const { pushToast } = useToast();
  const { can, capabilities, role } = useSession();
  const canEditKeyPolicy =
    can.canManageSettingsAndGuardrails || (!role && capabilities.authMode === 'dev_open');
  const canViewKeyPolicy =
    canEditKeyPolicy || can.canViewSettingsReadOnly;
  const [keys, setKeys] = useState<ProviderCredential[] | null>(null);
  const [vaultAllowed, setVaultAllowed] = useState(vaultAllowedAtStart ?? false);
  const [opsSettings, setOpsSettings] = useState<OpsSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [models, setModels] = useState<ModelCatalogEntry[] | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [vertexTest, setVertexTest] = useState<ProviderCredentialTestResponse | null>(null);
  const [replacing, setReplacing] = useState<ProviderCredential | null>(null);
  const [editing, setEditing] = useState<ProviderCredential | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProviderCredential | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadOpsSettings = useCallback(async () => {
    if (!canViewKeyPolicy) return;
    try {
      const next = await getOpsSettings();
      setOpsSettings(next);
      setVaultAllowed(next.allowManagedVaultApiKeys ?? true);
    } catch {
      // Optional policy card; credential list still renders cleanly.
    }
  }, [canViewKeyPolicy]);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [res, modelList, ops] = await Promise.all([
        getProviderCredentials(),
        getModels().catch(() => null),
        canViewKeyPolicy ? getOpsSettings().catch(() => null) : Promise.resolve(null),
      ]);
      setKeys(res.credentials.filter((c) => c.storageMode !== 'gcp_adc_keyless'));
      setVaultAllowed(res.allowManagedVaultApiKeys);
      if (modelList !== null) setModels(modelList);
      if (ops !== null) setOpsSettings(ops);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Please try again.');
    }
  }, [canViewKeyPolicy]);

  useEffect(() => {
    void load();
  }, [load]);

  const { onVertex, byKey } = useMemo(() => {
    const byKey = new Map<string, ModelCatalogEntry[]>();
    const onVertex: ModelCatalogEntry[] = [];
    for (const m of models ?? []) {
      if (m.credentialId) byKey.set(m.credentialId, [...(byKey.get(m.credentialId) ?? []), m]);
      else if (m.deploymentBackend !== 'external_provider_key' && m.deploymentBackend !== 'openai_compatible_custom') onVertex.push(m);
    }
    return { onVertex, byKey };
  }, [models]);

  async function testVertex() {
    setTestingId('vertex');
    try {
      const res = await testProviderCredential({ provider: 'google', storageMode: 'gcp_adc_keyless', persistStatus: false });
      setVertexTest(res);
      pushToast({
        variant: res.ok ? 'success' : 'warning',
        title: res.ok ? 'Google Cloud access verified' : 'Google Cloud access failed',
        description: res.message,
      });
    } catch (err) {
      pushToast({ variant: 'error', title: 'Connection test failed', description: err instanceof Error ? err.message : 'Please try again.' });
    } finally {
      setTestingId(null);
    }
  }

  async function testKey(c: ProviderCredential) {
    setTestingId(c.credentialId);
    try {
      const res = await testProviderCredential({
        credentialId: c.credentialId,
        provider: c.provider,
        storageMode: c.storageMode,
        persistStatus: true,
      });
      pushToast({
        variant: res.ok ? 'success' : 'warning',
        title: res.ok ? `${c.name} verified (${formatLatency(res.latencyMs)})` : `${c.name} failed`,
        description: res.message,
      });
      await load();
    } catch (err) {
      pushToast({ variant: 'error', title: 'Connection test failed', description: err instanceof Error ? err.message : 'Please try again.' });
    } finally {
      setTestingId(null);
    }
  }

  async function remove() {
    if (!deleteTarget || !canManage) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteProviderCredential(deleteTarget.credentialId);
      pushToast({ variant: 'info', title: `Deleted ${deleteTarget.name}` });
      setDeleteTarget(null);
      await load();
    } catch (err) {
      setDeleteError(err instanceof ApiError || err instanceof Error ? err.message : 'Could not delete the key.');
    } finally {
      setDeleting(false);
    }
  }

  if (!keys) {
    return error ? (
      <LoadError what="Provider keys" detail={error} onRetry={() => void load()} />
    ) : (
      <Grid>
        <Skeleton className="h-[128px] rounded-2xl" />
        <Skeleton className="h-[226px] rounded-2xl [--span:4]" />
        <Skeleton className="h-[226px] rounded-2xl [--span:8]" />
      </Grid>
    );
  }

  const outlook = describeProviderKeys(
    keys.map((k) => ({ name: k.name, failed: k.status === 'error', daysLeft: daysLeft(k.expiresAt) })),
  );
  const access = [
    { id: 'vertex', label: 'Vertex AI (keyless)', value: onVertex.length, color: colorFor('vendor', 'google') },
    ...keys.map((k) => ({
      id: k.credentialId,
      label: k.name,
      value: byKey.get(k.credentialId)?.length ?? k.boundModelCount ?? 0,
      color: colorFor('vendor', k.provider),
    })),
  ]
    .filter((p) => p.value > 0)
    .map((p) => ({ ...p, display: pluralize(p.value, 'model') }));

  const deleteBoundModels = deleteTarget ? (byKey.get(deleteTarget.credentialId) ?? []) : [];
  const deleteCount = deleteBoundModels.length || deleteTarget?.boundModelCount || 0;

  return (
    <div data-testid="provider-credentials-tab" className="space-y-[18px]">
      <Grid>
        <Card
          icon={outlook?.tone === 'good' || !outlook ? CircleCheck : TriangleAlert}
          tone={outlook?.tone ?? 'good'}
          title={outlook?.title ?? 'No external keys configured'}
          finding={keys.length === 0 ? 'Models on Vertex AI use Google Cloud authentication.' : 'Active credential bindings across external providers.'}
          info={`Keys are never shown after saving. ${
            vaultAllowed
              ? 'They may be kept in Google Cloud Secret Manager or in the encrypted vault.'
              : 'Provider key policy allows only references to Google Cloud Secret Manager.'
          }`}
          testId="provider-keys-summary"
        >
          {models === null ? (
            <Skeleton className="h-10" />
          ) : access.length > 0 ? (
            <>
              <SplitBar parts={access} label="Models by the access they use" />
              <Legend className="mt-3" items={access} />
            </>
          ) : (
            <p className="text-small text-muted">No model is set up yet.</p>
          )}
        </Card>

        <KeyFrame
          testId="credential-row-gcp-adc-keyless"
          provider="google"
          name="Google Cloud Vertex AI"
          detail={gcpProjectId || 'Built-in service account'}
          state={vertexTest ? (vertexTest.ok ? { tone: 'good', label: 'Verified' } : { tone: 'warn', label: 'Needs attention' }) : { tone: 'blue', label: 'Built in' }}
          message={vertexTest && !vertexTest.ok ? vertexTest.message : null}
          messageTone={vertexTest && !vertexTest.ok ? 'warn' : 'plain'}
          ring={<EndlessRing text="No key needed" label="Google Cloud access has no key and does not expire" />}
          facts={[
            { label: 'Kept in', value: 'No key' },
            { label: 'Last check', value: vertexTest ? `Just now, ${formatLatency(vertexTest.latencyMs)}` : 'Not checked this session' },
            { label: 'Expires', value: 'Never' },
          ]}
          models={models === null ? null : onVertex}
        >
          <button type="button" data-testid="btn-test-adc-keyless" disabled={testingId === 'vertex'} onClick={() => void testVertex()} className="ledger-btn-secondary">
            {testingId === 'vertex' ? 'Testing…' : 'Test'}
          </button>
        </KeyFrame>

        {keys.map((c) => {
          const inManager = c.storageMode === 'gcp_secret_manager';
          const reference = c.secretManagerRef || c.maskedKeyPreview || 'Encrypted key';
          const menu: MenuItem[] = [
            { id: 'edit', label: 'Edit details', onSelect: () => setEditing(c) },
            ...(inManager ? [{ id: 'rotate', label: 'Replace key', onSelect: () => setReplacing(c) }] : []),
            {
              id: 'delete',
              label: 'Delete key',
              danger: true,
              onSelect: () => {
                setDeleteError(null);
                setDeleteTarget(c);
              },
            },
          ];
          const msgTone = c.lastTestStatus === 'failed' || c.status === 'error' ? 'bad' : 'plain';
          return (
            <KeyFrame
              key={c.credentialId}
              testId={`credential-row-${c.credentialId}`}
              provider={c.provider}
              name={c.name}
              detail={c.apiBase ? `${formatProviderLabel(c.provider)}, ${c.apiBase}` : formatProviderLabel(c.provider)}
              state={stateOf(c)}
              expiryBadge={expiryBadgeOf(c)}
              message={c.lastTestMessage}
              messageTone={msgTone}
              ring={<DaysRing credential={c} />}
              facts={[
                { label: 'Kept in', value: storageModeLabel(c.storageMode) },
                { label: 'Key', value: <span title={reference} className="font-code text-caption">{reference.replace(/^.*\/secrets\//, '')}</span> },
                { label: 'Last check', value: checkedText(c) },
                { label: 'Expires', value: expiresText(c) },
              ]}
              models={models === null ? null : (byKey.get(c.credentialId) ?? [])}
            >
              {canManage ? (
                <>
                  {inManager ? (
                    <button
                      type="button"
                      data-testid={`test-credential-${c.credentialId}`}
                      disabled={testingId === c.credentialId}
                      onClick={() => void testKey(c)}
                      className="ledger-btn-secondary"
                    >
                      {testingId === c.credentialId ? 'Testing…' : 'Test'}
                    </button>
                  ) : (
                    <button type="button" data-testid={`rotate-credential-${c.credentialId}`} onClick={() => setReplacing(c)} className="ledger-btn-secondary">
                      Replace
                    </button>
                  )}
                  <MenuButton label={`More actions for ${c.name}`} icon items={menu} />
                </>
              ) : (
                <span className="text-small text-muted">View only</span>
              )}
            </KeyFrame>
          );
        })}

        {keys.length === 0 ? (
          <Card span={8} icon={KeyRound} tone="plain" title="Other vendors">
            <EmptyArt
              size="sm"
              title="No keys yet"
              detail="Add a key only to use a vendor directly, outside Google Cloud."
              action={
                canManage ? (
                  <button type="button" onClick={() => onAddOpenChange(true)} className="ledger-btn-secondary">
                    Add provider key
                  </button>
                ) : null
              }
            />
          </Card>
        ) : null}

        {opsSettings ? (
          <KeyPolicyCard
            settings={opsSettings}
            canEdit={canEditKeyPolicy}
            onSaved={(next) => {
              setOpsSettings(next);
              setVaultAllowed(next.allowManagedVaultApiKeys ?? true);
            }}
            onStale={loadOpsSettings}
            hideManageLink
            span={12}
          />
        ) : null}
      </Grid>

      {addOpen ? <AddKeyDrawer vaultAllowed={vaultAllowed} gcpProjectId={gcpProjectId} onClose={() => onAddOpenChange(false)} onSaved={load} /> : null}
      {editing ? <EditKeyDrawer key={editing.credentialId} target={editing} onClose={() => setEditing(null)} onSaved={load} /> : null}
      {replacing ? (
        <ReplaceKeyDrawer
          key={replacing.credentialId}
          target={replacing}
          boundModels={byKey.get(replacing.credentialId) ?? []}
          vaultAllowed={vaultAllowed}
          onClose={() => setReplacing(null)}
          onSaved={load}
        />
      ) : null}

      {deleteTarget ? (
        <Dialog
          title={deleteCount > 0 ? `${deleteTarget.name} is still in use` : `Delete ${deleteTarget.name}?`}
          icon={Trash2}
          tone={deleteCount > 0 ? 'warn' : 'bad'}
          busy={deleting}
          onClose={() => setDeleteTarget(null)}
          testId="delete-credential-confirm-banner"
          footer={
            <>
              <button type="button" disabled={deleting} onClick={() => setDeleteTarget(null)} className="ledger-btn-secondary">
                {deleteCount > 0 ? 'Close' : 'Cancel'}
              </button>
              {deleteCount === 0 ? (
                <button type="button" data-testid="btn-confirm-delete-credential" disabled={deleting} onClick={() => void remove()} className="ledger-btn-danger">
                  {deleting ? 'Deleting…' : 'Delete key'}
                </button>
              ) : null}
            </>
          }
        >
          <p className="text-body text-mid">
            {deleteCount > 0
              ? `${pluralize(deleteCount, 'model')} still ${deleteCount === 1 ? 'uses' : 'use'} this key. Reassign or delete ${deleteCount === 1 ? 'that model' : 'those models'} first.`
              : 'Removes this key reference from the gateway console. The underlying secret in Google Cloud Secret Manager is unchanged.'}
          </p>
          {deleteBoundModels.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-1.5" data-testid="delete-credential-bound-models">
              {deleteBoundModels.map((m) => (
                <Chip key={m.modelId} tone="warn">
                  {m.displayName}
                </Chip>
              ))}
            </div>
          ) : null}
          {deleteError ? (
            <p role="alert" data-testid="delete-credential-error" className="mt-2 text-body text-bad">
              {deleteError}
            </p>
          ) : null}
        </Dialog>
      ) : null}
    </div>
  );
}
