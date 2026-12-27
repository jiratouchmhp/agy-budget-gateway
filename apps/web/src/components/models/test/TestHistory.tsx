import { History } from 'lucide-react';
import { formatDisplayCurrency, formatLatency } from '../../../utils/format';
import { StatusTag } from '../../StatusTag';
import { Card } from '../../ui/Card';
import { VendorMark } from '../../ui/Face';
import { linkClass } from '../../ui/Page';
import { Table, Th } from '../../ui/Table';
import { classifyTestOutcome } from './ResultCard';
import { modelDisplayName, type ModelTestState, type TestOutcome } from './useModelTest';

/** Tests since the page was opened, so models and guardrail verdicts can be compared. */
export function TestHistory({ test, onTrace }: { test: ModelTestState; onTrace: (outcome: TestOutcome) => void }) {
  const { history, models } = test;
  if (history.length === 0) return null;
  const top = (pick: (o: TestOutcome) => number) => Math.max(0, ...history.map((h) => pick(h.outcome)));
  const slowest = top((o) => o.latencyMs);
  const dearest = top((o) => o.usage.estimatedUsd);
  const bar = (value: number, max: number, color: string) => (
    <span aria-hidden="true" className="mt-1 block h-1.5 overflow-hidden rounded-full bg-well">
      <i style={{ width: `${max > 0 ? (100 * value) / max : 0}%`, background: color }} className="anim-grow-x block h-full rounded-full" />
    </span>
  );
  return (
    <Card
      flush
      icon={History}
      title="Tests in this session"
      finding={history.length === 1 ? 'Send another request to compare latency and cost.' : `**${history.length}** requests, newest first.`}
      testId="model-test-history"
    >
      <Table bare label="Tests in this session" minWidth={680}>
        <thead>
          <tr>
            <Th>Time</Th>
            <Th>Model</Th>
            <Th>Result</Th>
            <Th className="w-[18%]">Latency</Th>
            <Th className="w-[18%]">Cost</Th>
            <Th aria-label="Trace" />
          </tr>
        </thead>
        <tbody>
          {history.map(({ id, timestamp, userName, outcome: o }) => {
            const cls = classifyTestOutcome(o);
            return (
              <tr key={id}>
                <td className="font-mono-tabular text-small whitespace-nowrap text-muted">{timestamp}</td>
                <td>
                  <span className="flex items-center gap-2.5">
                    <VendorMark provider={models.find((m) => m.modelId === o.servedModel)?.provider ?? 'custom_openai'} />
                    <span className="min-w-0">
                      <span className="block font-medium text-ink">{modelDisplayName(models, o.servedModel)}</span>
                      <span className="block text-caption text-muted">
                        {o.wasDowngraded ? `Requested ${modelDisplayName(models, o.requestedModel)}` : `As ${userName}`}
                      </span>
                    </span>
                  </span>
                </td>
                <td className="whitespace-nowrap">
                  <StatusTag label={cls.label} tone={cls.tone} />
                </td>
                <td className="font-mono-tabular text-small text-ink">
                  {formatLatency(o.latencyMs)}
                  {bar(o.latencyMs, slowest, 'var(--viz-1)')}
                </td>
                <td className="font-mono-tabular text-small text-ink">
                  {formatDisplayCurrency(o.usage.estimatedUsd, { decimals: 4 })}
                  {bar(o.usage.estimatedUsd, dearest, 'var(--viz-2)')}
                </td>
                <td className="text-right text-small whitespace-nowrap">
                  {o.traceId ? (
                    <button type="button" onClick={() => onTrace(o)} className={linkClass}>
                      Inspect trace
                    </button>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </Table>
    </Card>
  );
}
