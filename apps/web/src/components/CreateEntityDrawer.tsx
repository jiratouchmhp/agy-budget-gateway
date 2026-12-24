import type { OpsCapabilities, OrgNode, UserRole } from '@agy/shared';
import { formatScopeLabel } from '../utils/format';
import { EntityDetails } from './budgets/entity/EntityDetails';
import { EntityPlacement } from './budgets/entity/EntityPlacement';
import { EntityStartingCap } from './budgets/entity/EntityStartingCap';
import { useEntityForm, type EntityDrawerState } from './budgets/entity/useEntityForm';
import { formatCapMoney, usedPercent } from './budgets/budgetsUtils';
import { PersonSpendSummary } from './budgets/SpendTrendChart';
import { SlideOverDrawer } from './SlideOverDrawer';
import { CapMeter } from './ui/Bars';
import { formatMoney, formatPercentWhole } from './viz';

export type { EntityDrawerState };

const WORDS: Record<NonNullable<EntityDrawerState>['kind'], { title: string; subtitle: string }> = {
  'edit-org': { title: 'Edit organization', subtitle: 'The name and the cost center finance uses.' },
  bu: { title: 'Add business unit', subtitle: 'A group of teams with its own monthly cap.' },
  'edit-bu': { title: 'Edit business unit', subtitle: 'Name, cost center, owner and status.' },
  team: { title: 'Add team', subtitle: 'People who share one monthly cap.' },
  'edit-team': { title: 'Edit team', subtitle: 'Rename it, move it, change its manager or archive it.' },
  user: { title: 'Add person', subtitle: 'Gives someone access, with their own caps.' },
  'edit-user': { title: 'Edit person', subtitle: 'Their team, role and status.' },
};

interface CreateEntityDrawerProps {
  state: EntityDrawerState;
  organizations: OrgNode[];
  actorRole?: UserRole | null;
  capabilities?: OpsCapabilities | null;
  isOrgAdmin?: boolean;
  onClose: () => void;
  onSaved: () => void;
}

/** What is already spent of the cap of the thing being edited. */
function SpendNow({ state }: { state: NonNullable<EntityDrawerState> }) {
  if (state.kind === 'edit-user') return <PersonSpendSummary user={state.user} />;
  const node = state.kind === 'edit-org' ? state.org : state.kind === 'edit-bu' ? state.bu : state.kind === 'edit-team' ? state.team : null;
  if (!node) return null;
  const uncapped = Boolean(node.policy.monthlyUncapped);
  const scope = state.kind === 'edit-org' ? 'org' : state.kind === 'edit-bu' ? 'bu' : 'team';
  return (
    <section aria-label={`${formatScopeLabel(scope)} spend this month`} className="rounded-2xl border border-line bg-paper/60 p-4">
      <div className="flex items-baseline justify-between gap-3">
        <p>
          <span className="font-mono-tabular text-title font-semibold text-ink">{formatMoney(node.monthlySpendUsd)}</span>
          <span className="ml-1.5 text-small text-muted">this month</span>
        </p>
        <p className="text-small text-mid">{uncapped ? 'No cap' : `${formatPercentWhole(usedPercent(node))} of ${formatCapMoney(node.effectiveLimitUsd)}`}</p>
      </div>
      <CapMeter
        className="mt-2.5"
        usedPct={uncapped ? null : usedPercent(node)}
        thresholds={{ warn: node.policy.alertPct1, cheaper: node.policy.downgradePct }}
        label={node.name}
      />
    </section>
  );
}

/** Adds or changes a unit, team or person, and changes the organization. */
export function CreateEntityDrawer({ state, organizations, actorRole = null, capabilities = null, isOrgAdmin, onClose, onSaved }: CreateEntityDrawerProps) {
  const form = useEntityForm({ state, organizations, actorRole, capabilities, isOrgAdmin, onClose, onSaved });
  const { error, saving, handleSubmit, isEditMode, isEditingSyncedUser } = form;
  const words = state ? WORDS[state.kind] : null;

  return (
    <SlideOverDrawer
      open={state !== null}
      onClose={onClose}
      title={words?.title ?? ''}
      subtitle={words?.subtitle}
      testId="create-entity-drawer"
      footer={
        <>
          <button type="button" id="entity-cancel-btn" onClick={onClose} className="ledger-btn-secondary" disabled={saving}>
            Cancel
          </button>
          <button type="submit" form="entity-crud-form" id="entity-submit-btn" data-testid="entity-submit-btn" className="ledger-btn-primary" disabled={saving} aria-busy={saving}>
            {saving ? 'Saving…' : isEditMode ? 'Save changes' : words?.title}
          </button>
        </>
      }
    >
      {state ? (
        <form id="entity-crud-form" onSubmit={handleSubmit} className="space-y-5">
          <SpendNow state={state} />
          {error ? (
            <div role="alert" className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked">
              {error}
            </div>
          ) : null}
          {isEditingSyncedUser ? (
            <p data-testid="edit-user-idp-managed-notice" className="rounded-xl bg-well/70 px-3.5 py-2.5 text-small text-mid">
              Comes from your company sign-in. Fields marked “Synced” can change with the next sync. A suspension you set here stays.
            </p>
          ) : null}
          <EntityPlacement form={form} state={state} />
          <EntityDetails form={form} state={state} />
          <EntityStartingCap form={form} state={state} />
        </form>
      ) : null}
    </SlideOverDrawer>
  );
}
