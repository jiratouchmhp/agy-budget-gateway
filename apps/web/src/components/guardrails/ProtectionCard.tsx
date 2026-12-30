import { useEffect, useState } from 'react';
import type {
  ModelArmorMode,
  ModelArmorToolResultPiAction,
} from '@agy/shared';
import type { ModelArmorTemplateInspection } from '../../api/client';
import {
  CheckCircle2,
  Eye,
  EyeOff,
  ShieldCheck,
  ShieldOff,
  type LucideIcon,
} from 'lucide-react';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { useToast } from '../ToastProvider';
import { Card } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { linkClass } from '../ui/Page';
import { isModelArmorLiveVerified } from './ModelArmorFiltersCard';
import { SaveBar } from './SettingRow';
import { useConfirm } from './useConfirm';
import { saveSettings, useDraft, useSave, type GuardrailCardProps } from './useGuardrailSettings';

const MODES: ReadonlyArray<{ id: ModelArmorMode; icon: LucideIcon; label: string; effect: string }> = [
  { id: 'enforce_mask', icon: EyeOff, label: 'Mask and block', effect: 'Masks sensitive data, blocks attacks' },
  { id: 'observe_only', icon: Eye, label: 'Monitor only', effect: 'Logs findings without blocking' },
  { id: 'disabled', icon: ShieldOff, label: 'Off', effect: 'Disabled' },
];

export const TOOL_RESULT_PI_ACTIONS: ReadonlyArray<{
  id: ModelArmorToolResultPiAction;
  label: string;
}> = [
  { id: 'leave_out', label: 'Leave the text out' },
  { id: 'stop_call', label: 'Stop the call' },
];

export interface ProtectionCardProps extends GuardrailCardProps {
  span?: 4 | 12;
  templateInspection?: ModelArmorTemplateInspection | null;
  templateLoading?: boolean;
  onRefreshTemplate?: (templateId?: string) => void;
}

/** Screening of prompts before they reach a model. */
export function ProtectionCard({
  settings,
  canEdit,
  onSaved,
  onStale,
  span = 4,
  templateInspection = null,
  templateLoading = false,
  onRefreshTemplate,
}: ProtectionCardProps) {
  const { refresh } = useSession();
  const { pushToast } = useToast();
  const { ask, dialog } = useConfirm();
  const { saving, run } = useSave(onStale);
  const savedToolResultAction: ModelArmorToolResultPiAction =
    settings.modelArmorToolResultPiAction === 'stop_call' ? 'stop_call' : 'leave_out';
  const { draft, dirty, set, discard } = useDraft(
    {
      modelArmorMode: settings.modelArmorMode,
      modelArmorTemplateId: settings.modelArmorTemplateId,
      modelArmorToolResultPiAction: savedToolResultAction,
    },
    canEdit,
  );
  const on = settings.modelArmorMode !== 'disabled';
  const availableTemplates = templateInspection?.availableTemplates ?? [];
  const hasPickerOptions = availableTemplates.length > 0;
  const [useCustomPath, setUseCustomPath] = useState(false);

  // Automatically default to custom input only if the user explicitly toggled it or there are no project templates.
  useEffect(() => {
    if (!hasPickerOptions) {
      setUseCustomPath(false);
    }
  }, [hasPickerOptions]);

  const matchedTemplate = availableTemplates.find(
    (opt) =>
      opt.resourceName === draft.modelArmorTemplateId ||
      opt.templateId === draft.modelArmorTemplateId,
  );
  const pickerValue = matchedTemplate
    ? (matchedTemplate.resourceName ?? matchedTemplate.templateId)
    : draft.modelArmorTemplateId;

  function choose(mode: ModelArmorMode) {
    if (mode !== 'disabled' || draft.modelArmorMode === 'disabled') return set({ modelArmorMode: mode });
    ask({
      title: 'Disable prompt protection?',
      body: 'Prompts will not be screened for prompt injection, personal data, or secrets until protection is re-enabled.',
      confirmLabel: 'Disable protection',
      danger: true,
      onConfirm: () => set({ modelArmorMode: 'disabled' }),
    });
  }

  function save() {
    const modelArmorTemplateId = draft.modelArmorTemplateId.trim();
    if (draft.modelArmorMode !== 'disabled' && !modelArmorTemplateId) {
      return pushToast({ variant: 'error', title: 'Select or enter a Model Armor template' });
    }
    void run(async () => {
      const next = await saveSettings(settings, {
        modelArmorMode: draft.modelArmorMode,
        modelArmorTemplateId,
        modelArmorToolResultPiAction: draft.modelArmorToolResultPiAction,
      });
      onSaved(next);
      onRefreshTemplate?.(next.modelArmorTemplateId);
      await refresh();
      const mode = MODES.find((m) => m.id === next.modelArmorMode)!;
      return { title: 'Prompt protection saved', description: `${mode.label}: ${mode.effect.toLowerCase()}.` };
    }, 'Could not save prompt protection');
  }

  const isLiveVerified = isModelArmorLiveVerified(templateInspection);
  const reachabilityChip = !on ? (
    <Chip tone="bad">Off</Chip>
  ) : templateLoading && !templateInspection ? (
    <Chip tone="plain">Checking…</Chip>
  ) : isLiveVerified && templateInspection ? (
    <Chip tone="good" icon={CheckCircle2}>
      {[
        'Reachable',
        templateInspection.location,
        templateInspection.latencyMs !== null ? `${templateInspection.latencyMs}ms` : null,
      ]
        .filter(Boolean)
        .join(' · ')}
    </Chip>
  ) : templateInspection?.status === 'local_dev' ? (
    <Chip tone="plain">Local mode</Chip>
  ) : templateInspection?.status === 'needs_access' ? (
    <Chip tone="warn">Access needed</Chip>
  ) : templateInspection?.status === 'unconfigured' ? (
    <Chip tone="warn">Not configured</Chip>
  ) : templateInspection ? (
    <Chip tone="warn">Not verified</Chip>
  ) : null;

  const cardTone = !on
    ? 'bad'
    : templateLoading && !templateInspection
      ? 'blue'
      : isLiveVerified && settings.modelArmorMode === 'enforce_mask'
        ? 'good'
        : 'warn';

  return (
    <Card
      span={span}
      wide
      icon={ShieldCheck}
      tone={cardTone}
      title="Prompt protection"
      finding={on ? null : '**Disabled.** Prompts are not screened.'}
      info="Google Cloud Model Armor screens every prompt for prompt injection and sensitive data before it reaches a model. The template defines which categories are detected."
      testId="prompt-protection-card"
      action={reachabilityChip ? <span data-testid="armor-reachability-chip">{reachabilityChip}</span> : null}
    >
      <div role={canEdit ? 'radiogroup' : undefined} aria-label="Prompt protection" className="space-y-2">
        {MODES.filter((m) => canEdit || m.id === settings.modelArmorMode).map((m) => {
          const selected = draft.modelArmorMode === m.id;
          const body = (
            <>
              <IconTile icon={m.icon} size="sm" tone={!selected ? 'plain' : m.id === 'disabled' ? 'bad' : 'blue'} />
              <span className="min-w-0 flex-1">
                <span className="block text-body font-semibold text-ink">{m.label}</span>
                <span className="block text-small text-muted">{m.effect}</span>
              </span>
            </>
          );
          return canEdit ? (
            <button
              key={m.id}
              type="button"
              role="radio"
              id={`armor-mode-${m.id}`}
              data-testid={`armor-mode-${m.id}`}
              aria-checked={selected}
              onClick={() => choose(m.id)}
              className={cn(
                'flex w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-[background-color,border-color,box-shadow] duration-200',
                selected ? 'border-plot bg-accent-subtle shadow-[0_0_0_1px_var(--plot)]' : 'border-line bg-card hover:border-line-strong hover:bg-row-hover',
              )}
            >
              {body}
              <span
                aria-hidden="true"
                className={cn('grid size-4 shrink-0 place-items-center rounded-full border transition-colors', selected ? 'border-plot bg-plot' : 'border-line-strong bg-card')}
              >
                {selected ? <span className="anim-pop size-1.5 rounded-full bg-card" /> : null}
              </span>
            </button>
          ) : (
            <div key={m.id} className="flex items-center gap-3 rounded-xl border border-line px-3 py-2.5">
              {body}
              <Chip tone={m.id === 'enforce_mask' && isLiveVerified ? 'good' : 'warn'}>{on ? 'On' : 'Off'}</Chip>
            </div>
          );
        })}
      </div>

      <div className="mt-3.5">
        {canEdit ? (
          <>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label htmlFor="ops-armor-template" className="ledger-label mb-0">
                Model Armor template
              </label>
              {hasPickerOptions ? (
                <button
                  type="button"
                  data-testid="toggle-custom-armor-path"
                  onClick={() => setUseCustomPath((v) => !v)}
                  className={cn(linkClass, 'text-caption')}
                >
                  {useCustomPath ? 'Pick from project templates' : 'Custom resource path'}
                </button>
              ) : null}
            </div>

            {hasPickerOptions && !useCustomPath ? (
              <select
                id="ops-armor-template"
                data-testid="ops-armor-template-select"
                value={pickerValue}
                onChange={(e) => set({ modelArmorTemplateId: e.target.value })}
                className="ledger-input font-code"
              >
                {!matchedTemplate && draft.modelArmorTemplateId.trim() ? (
                  <option value={draft.modelArmorTemplateId}>
                    Current: {draft.modelArmorTemplateId}
                  </option>
                ) : null}
                {!draft.modelArmorTemplateId.trim() ? (
                  <option value="">Select a Model Armor template…</option>
                ) : null}
                {availableTemplates.map((tpl) => {
                  const val = tpl.resourceName ?? tpl.templateId;
                  return (
                    <option key={val} value={val}>
                      {tpl.displayName || tpl.templateId} ({tpl.location})
                    </option>
                  );
                })}
              </select>
            ) : (
              <input
                id="ops-armor-template"
                data-testid="ops-armor-template-input"
                type="text"
                value={draft.modelArmorTemplateId}
                onChange={(e) => set({ modelArmorTemplateId: e.target.value })}
                placeholder="projects/my-project/locations/asia-southeast1/templates/default"
                className="ledger-input font-code"
              />
            )}
          </>
        ) : (
          <>
            <p className="ledger-label">Model Armor template</p>
            <p className="font-code text-small break-all text-ink">{settings.modelArmorTemplateId || 'Not configured'}</p>
          </>
        )}
      </div>

      <div className="mt-3.5 border-t border-line pt-3.5">
        <p id="tool-result-pi-action-label" className="ledger-label">
          When a file or tool output looks like an attack
        </p>
        {canEdit ? (
          <div
            role="radiogroup"
            aria-labelledby="tool-result-pi-action-label"
            data-testid="tool-result-pi-action-group"
            className="flex flex-col gap-1 rounded-xl border border-line bg-paper p-1 sm:flex-row"
          >
            {TOOL_RESULT_PI_ACTIONS.map((opt) => {
              const selected = draft.modelArmorToolResultPiAction === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  id={`tool-result-pi-action-${opt.id}`}
                  data-testid={`tool-result-pi-action-${opt.id}`}
                  aria-checked={selected}
                  onClick={() => set({ modelArmorToolResultPiAction: opt.id })}
                  className={cn(
                    'min-h-9 flex-auto rounded-lg border px-2 py-1.5 text-center text-caption leading-snug whitespace-nowrap transition-[background-color,border-color,color,box-shadow] duration-200',
                    selected
                      ? 'border-plot bg-plot-fill font-semibold text-white shadow-[0_1px_2px_rgb(16_24_40/0.14)]'
                      : 'border-transparent bg-transparent font-medium text-mid hover:bg-card hover:text-ink',
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        ) : (
          <div
            data-testid="tool-result-pi-action-readonly"
            className="inline-flex rounded-lg border border-line bg-card px-2.5 py-1.5 text-small font-medium text-ink"
          >
            {TOOL_RESULT_PI_ACTIONS.find((opt) => opt.id === savedToolResultAction)?.label}
          </div>
        )}
        <p className="mt-1.5 text-caption text-muted">
          The person can keep going when text is left out. What a person types directly is still stopped.
        </p>
      </div>

      <SaveBar dirty={canEdit && dirty} saving={saving} label="Save protection" onSave={save} onDiscard={discard} />
      {dialog}
    </Card>
  );
}
