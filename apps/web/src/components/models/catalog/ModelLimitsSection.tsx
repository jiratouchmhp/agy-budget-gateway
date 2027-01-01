import {
  MODEL_LIMIT_BOUNDS,
  effectiveModelLimits,
  modelLimitsConflict,
  type ModelCatalogEntry,
  type ModelDetectedLimits,
  type UpdateModelCatalogInput,
} from '@agy/shared';
import { Ruler } from 'lucide-react';
import { cn } from '../../../utils/cn';
import { Legend, SplitBar } from '../../ui/Bars';
import { DrawerSection } from './DrawerSection';

type PicturesChoice = 'auto' | 'yes' | 'no';

/** What is in the fields. Empty and `auto` leave that limit to the gateway. */
export interface ModelLimitsDraft {
  contextSize: string;
  longestAnswer: string;
  pictures: PicturesChoice;
}

interface ModelLimitProblems {
  contextSize: string | null;
  longestAnswer: string | null;
}

type SavedLimits = Pick<ModelCatalogEntry, 'contextWindowTokens' | 'maxOutputTokens' | 'supportsImages'>;
type LimitsPatch = Pick<UpdateModelCatalogInput, keyof SavedLimits>;

const PICTURES: Record<PicturesChoice, boolean | null> = { auto: null, yes: true, no: false };

const count = (tokens: number) => tokens.toLocaleString('en-US');

/** `null` when empty, `NaN` when it is not a whole number. Takes `200000` and `200,000`. */
function readTokens(text: string): number | null {
  const typed = text.trim();
  if (!typed) return null;
  if (!/^(\d+|\d{1,3}([,\s]\d{3})+)$/.test(typed)) return Number.NaN;
  return Number(typed.replace(/\D/g, ''));
}

function rangeProblem(tokens: number | null, { min, max }: { min: number; max: number }): string | null {
  if (tokens === null || (tokens >= min && tokens <= max)) return null;
  return `Enter a whole number from ${count(min)} to ${count(max)}.`;
}

export function limitsDraftFromModel(model: SavedLimits): ModelLimitsDraft {
  return {
    contextSize: model.contextWindowTokens == null ? '' : count(model.contextWindowTokens),
    longestAnswer: model.maxOutputTokens == null ? '' : count(model.maxOutputTokens),
    pictures: model.supportsImages == null ? 'auto' : model.supportsImages ? 'yes' : 'no',
  };
}

/** A longest answer is also checked against the context size that was found, because that one is in use. */
export function findLimitProblems(
  draft: ModelLimitsDraft,
  detected: ModelDetectedLimits | null | undefined,
): ModelLimitProblems {
  const context = readTokens(draft.contextSize);
  const answer = readTokens(draft.longestAnswer);
  const contextSize = rangeProblem(context, MODEL_LIMIT_BOUNDS.contextWindowTokens);
  const conflict = contextSize
    ? null
    : modelLimitsConflict({
        contextWindowTokens: context ?? detected?.contextWindowTokens,
        maxOutputTokens: answer,
      });
  return {
    contextSize,
    longestAnswer: rangeProblem(answer, MODEL_LIMIT_BOUNDS.maxOutputTokens) ?? conflict,
  };
}

/** Brings the first field with a problem into view. */
export function focusLimitProblem(problems: ModelLimitProblems) {
  const id = problems.contextSize ? 'model-context-size' : 'model-longest-answer';
  document.getElementById(id)?.focus();
}

/** What the gateway would use. A number that cannot be saved counts as empty. */
function limitsInUse(draft: ModelLimitsDraft, detected: ModelDetectedLimits | null | undefined) {
  const usable = (text: string, bounds: { min: number; max: number }) => {
    const tokens = readTokens(text);
    return rangeProblem(tokens, bounds) ? null : tokens;
  };
  return effectiveModelLimits(
    {
      contextWindowTokens: usable(draft.contextSize, MODEL_LIMIT_BOUNDS.contextWindowTokens),
      maxOutputTokens: usable(draft.longestAnswer, MODEL_LIMIT_BOUNDS.maxOutputTokens),
    },
    detected,
  );
}

/** Only the limits that changed. `null` goes back to automatic. */
export function limitsPatch(saved: SavedLimits, draft: ModelLimitsDraft): LimitsPatch {
  const patch: LimitsPatch = {};
  const contextWindowTokens = readTokens(draft.contextSize);
  const maxOutputTokens = readTokens(draft.longestAnswer);
  const supportsImages = PICTURES[draft.pictures];
  if (contextWindowTokens !== (saved.contextWindowTokens ?? null)) patch.contextWindowTokens = contextWindowTokens;
  if (maxOutputTokens !== (saved.maxOutputTokens ?? null)) patch.maxOutputTokens = maxOutputTokens;
  if (supportsImages !== (saved.supportsImages ?? null)) patch.supportsImages = supportsImages;
  return patch;
}

/** The limits in use, for people who can only look. One that nobody knows is left out. */
export function limitFacts(model: SavedLimits & Pick<ModelCatalogEntry, 'detectedLimits'>) {
  const found = model.detectedLimits;
  const { contextWindowTokens: context, maxOutputTokens: answer } = effectiveModelLimits(model, found);
  const pictures = model.supportsImages ?? found?.supportsImages;
  return [
    ...(context == null ? [] : [{ label: 'Context size', value: `${count(context)} tokens` }]),
    ...(answer == null ? [] : [{ label: 'Longest answer', value: `${count(answer)} tokens` }]),
    ...(pictures == null ? [] : [{ label: 'Reads pictures', value: pictures ? 'Yes' : 'No' }]),
  ];
}

function TokensField({
  id,
  label,
  value,
  found,
  problem,
  onChange,
  onLeave,
}: {
  id: string;
  label: string;
  value: string;
  found: number | null | undefined;
  problem: string | null;
  onChange: (text: string) => void;
  onLeave: () => void;
}) {
  return (
    <div>
      <label htmlFor={id} className="ledger-label whitespace-normal">
        {label}
      </label>
      <input
        id={id}
        data-testid={id}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        placeholder={found == null ? 'Automatic' : `Automatic (${count(found)})`}
        value={value}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? `${id}-problem` : undefined}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onLeave}
        className={cn('ledger-input font-mono-tabular', problem && 'border-status-blocked')}
      />
      {problem ? (
        <p role="alert" id={`${id}-problem`} className="mt-1 text-caption font-medium text-bad">
          {problem}
        </p>
      ) : null}
    </div>
  );
}

/** Context size, longest answer and pictures, for a model that the gateway gets wrong. */
export function ModelLimitsSection({
  draft,
  detected,
  showProblems,
  onChange,
  onLeave,
}: {
  draft: ModelLimitsDraft;
  detected: ModelDetectedLimits | null | undefined;
  /** False while somebody is still typing. */
  showProblems: boolean;
  onChange: (change: Partial<ModelLimitsDraft>) => void;
  /** Called when somebody leaves a number field. */
  onLeave: () => void;
}) {
  const found = detected?.supportsImages;
  const choices: Array<{ id: PicturesChoice; label: string }> = [
    { id: 'auto', label: found == null ? 'Automatic' : `Automatic (${found ? 'yes' : 'no'})` },
    { id: 'yes', label: 'Yes' },
    { id: 'no', label: 'No' },
  ];

  const problems = findLimitProblems(draft, detected);
  const automatic = limitsInUse({ ...draft, longestAnswer: '' }, detected);
  const { contextWindowTokens: context, maxOutputTokens: answer } = limitsInUse(draft, detected);
  const parts =
    context === null || answer === null
      ? null
      : [
          { id: 'chat', label: 'Chat', value: context - answer, color: 'var(--viz-1)' },
          { id: 'answer', label: 'Answer', value: answer, color: 'var(--viz-2)' },
        ].map((part) => ({ ...part, display: count(part.value) }));

  return (
    <DrawerSection
      icon={Ruler}
      title="Limits"
      info="The answer always stays below half of the context size, so that the chat has enough room."
      testId="model-limits-section"
    >
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <TokensField
            id="model-context-size"
            label="Context size (tokens)"
            value={draft.contextSize}
            found={detected?.contextWindowTokens}
            problem={showProblems ? problems.contextSize : null}
            onChange={(contextSize) => onChange({ contextSize })}
            onLeave={onLeave}
          />
          <TokensField
            id="model-longest-answer"
            label="Longest answer (tokens)"
            value={draft.longestAnswer}
            found={automatic.maxOutputTokens}
            problem={showProblems ? problems.longestAnswer : null}
            onChange={(longestAnswer) => onChange({ longestAnswer })}
            onLeave={onLeave}
          />
        </div>

        {parts ? (
          <div data-testid="model-limits-picture">
            <SplitBar parts={parts} label="Context size" />
            <Legend className="mt-2" items={parts} />
          </div>
        ) : null}

        <div>
          <p id="model-pictures-label" className="ledger-label">
            Reads pictures
          </p>
          <div
            role="radiogroup"
            aria-labelledby="model-pictures-label"
            className="grid grid-cols-3 gap-1 rounded-xl border border-line bg-paper p-1"
          >
            {choices.map(({ id, label }) => {
              const selected = draft.pictures === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  data-testid={`model-pictures-${id}`}
                  aria-checked={selected}
                  onClick={() => onChange({ pictures: id })}
                  className={cn(
                    'rounded-lg px-3 py-2 text-center text-small transition-[background-color,color,box-shadow] duration-150',
                    selected
                      ? 'bg-card font-semibold text-ink shadow-[var(--elevation-card)] ring-1 ring-plot/35'
                      : 'font-medium text-mid hover:text-ink',
                  )}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        <p className="text-caption text-muted">
          Copilot uses these to plan long chats. Leaving context size empty defaults to 250,000 tokens for Copilot (or less to stay within the per-request input token limit). Set a number here to override it for this model, such as allowing a longer context.
        </p>
      </div>
    </DrawerSection>
  );
}
