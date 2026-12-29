import type { EvalSetting, SettingResult } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { effortText } from './evalModel';

/** The colour of a model or a setting. Its name is always written next to it. */
export function ModelDot({ color, className }: { color: string; className?: string }) {
  return (
    <span
      aria-hidden="true"
      style={{ background: color }}
      className={cn('inline-block size-2.5 shrink-0 rounded-full', className)}
    />
  );
}

/** An effort level in an outline. Shows nothing for a model without levels. */
export function EffortTag({ effort }: { effort: EvalSetting['effort'] }) {
  const text = effortText(effort);
  return text ? (
    <span className="inline-flex h-5 shrink-0 items-center rounded-full border border-line bg-card px-2 text-caption font-semibold text-mid">
      {text}
    </span>
  ) : null;
}

/** "Gemini 4 Hydrogen, Medium effort" for screen readers and tooltips. */
export function fullSetting(result: Pick<SettingResult, 'setting' | 'displayName'>): string {
  const effort = effortText(result.setting.effort);
  return effort ? `${result.displayName}, ${effort} effort` : result.displayName;
}
