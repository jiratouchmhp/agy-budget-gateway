import type { ModelArmorMode } from '@agy/shared';
import { EyeOff, Eye, ShieldCheck, ShieldOff, type LucideIcon } from 'lucide-react';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { useToast } from '../ToastProvider';
import { Card } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { SaveBar } from './SettingRow';
import { useConfirm } from './useConfirm';
import { saveSettings, useDraft, useSave, type GuardrailCardProps } from './useGuardrailSettings';

const MODES: ReadonlyArray<{ id: ModelArmorMode; icon: LucideIcon; label: string; effect: string }> = [
  { id: 'enforce_mask', icon: EyeOff, label: 'Mask and block', effect: 'Masks sensitive data, blocks attacks' },
  { id: 'observe_only', icon: Eye, label: 'Monitor only', effect: 'Logs findings without blocking' },
  { id: 'disabled', icon: ShieldOff, label: 'Off', effect: 'Disabled' },
];

/** Screening of prompts before they reach a model. */
export function ProtectionCard({
  settings,
  canEdit,
  onSaved,
  onStale,
  span = 4,
}: GuardrailCardProps & { span?: 4 | 12 }) {
  const { refresh } = useSession();
  const { pushToast } = useToast();
  const { ask, dialog } = useConfirm();
  const { saving, run } = useSave(onStale);
  const { draft, dirty, set, discard } = useDraft(
    { modelArmorMode: settings.modelArmorMode, modelArmorTemplateId: settings.modelArmorTemplateId },
    canEdit,
  );
  const on = settings.modelArmorMode !== 'disabled';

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
      return pushToast({ variant: 'error', title: 'Enter a Model Armor template' });
    }
    void run(async () => {
      const next = await saveSettings(settings, { modelArmorMode: draft.modelArmorMode, modelArmorTemplateId });
      onSaved(next);
      await refresh();
      const mode = MODES.find((m) => m.id === next.modelArmorMode)!;
      return { title: 'Prompt protection saved', description: `${mode.label}: ${mode.effect.toLowerCase()}.` };
    }, 'Could not save prompt protection');
  }

  return (
    <Card
      span={span}
      wide
      icon={ShieldCheck}
      tone={settings.modelArmorMode === 'enforce_mask' ? 'good' : on ? 'warn' : 'bad'}
      title="Prompt protection"
      finding={on ? null : '**Disabled.** Prompts are not screened.'}
      info="Google Cloud Model Armor screens every prompt for prompt injection and sensitive data before it reaches a model. The template defines which categories are detected."
      testId="prompt-protection-card"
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
              <Chip tone={m.id === 'enforce_mask' ? 'good' : 'warn'}>{on ? 'On' : 'Off'}</Chip>
            </div>
          );
        })}
      </div>
      <div className="mt-3.5">
        {canEdit ? (
          <>
            <label htmlFor="ops-armor-template" className="ledger-label">
              Model Armor template
            </label>
            <input
              id="ops-armor-template"
              type="text"
              value={draft.modelArmorTemplateId}
              onChange={(e) => set({ modelArmorTemplateId: e.target.value })}
              placeholder="projects/my-project/locations/asia-southeast1/templates/default"
              className="ledger-input font-code"
            />
          </>
        ) : (
          <>
            <p className="ledger-label">Model Armor template</p>
            <p className="font-code text-small break-all text-ink">{settings.modelArmorTemplateId || 'Not configured'}</p>
          </>
        )}
      </div>
      <SaveBar dirty={canEdit && dirty} saving={saving} label="Save protection" onSave={save} onDiscard={discard} />
      {dialog}
    </Card>
  );
}
