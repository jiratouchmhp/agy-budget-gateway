import { EVAL_CHART_NOTES, settingKey, untestedInsight, type EvalSetting } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { Card } from '../../ui/Card';
import { duration, usd, type EvalView } from './evalModel';
import { ModelDot, fullSetting } from './parts';

const COLUMNS = 'grid grid-cols-3 gap-x-4 sm:grid-cols-[minmax(0,1.3fr)_minmax(0,0.6fr)_repeat(2,minmax(0,1fr))] sm:gap-x-6';

/** Cost and time on tasks without tests. Nothing here says which answer was right. */
export function UntestedCard({ view, onOpen }: { view: EvalView; onOpen: (setting: EvalSetting) => void }) {
  const mostCost = Math.max(...view.untested.map((r) => r.costPerTaskUsd), 0);
  const mostTime = Math.max(...view.untested.map((r) => r.timePerTaskMs), 0);
  const least = { cost: Math.min(...view.untested.map((r) => r.costPerTaskUsd)), time: Math.min(...view.untested.map((r) => r.timePerTaskMs)) };
  return (
    <Card title={untestedInsight(view.untested, view.names)} finding={EVAL_CHART_NOTES.untested} testId="eval-untested">
      <div aria-hidden="true" className={cn(COLUMNS, 'items-end px-3 pb-2 text-caption text-muted')}>
        <span className="hidden sm:block" />
        <span>Answered</span>
        <span>Average cost per task</span>
        <span>Average time per task</span>
      </div>
      <ul className="space-y-1">
        {view.untested.map((r) => {
          const color = view.models.shadeOf(r.setting);
          const several = view.untested.length > 1;
          return (
            <li key={settingKey(r.setting)}>
              <button
                type="button"
                data-testid={`eval-untested-${settingKey(r.setting)}`}
                aria-label={`${fullSetting(r)}: answered ${r.answered} of ${r.attempts}, ${usd(r.costPerTaskUsd)} per task, ${duration(r.timePerTaskMs)} per task. See its answers`}
                onClick={() => onOpen(r.setting)}
                className={cn(COLUMNS, 'w-full items-center gap-y-2 rounded-xl px-3 py-2.5 text-left transition-colors duration-150 hover:bg-well/70')}
              >
                <span className="col-span-3 flex min-w-0 items-center gap-2 text-small font-semibold text-secondary-ink sm:col-span-1">
                  <ModelDot color={color} />
                  <span className="min-w-0 truncate">{view.models.labelOf(r.setting)}</span>
                </span>
                <span className="font-mono-tabular text-body whitespace-nowrap text-ink">
                  {r.answered} of {r.attempts}
                </span>
                <Amount text={usd(r.costPerTaskUsd)} share={mostCost > 0 ? r.costPerTaskUsd / mostCost : 0} best={several && r.costPerTaskUsd === least.cost} />
                <Amount text={duration(r.timePerTaskMs)} share={mostTime > 0 ? r.timePerTaskMs / mostTime : 0} best={several && r.timePerTaskMs === least.time} />
              </button>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

function Amount({ text, share, best }: { text: string; share: number; best: boolean }) {
  return (
    <span className="min-w-0">
      <span className={cn('block font-mono-tabular text-body font-semibold whitespace-nowrap', best ? 'text-good' : 'text-secondary-ink')}>{text}</span>
      <span className="mt-1.5 block h-[7px] overflow-hidden rounded-full bg-well">
        <span className="anim-grow-x block h-full rounded-full bg-viz-0" style={{ width: `${Math.round(share * 100)}%` }} />
      </span>
    </span>
  );
}
