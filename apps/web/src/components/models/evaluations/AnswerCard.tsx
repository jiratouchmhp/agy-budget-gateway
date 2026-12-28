import type { ReactNode } from 'react';
import { settingKey, type EvalSetting } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { Card } from '../../ui/Card';
import { CountUp } from '../../ui/CountUp';
import { duration, percent, usd, type EvalView, type PickCard } from './evalModel';
import { ModelDot, fullSetting, shortSetting } from './parts';

const COLUMNS = ['', 'sm:grid-cols-1', 'sm:grid-cols-2', 'sm:grid-cols-3'];

/** The answer in one sentence, with up to three settings to compare side by side. */
export function AnswerCard({
  view,
  action,
  onOpen,
}: {
  view: EvalView;
  action?: ReactNode;
  onOpen: (setting: EvalSetting) => void;
}) {
  const { answer, cards } = view;
  const won = answer.state === 'winner';
  const eyebrow = won
    ? 'Best value on these tasks'
    : answer.state === 'not_enough'
      ? answer.headline
      : 'No winner';
  return (
    <Card label="Answer" testId="eval-answer">
      <div className="grid grid-cols-1 items-center gap-x-7 gap-y-5 py-1 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,2fr)]">
        <div className="min-w-0">
          <p className={cn('text-small font-semibold', won ? 'text-plot' : 'text-warn')}>{eyebrow}</p>
          <h2 className="mt-1.5 text-title font-semibold tracking-[-0.025em] text-balance text-secondary-ink sm:text-display">
            {view.headline}
          </h2>
          <p className="mt-2 text-body text-mid">{answer.sentence}</p>
          {action ? <div className="mt-3.5 flex flex-wrap items-center gap-2">{action}</div> : null}
        </div>
        {cards.length > 0 ? (
          <ul className={cn('grid min-w-0 grid-cols-1 gap-3', COLUMNS[cards.length])}>
            {cards.map((card) => (
              <Pick key={card.key} card={card} view={view} won={won} titled={cards.some((c) => c.title)} onOpen={onOpen} />
            ))}
          </ul>
        ) : null}
      </div>
    </Card>
  );
}

function Pick({
  card,
  view,
  won,
  titled,
  onOpen,
}: {
  card: PickCard;
  view: EvalView;
  won: boolean;
  /** Another card has a title, so this one keeps the line free to stay aligned. */
  titled: boolean;
  onOpen: (setting: EvalSetting) => void;
}) {
  const { result } = card;
  const rows: Array<[string, ReactNode]> = [
    [
      'Solved',
      won ? (
        <CountUp value={result.solveRate} format={percent} />
      ) : (
        `${result.solved} of ${result.attempts}`
      ),
    ],
    ['Cost per task', <CountUp key="c" value={result.costPerTaskUsd} format={usd} />],
    ['Time per task', <CountUp key="t" value={result.timePerTaskMs} format={duration} />],
  ];
  return (
    <li className="min-w-0">
      <button
        type="button"
        data-testid={`eval-pick-${settingKey(result.setting)}`}
        aria-label={`${card.title ? `${card.title}: ` : ''}${fullSetting(result)}. See its attempts`}
        onClick={() => onOpen(result.setting)}
        className={cn(
          'flex h-full w-full flex-col rounded-[14px] border px-3.5 py-3 text-left transition-[border-color,box-shadow,transform] duration-200 hover:-translate-y-0.5 hover:shadow-[var(--elevation-card-hover)] motion-reduce:transform-none',
          card.highlight
            ? 'border-accent-border bg-accent-subtle hover:border-plot'
            : 'border-line bg-paper/60 hover:border-line-strong',
        )}
      >
        {card.title ? (
          <span className="block text-caption font-medium text-muted">{card.title}</span>
        ) : titled ? (
          <span className="hidden text-caption sm:block">&nbsp;</span>
        ) : null}
        <span className="mt-1 flex w-full items-center gap-2 text-body font-semibold text-secondary-ink">
          <ModelDot color={view.models.colorOf(result.setting.modelId)} />
          <span className="min-w-0 truncate">{shortSetting(result, view.models)}</span>
        </span>
        <span className="mt-2 grid w-full grid-cols-[auto_1fr] gap-x-2.5 gap-y-1 text-small text-muted">
          {rows.map(([name, value]) => (
            <span key={name} className="contents">
              <span>{name}</span>
              <span className="text-right font-mono-tabular font-semibold text-ink">{value}</span>
            </span>
          ))}
        </span>
      </button>
    </li>
  );
}
