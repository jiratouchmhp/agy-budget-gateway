import { settingKey, type EvalSetting } from '@agy/shared';
import { pluralize } from '../../../utils/format';
import { Card } from '../../ui/Card';
import { Table, Th } from '../../ui/Table';
import { duration, usd, type EvalView } from './evalModel';
import { EffortTag, ModelDot, fullSetting } from './parts';

/** Cost and time on tasks without tests. Nothing here says which answer was right. */
export function UntestedCard({ view, onOpen }: { view: EvalView; onOpen: (setting: EvalSetting) => void }) {
  const mostCost = Math.max(...view.untested.map((r) => r.costPerTaskUsd), 0);
  const mostTime = Math.max(...view.untested.map((r) => r.timePerTaskMs), 0);
  return (
    <Card
      flush
      title="Answered, not tested"
      finding={`${pluralize(view.untestedTasks, 'task')} without tests. Compare cost and time here, not quality.`}
      testId="eval-untested"
    >
      <Table bare label="Cost and time on tasks without tests" minWidth={720}>
        <thead>
          <tr>
            <Th>Model</Th>
            <Th align="right">Answered</Th>
            <Th>Cost per task</Th>
            <Th>Time per task</Th>
          </tr>
        </thead>
        <tbody>
          {view.untested.map((r) => {
            const color = view.models.colorOf(r.setting.modelId);
            return (
              <tr
                key={settingKey(r.setting)}
                data-testid={`eval-untested-${settingKey(r.setting)}`}
                onClick={() => onOpen(r.setting)}
                className="cursor-pointer font-mono-tabular text-ink"
              >
                <td className="whitespace-nowrap">
                  <span className="flex items-center gap-2">
                    <ModelDot color={color} />
                    <button
                      type="button"
                      aria-label={`${fullSetting(r)}. See its answers`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpen(r.setting);
                      }}
                      className="rounded font-semibold hover:underline"
                    >
                      {r.displayName}
                    </button>
                    <EffortTag effort={r.setting.effort} />
                  </span>
                </td>
                <td className="text-right">
                  {r.answered} of {r.attempts}
                </td>
                <td>
                  <Amount text={usd(r.costPerTaskUsd)} share={mostCost > 0 ? r.costPerTaskUsd / mostCost : 0} color={color} />
                </td>
                <td>
                  <Amount text={duration(r.timePerTaskMs)} share={mostTime > 0 ? r.timePerTaskMs / mostTime : 0} color={color} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </Table>
    </Card>
  );
}

function Amount({ text, share, color }: { text: string; share: number; color: string }) {
  return (
    <span className="flex items-center gap-2.5">
      <span aria-hidden="true" className="block h-2 w-[120px] shrink-0 overflow-hidden rounded-full bg-well">
        <span
          className="anim-grow-x block h-full rounded-full"
          style={{ width: `${Math.round(share * 100)}%`, background: color }}
        />
      </span>
      {text}
    </span>
  );
}
