import { useMemo, useState } from 'react';
import type { ModelCatalogEntry } from '@agy/shared';
import { ArrowUpFromLine, Play, ShieldCheck, UsersRound, Zap } from 'lucide-react';
import { Link } from '../../../router';
import { useSession } from '../../../session';
import { formatModelRate, formatProviderLabel, formatTierLabel } from '../../../utils/format';
import { SlideOverDrawer } from '../../SlideOverDrawer';
import { BarList } from '../../ui/Bars';
import { Callout } from '../../ui/Callout';
import { VendorMark } from '../../ui/Face';
import { FactList } from '../../ui/Page';
import {
  EnableModelGardenDialog,
  detectModelGardenEnablementAction,
  extractModelGardenTargetFromModel,
  type EnableModelGardenTarget,
} from '../EnableModelGardenDialog';
import { DraftCheck } from './DraftCheck';
import { ModelEditForm } from './ModelEditForm';
import { limitFacts } from './ModelLimitsSection';
import { QuickCheck } from './QuickCheck';
import { effectiveEffortLevelsForDisplay } from './ReasoningEffortSection';
import { backendName, fallbacksOf, lifecycleOf, shortRate, whoCanUse } from './modelText';
import type { ModelCatalogState } from './useModelCatalog';

/** One model: what it costs, its checks, and for administrators everything that can be changed. */
export function ModelDrawer({
  model,
  catalog,
  onClose,
  onDelete,
}: {
  model: ModelCatalogEntry | null;
  catalog: ModelCatalogState;
  onClose: () => void;
  onDelete: (model: ModelCatalogEntry) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [canSave, setCanSave] = useState(true);
  const { canManage } = catalog;
  return (
    <SlideOverDrawer
      open={model !== null}
      onClose={onClose}
      title={model?.displayName ?? 'Model'}
      subtitle={model ? `${formatProviderLabel(model.provider)}, ${backendName(model)}` : undefined}
      widthClass="max-w-xl"
      testId="model-editor-drawer"
      footer={
        model && canManage ? (
          <>
            <button type="button" onClick={onClose} disabled={saving} className="ledger-btn-secondary">
              Cancel
            </button>
            <button
              type="submit"
              form="model-editor-form"
              id="model-editor-save"
              data-testid="model-editor-save"
              disabled={saving || !canSave}
              aria-busy={saving}
              className="ledger-btn-primary"
            >
              {saving ? 'Saving…' : 'Save changes'}
            </button>
          </>
        ) : (
          <button type="button" onClick={onClose} className="ledger-btn-secondary">
            Close
          </button>
        )
      }
    >
      {model ? (
        <DrawerBody
          key={model.modelId}
          model={model}
          catalog={catalog}
          onClose={onClose}
          onDelete={onDelete}
          onSaving={setSaving}
          onCanSaveChange={setCanSave}
        />
      ) : null}
    </SlideOverDrawer>
  );
}

function DrawerBody({
  model,
  catalog,
  onClose,
  onDelete,
  onSaving,
  onCanSaveChange,
}: {
  model: ModelCatalogEntry;
  catalog: ModelCatalogState;
  onClose: () => void;
  onDelete: (model: ModelCatalogEntry) => void;
  onSaving: (saving: boolean) => void;
  onCanSaveChange: (canSave: boolean) => void;
}) {
  const { capabilities } = useSession();
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [enableTarget, setEnableTarget] = useState<EnableModelGardenTarget | null>(null);
  const { canManage, canOpenTest, names, teamNames } = catalog;
  const lifecycle = lifecycleOf(model);
  const { lowBudget, onError } = fallbacksOf(model, names);

  const lastFailureFix = useMemo(() => {
    if (!canManage || model.lastLiveTestStatus !== 'failed') return null;
    const action = detectModelGardenEnablementAction({
      detail: model.lastLiveTestError,
      remediation: model.lastLiveTestRemediation,
      publisher: model.publisherId,
      provider: model.provider,
    });
    if (!action) return null;
    const target = extractModelGardenTargetFromModel(model, action, capabilities.gcpProjectId);
    if (!target) return null;
    return { action, target };
  }, [canManage, model, capabilities.gcpProjectId]);

  const actions = [
    canOpenTest && model.enabled && lifecycle !== 'draft' && model.lastLiveTestStatus !== 'failed' ? (
      <Link
        key="test"
        to={{ page: 'guardrails', view: 'simulator', params: { item: model.modelId } }}
        data-testid="drawer-test-model-link"
        className="ledger-btn-secondary"
      >
        <Play className="size-3.5" aria-hidden="true" />
        Test this model
      </Link>
    ) : null,
    canManage && model.enabled && lifecycle !== 'draft' ? (
      <button
        key="check"
        type="button"
        data-testid="btn-quick-model-probe"
        disabled={busy || checking}
        onClick={() => setChecking(true)}
        className="ledger-btn-secondary"
      >
        <Zap className="size-3.5" aria-hidden="true" />
        {busy ? 'Checking…' : 'Quick check'}
      </button>
    ) : null,
    canManage && lifecycle === 'pilot' ? (
      <button
        key="promote"
        type="button"
        disabled={catalog.promotingId === model.modelId}
        onClick={() => void catalog.promote(model)}
        className="ledger-btn-secondary"
      >
        <UsersRound className="size-3.5" aria-hidden="true" />
        Promote to all users
      </button>
    ) : null,
    canManage && model.enabled && model.routeSyncStatus === 'drift_missing_in_gateway' ? (
      <button
        key="sync"
        type="button"
        disabled={catalog.syncingId === model.modelId}
        onClick={() => void catalog.sync(model)}
        className="ledger-btn-secondary"
      >
        <ArrowUpFromLine className="size-3.5" aria-hidden="true" />
        Sync to gateway
      </button>
    ) : null,
  ].filter(Boolean);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <VendorMark provider={model.provider} size={38} />
        {actions}
      </div>
      {lastFailureFix && !checking ? (
        <Callout
          tone="warn"
          testId="drawer-enablement-fix-callout"
          title="Vertex AI Model Garden enablement required"
          action={
            <button
              type="button"
              data-testid="btn-drawer-enable-model-garden"
              onClick={() => setEnableTarget(lastFailureFix.target)}
              className="ledger-btn-primary ledger-btn-sm shrink-0"
            >
              <ShieldCheck className="size-3.5" aria-hidden="true" />
              {lastFailureFix.action.buttonLabel}
            </button>
          }
        >
          <p>{model.lastLiveTestRemediation ?? model.lastLiveTestError}</p>
        </Callout>
      ) : null}
      {checking ? (
        <QuickCheck
          model={model}
          onClose={() => setChecking(false)}
          onRunning={setBusy}
          onChecked={catalog.reload}
        />
      ) : null}
      {lifecycle === 'draft' && canManage ? (
        <DraftCheck model={model} teams={catalog.teams} onTurnedOn={catalog.reload} />
      ) : null}
      {canManage ? (
        <ModelEditForm
          model={model}
          models={catalog.models ?? []}
          teams={catalog.teams}
          readiness={catalog.readiness}
          onSaving={onSaving}
          onCanSaveChange={onCanSaveChange}
          onSaved={async () => {
            onClose();
            await catalog.reload();
          }}
          onDelete={() => onDelete(model)}
        />
      ) : (
        <>
          <section className="rounded-2xl border border-line p-4">
            <h3 className="mb-3.5 text-body font-semibold text-ink">Pricing per 1M tokens</h3>
            <BarList
              label="Pricing per 1 million tokens"
              items={[
                { id: 'input', label: 'Input', value: model.inputUsdPer1m, color: 'var(--viz-1)' },
                { id: 'cached', label: 'Cached input', value: model.cachedInputUsdPer1m, color: 'var(--heat-2)' },
                { id: 'output', label: 'Output', value: model.outputUsdPer1m, color: 'var(--viz-2)' },
              ].map((p) => ({ ...p, display: shortRate(p.value) }))}
            />
          </section>
          <FactList
            items={[
              { label: 'Model ID', value: <span className="font-code">{model.modelId}</span> },
              { label: 'Tier', value: formatTierLabel(model.tier) },
              { label: 'Reasoning effort', value: effectiveEffortLevelsForDisplay(model).summary },
              ...limitFacts(model),
              { label: 'Access', value: whoCanUse(model, teamNames) },
              { label: 'Reasoning / 1M tokens', value: formatModelRate(model.thinkingOutputUsdPer1m) },
              { label: 'Budget downgrade', value: lowBudget ?? 'None configured' },
              { label: 'Error failover chain', value: onError.length > 0 ? onError.join(' → ') : 'None configured' },
            ]}
          />
        </>
      )}

      <EnableModelGardenDialog
        open={enableTarget !== null}
        target={enableTarget}
        onClose={() => setEnableTarget(null)}
        onEnabled={async () => {
          await catalog.reload();
        }}
        afterEnabledActionLabel={lifecycle !== 'draft' ? 'Re-test now' : undefined}
        onAfterEnabledAction={
          lifecycle !== 'draft'
            ? () => {
                setEnableTarget(null);
                setChecking(true);
              }
            : undefined
        }
      />
    </div>
  );
}
