import { useLayoutEffect, useRef, useState, type ComponentType, type CSSProperties } from 'react';
import { cn } from '../../utils/cn';
import { delay, stagger } from './parts';
import { VizFrame, type VizBaseProps } from './VizFrame';

export interface PathStep {
  id: string;
  icon: ComponentType<{ size?: number; className?: string }>;
  label: string;
  /** What is known about it now, for example "254 ms". */
  detail: string;
  state: 'ok' | 'attention' | 'off';
}

export interface RequestPathProps extends VizBaseProps {
  steps: readonly PathStep[];
  /** Shows requests moving along the path. Only when there really are some. */
  live?: boolean;
}

const NODE = 158;
const MIN_NODE = 128;
const SLOT = 186;
const MIN_GAP = 12;

const STATE_TEXT = { ok: 'Working', attention: 'Needs attention', off: 'Off' } as const;

/** The stops a request passes, in order. Scrolls sideways when the screen is narrow. */
export function RequestPath({ steps, live = false, height = 100, ...frame }: RequestPathProps) {
  return (
    <VizFrame
      name="RequestPath"
      height={height}
      {...frame}
      empty={steps.length === 0}
      draw={() => ({
        plain: true,
        count: 0,
        hit: () => null,
        point: () => ({ x: 0, y: 0, title: '', rows: [] }),
        html: <Track steps={steps} live={live} height={height} label={frame.label} />,
      })}
    />
  );
}

function Track({ steps, live, height, label }: { steps: readonly PathStep[]; live: boolean; height: number; label: string }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [more, setMore] = useState({ left: false, right: false });
  const n = steps.length;
  const idealFull = n * SLOT - (SLOT - NODE);
  const nodeW =
    n > 1 && width >= 760 && width < idealFull
      ? Math.max(MIN_NODE, Math.min(NODE, Math.floor((width - (n - 1) * MIN_GAP) / n)))
      : NODE;
  const compact = nodeW < 146;
  const minFull = n * nodeW + Math.max(0, n - 1) * (nodeW < NODE ? MIN_GAP : SLOT - NODE);
  const full = Math.max(width, minFull);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => {
      setWidth(el.clientWidth);
      const left = el.scrollLeft > 4;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
      setMore((m) => (m.left === left && m.right === right ? m : { left, right }));
    };
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(el);
    if (el.firstElementChild) watcher.observe(el.firstElementChild);
    el.addEventListener('scroll', measure, { passive: true });
    return () => {
      watcher.disconnect();
      el.removeEventListener('scroll', measure);
    };
  }, [n]);

  const x = (i: number) => (n === 1 ? full / 2 - nodeW / 2 : ((full - nodeW) * i) / (n - 1));
  const fade = `linear-gradient(90deg, ${more.left ? 'transparent, #000 32px' : '#000 0'}, ${more.right ? '#000 calc(100% - 32px), transparent' : '#000 100%'})`;
  const vertical = width > 0 && width < 560;

  if (vertical) {
    return (
      <div ref={scroller} role="group" aria-label={label} className="w-full">
        <ol className="flex flex-col">
          {steps.map((step, i) => {
            const Icon = step.icon;
            const next = steps[i + 1];
            const open = next && step.state !== 'off' && next.state !== 'off';
            return (
              <li key={step.id} className="flex flex-col">
                <div
                  className={cn(
                    'viz-pop flex items-center gap-2.5 rounded-[14px] border bg-card px-3 py-2.5 shadow-ledger',
                    step.state === 'attention' ? 'border-[var(--warn-fill)]' : 'border-line',
                    step.state === 'off' && 'border-dashed',
                  )}
                  style={delay(stagger(i, n, 45, 240))}
                  title={`${step.label}: ${step.detail}`}
                >
                  <span
                    className={cn(
                      'grid size-7 flex-none place-items-center rounded-lg',
                      step.state === 'ok' && 'bg-accent-subtle text-plot',
                      step.state === 'attention' && 'bg-[var(--warn-soft)] text-[color:var(--warn)]',
                      step.state === 'off' && 'bg-well text-muted',
                    )}
                  >
                    <Icon size={15} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <b className="block truncate text-small leading-[17px] font-semibold text-secondary-ink">{step.label}</b>
                    <span className="flex items-center gap-1.5 text-caption text-muted">
                      <i
                        data-live={step.state === 'attention' ? '' : undefined}
                        className={cn('size-2 flex-none rounded-full', step.state === 'attention' && 'viz-pulse')}
                        style={{
                          background:
                            step.state === 'ok' ? 'var(--good-fill)' : step.state === 'attention' ? 'var(--warn-fill)' : 'var(--line-strong)',
                        }}
                      />
                      <span className="truncate">{step.detail}</span>
                      <span className="sr-only">{STATE_TEXT[step.state]}</span>
                    </span>
                  </span>
                </div>
                {next ? (
                  <span
                    aria-hidden="true"
                    className={cn('ml-6 h-3.5 w-0 border-l-2', open ? 'border-solid' : 'border-dashed')}
                    style={{ borderColor: open ? 'var(--heat-2)' : 'var(--line-strong)' }}
                  />
                ) : null}
              </li>
            );
          })}
        </ol>
      </div>
    );
  }

  return (
        <div
          ref={scroller}
          role="group"
          aria-label={label}
          tabIndex={more.left || more.right ? 0 : undefined}
          className="w-full overflow-x-auto overflow-y-hidden rounded-xl [scrollbar-width:thin] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-plot"
          style={more.left || more.right ? { maskImage: fade } : undefined}
        >
          <ol className="relative" style={{ width: width ? full : undefined, height }}>
            {width > 0 &&
              steps.map((step, i) => {
                const Icon = step.icon;
                const next = steps[i + 1];
                const from = x(i) + nodeW;
                const run = i < n - 1 ? x(i + 1) - from : 0;
                const open = next && step.state !== 'off' && next.state !== 'off';
                return (
                  <li key={step.id}>
                    {next && (
                      <span
                        aria-hidden="true"
                        className={cn('absolute border-t-[2.5px]', open ? 'border-solid' : 'border-dashed')}
                        style={{
                          left: from,
                          width: run,
                          top: height / 2 - 1.25,
                          borderColor: open ? 'var(--heat-2)' : 'var(--line-strong)',
                        }}
                      />
                    )}
                    {live &&
                      open &&
                      [0, 750].map((ms) => (
                        <span
                          key={ms}
                          aria-hidden="true"
                          data-live=""
                          className="viz-travel absolute size-2 rounded-full bg-[var(--viz-1)]"
                          style={
                            {
                              left: from - 4,
                              top: height / 2 - 4,
                              '--viz-run': `${run}px`,
                              ...delay(ms + i * 200),
                            } as CSSProperties
                          }
                        />
                      ))}
                    <div
                      className={cn(
                        'viz-pop absolute flex items-center rounded-[14px] border bg-card py-2.5 shadow-ledger',
                        compact ? 'gap-1.5 px-2' : 'gap-2 px-2.5',
                        step.state === 'attention' ? 'border-[var(--warn-fill)]' : 'border-line',
                        step.state === 'off' && 'border-dashed',
                      )}
                      style={{ left: x(i), top: height / 2 - 29, width: nodeW, height: 58, ...delay(stagger(i, n, 45, 300)) }}
                      title={`${step.label}: ${step.detail}`}
                    >
                      <span
                        className={cn(
                          'grid size-7 flex-none place-items-center rounded-lg',
                          step.state === 'ok' && 'bg-accent-subtle text-plot',
                          step.state === 'attention' && 'bg-[var(--warn-soft)] text-[color:var(--warn)]',
                          step.state === 'off' && 'bg-well text-muted',
                        )}
                      >
                        <Icon size={15} />
                      </span>
                      <span className="min-w-0">
                        <b className="block truncate text-small leading-[17px] font-semibold text-secondary-ink">{step.label}</b>
                        <span className="flex items-center gap-1.5 text-caption text-muted">
                          <i
                            data-live={step.state === 'attention' ? '' : undefined}
                            className={cn('size-2 flex-none rounded-full', step.state === 'attention' && 'viz-pulse')}
                            style={{
                              background:
                                step.state === 'ok' ? 'var(--good-fill)' : step.state === 'attention' ? 'var(--warn-fill)' : 'var(--line-strong)',
                            }}
                          />
                          <span className="truncate">{step.detail}</span>
                          <span className="sr-only">{STATE_TEXT[step.state]}</span>
                        </span>
                      </span>
                    </div>
                  </li>
                );
              })}
          </ol>
        </div>
  );
}
