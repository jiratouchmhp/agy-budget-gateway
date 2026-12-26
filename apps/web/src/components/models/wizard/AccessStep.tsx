import {
  AlertCircle,
  CircleDollarSign,
  CreditCard,
  FileText,
  Globe,
  KeyRound,
  Route,
  Search,
  ShieldAlert,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type { ModelLifecycleStatus } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { formatModelRate, formatProviderLabel, formatTierLabel } from '../../../utils/format';
import { Card } from '../../ui/Card';
import { Chip, IconTile } from '../../ui/Chip';
import { VendorMark } from '../../ui/Face';
import type { Tone } from '../../ui/tones';
import { STATE_ICON } from './CheckStep';
import { FORMAT_LABEL, SOURCE_LABEL } from './constants';
import { priceOf } from './logic';
import { ChoiceCard, ChoiceGroup, Notice, StepTitle } from './parts';
import { accessLabel, cheaperLabel } from './SummaryPanel';
import type { ModelWizard } from './useModelWizard';

const STAGES: ReadonlyArray<{
  id: Extract<ModelLifecycleStatus, 'pilot' | 'active' | 'draft'>;
  icon: LucideIcon;
  title: string;
  text: string;
}> = [
  { id: 'pilot', icon: Users, title: 'Pilot teams', text: 'Limit initial rollout to selected teams.' },
  { id: 'active', icon: Globe, title: 'All users', text: 'Available to all teams immediately.' },
  { id: 'draft', icon: FileText, title: 'Draft', text: 'Save as a draft and enable later.' },
];

function PilotTeams({ wizard }: { wizard: ModelWizard }) {
  const { teams, form, setForm, pilotNeedsTeam } = wizard;
  const [search, setSearch] = useState('');
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return teams;
    return teams.filter((t) => [t.name, t.teamId, t.buName ?? ''].some((text) => text.toLowerCase().includes(q)));
  }, [teams, search]);
  const toggle = (id: string) =>
    setForm((now) => ({
      pilotTeamIds: now.pilotTeamIds.includes(id)
        ? now.pilotTeamIds.filter((t) => t !== id)
        : [...now.pilotTeamIds, id],
    }));
  return (
    <Card
      icon={Users}
      title="Pilot teams"
      finding={`**${form.pilotTeamIds.length} of ${teams.length}** selected. Other teams cannot use this model yet.`}
      testId="pilot-teams-selector"
      action={
        teams.length > 6 ? (
          <span className="relative block">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <input
              type="text"
              aria-label="Search teams"
              placeholder="Search teams"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="ledger-input w-44 pl-8"
            />
          </span>
        ) : null
      }
    >
      {shown.length === 0 ? (
        <p className="text-small text-mid">
          {teams.length === 0
            ? 'No teams are available for a pilot. Select All users, save as a draft, or create a team first.'
            : 'No matching teams.'}
        </p>
      ) : (
        <div className="-mr-2 grid max-h-52 grid-cols-1 gap-2 overflow-y-auto p-px pr-2 sm:grid-cols-2">
          {shown.map((team) => {
            const checked = form.pilotTeamIds.includes(team.teamId);
            return (
              <label
                key={team.teamId}
                className={cn(
                  'flex min-h-11 min-w-0 cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-1.5 transition-colors',
                  checked ? 'border-plot bg-accent-subtle/60' : 'border-line bg-card hover:bg-row-hover',
                )}
              >
                <input
                  type="checkbox"
                  data-testid={`pilot-team-checkbox-${team.teamId}`}
                  checked={checked}
                  onChange={() => toggle(team.teamId)}
                  className="size-4 shrink-0 accent-plot"
                />
                <span className="min-w-0">
                  <span className="block truncate text-small font-medium text-ink">{team.name}</span>
                  {team.buName ? <span className="block truncate text-caption text-muted">{team.buName}</span> : null}
                </span>
              </label>
            );
          })}
        </div>
      )}
      {pilotNeedsTeam ? (
        <p className="mt-2.5 text-caption font-medium text-warn">
          Select at least one team to publish a pilot model.
        </p>
      ) : null}
    </Card>
  );
}

function ReviewTile({
  icon,
  tone,
  mark,
  label,
  value,
  lines,
}: {
  icon?: LucideIcon;
  tone?: Tone;
  mark?: string;
  label: string;
  value: string;
  lines: readonly string[];
}) {
  return (
    <div className="flex min-w-0 items-start gap-3 rounded-xl border border-line bg-paper p-3">
      {mark ? <VendorMark provider={mark} size={34} /> : icon ? <IconTile icon={icon} tone={tone} /> : null}
      <div className="min-w-0">
        <p className="text-caption text-muted">{label}</p>
        <p className="text-small font-semibold break-words text-ink">{value}</p>
        {lines.filter(Boolean).map((line) => (
          <p key={line} className="text-caption break-words text-mid">
            {line}
          </p>
        ))}
      </div>
    </div>
  );
}

function Review({ wizard }: { wizard: ModelWizard }) {
  const { form, external, credential, sources } = wizard;
  const dedicated = form.sourceChoice === 'vertex_dedicated_endpoint';
  const keyless = external && form.provider === 'custom_openai' && form.allowKeylessAuth;
  const project = form.vertexProject.trim() || sources.readiness?.defaultGcpProjectId || '';
  return (
    <Card icon={FileText} title="Configuration summary" testId="model-wizard-review-summary" className="[--i:3]">
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <ReviewTile
          mark={form.provider}
          label="Model"
          value={form.displayName.trim() || form.modelId}
          lines={[form.modelId.trim().toLowerCase(), `${formatProviderLabel(form.provider)}, ${formatTierLabel(form.tier)}`]}
        />
        <ReviewTile
          icon={Route}
          label="Runs on"
          value={SOURCE_LABEL[form.sourceChoice]}
          lines={[
            dedicated ? `Endpoint ${form.vertexEndpointId.trim()}` : form.upstreamModelId.trim(),
            external
              ? [form.apiBase.trim(), form.awsRegion.trim(), form.apiVersion.trim()].filter(Boolean).join(' · ')
              : [form.vertexLocation, dedicated ? form.apiBase.trim() : ''].filter(Boolean).join(' · '),
            `${FORMAT_LABEL[form.wireProtocol]} format`,
          ]}
        />
        {external ? (
          keyless ? (
            <ReviewTile
              icon={KeyRound}
              tone="good"
              label="Authentication"
              value="Keyless (internal VPC)"
              lines={['No API key header sent']}
            />
          ) : (
            <ReviewTile
              icon={KeyRound}
              label="Authentication"
              value={credential?.name ?? 'Selected key'}
              lines={[credential?.secretManagerRef || credential?.maskedKeyPreview || 'Hidden']}
            />
          )
        ) : (
          <ReviewTile
            icon={KeyRound}
            tone="good"
            label="Authentication"
            value="Gateway service account"
            lines={[project ? `Project ${project}` : 'Default gateway project']}
          />
        )}
        <ReviewTile
          icon={CreditCard}
          tone={external ? 'warn' : 'good'}
          label="Data residency and billing"
          value={external ? 'Leaves Google Cloud' : 'Stays in Google Cloud'}
          lines={[external ? 'Billed by provider (estimated here)' : 'Included on Google Cloud billing']}
        />
        <ReviewTile
          icon={CircleDollarSign}
          label="Pricing per 1M tokens"
          value={`${formatModelRate(priceOf(form.inputUsd))} in, ${formatModelRate(priceOf(form.outputUsd))} out`}
          lines={[`At 90% budget: ${cheaperLabel(wizard)}`]}
        />
        <ReviewTile
          icon={Users}
          label="Access"
          value={accessLabel(wizard)}
          lines={[wizard.check.passed ? 'Checks passed' : wizard.check.expired ? 'Verification expired' : 'Checks not passed']}
        />
      </div>
    </Card>
  );
}

/** Step 5: who gets the model, and a final review. */
export function AccessStep({ wizard }: { wizard: ModelWizard }) {
  const { form, setForm, check, external, isDraft, publishError, jumpTo } = wizard;
  const { passed, expired, summary } = check;
  return (
    <div data-testid="model-wizard-panel-5" className="space-y-4">
      <StepTitle title="Rollout and access" />

      {publishError ? (
        <Notice icon={AlertCircle} testId="model-wizard-publish-error">
          {publishError}
        </Notice>
      ) : null}

      <div
        data-testid="model-wizard-review-verification-stamp"
        className={cn(
          'anim-fade flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl border px-3.5 py-2.5',
          passed ? 'border-status-healthy-border bg-good-soft' : 'border-status-alert-border bg-warn-soft',
        )}
      >
        <IconTile
          icon={STATE_ICON[passed ? 'passed' : expired ? 'expired' : 'changed']}
          tone={passed ? 'good' : 'warn'}
          className="bg-card!"
        />
        <p className="min-w-0 flex-[1_1_200px] text-small font-semibold text-ink">
          {passed
            ? summary.title
            : expired
              ? 'Your verification expired. Run the checks again before turning this model on, or save it as a draft.'
              : 'The checks have not passed, so you can only save a draft.'}
        </p>
        {passed ? (
          <span className="font-mono-tabular text-small font-medium text-good">{summary.detail}</span>
        ) : (
          <button type="button" onClick={() => jumpTo(4)} className="ledger-btn-secondary ledger-btn-sm">
            Back to checks
          </button>
        )}
      </div>

      <ChoiceGroup label="Model rollout scope" className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {STAGES.map((stage, i) => (
          <ChoiceCard
            key={stage.id}
            order={i}
            testId={`rollout-stage-${stage.id}`}
            selected={form.lifecycleStatus === stage.id}
            disabled={stage.id !== 'draft' && !passed}
            onSelect={() => setForm({ lifecycleStatus: stage.id })}
            icon={stage.icon}
            title={stage.title}
            text={stage.text}
          >
            {stage.id === 'pilot' ? (
              <Chip tone={passed ? 'blue' : 'plain'} className={passed ? 'bg-card!' : undefined}>
                Recommended
              </Chip>
            ) : null}
          </ChoiceCard>
        ))}
      </ChoiceGroup>

      {form.lifecycleStatus === 'pilot' && passed ? <PilotTeams wizard={wizard} /> : null}

      {external && !isDraft ? (
        <label
          data-testid="model-wizard-compliance-ack"
          className="flex cursor-pointer items-start gap-3 rounded-2xl border border-status-alert-border bg-warn-soft p-4 text-small text-ink"
        >
          <input
            id="wiz-compliance-ack"
            data-testid="wiz-compliance-ack-checkbox"
            type="checkbox"
            checked={form.complianceAcknowledged}
            onChange={(e) => setForm({ complianceAcknowledged: e.target.checked })}
            className="mt-0.5 size-[18px] shrink-0 accent-plot"
          />
          <span className="min-w-0">
            <span className="flex items-start gap-1.5 font-semibold text-warn">
              <ShieldAlert className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              I understand that requests leave Google Cloud
            </span>
            <span className="mt-1 block break-words">
              Requests to {form.displayName.trim() || form.modelId.trim()} go to {formatProviderLabel(form.provider)},
              which sends its own bill. Costs here are estimates. The Model Armor protections have been reviewed.
            </span>
          </span>
        </label>
      ) : null}

      <Review wizard={wizard} />
    </div>
  );
}
