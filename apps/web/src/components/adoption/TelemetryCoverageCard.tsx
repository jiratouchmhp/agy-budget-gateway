import { formatClientSurfaceLabel, type ClientTelemetryCoverage } from '@agy/shared';
import { ArrowUpRight, CheckCircle2, Radio, TriangleAlert } from 'lucide-react';
import { Link } from '../../router';
import { canOpenPage } from '../../routes';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { SplitBar } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { linkClass } from '../ui/Page';
import { formatCount, formatPercentWhole } from '../viz';

const num = (n: number) => Math.round(n).toLocaleString('en-US');

function formatVersion(version: string): string {
  if (!version || version === 'unknown' || version === 'gateway-wire-only') return '';
  return ` ${version}`;
}

/**
 * Crisp Client Telemetry Fleet Coverage banner comparing gateway wire capture
 * against direct editor telemetry, active versions/surfaces, and honest `/setup` guidance.
 */
export function TelemetryCoverageCard({
  coverage,
  loading = false,
  compact = false,
  testId = 'tools-telemetry-coverage-card',
}: {
  coverage: ClientTelemetryCoverage | null | undefined;
  loading?: boolean;
  compact?: boolean;
  testId?: string;
}) {
  const { access } = useSession();
  if (!coverage) return null;

  const pct = Math.max(0, Math.min(100, coverage.otlpUserCoveragePct));
  const totalUsers = coverage.totalActiveToolUsers;
  const gatewayOnlyUsers = Math.max(0, totalUsers - coverage.clientOtlpUsers);
  const partialOrMissing = pct < 100;
  const tone = pct >= 85 ? 'good' : pct > 0 ? 'warn' : 'blue';
  const mayOpenSettings = canOpenPage('settings', access);

  const surfaces = [...coverage.bySurface]
    .sort((a, b) => b.uniqueUsers - a.uniqueUsers || b.clientOtlpEvents + b.gatewayWireEvents - (a.clientOtlpEvents + a.gatewayWireEvents))
    .slice(0, compact ? 4 : 6);

  const finding =
    totalUsers === 0
      ? 'No active tool callers in this window yet.'
      : pct === 0
        ? `**${num(coverage.gatewayWireUsers)}** active ${coverage.gatewayWireUsers === 1 ? 'developer' : 'developers'} captured at the gateway; **0%** sending editor telemetry yet.`
        : `**${formatPercentWhole(pct)}** of active tool users (**${num(coverage.clientOtlpUsers)}** of **${num(totalUsers)}**) send direct editor telemetry alongside gateway capture.`;

  return (
    <Card
      span={12}
      wide
      icon={pct >= 85 ? CheckCircle2 : pct > 0 ? Radio : TriangleAlert}
      tone={tone}
      title="Client telemetry fleet coverage"
      finding={finding}
      info="Gateway capture sees every tool call routed through the proxy. Editor telemetry adds exact run times, programming languages, client versions, and turn termination reasons."
      action={
        partialOrMissing ? (
          <div className="flex flex-wrap items-center gap-2">
            <a
              href="/setup"
              data-testid="telemetry-setup-guidance-link"
              className="ledger-btn-secondary ledger-btn-sm inline-flex items-center gap-1"
            >
              <span>Setup guide</span>
              <ArrowUpRight className="size-3.5" strokeWidth={2} aria-hidden="true" />
            </a>
            {mayOpenSettings ? (
              <Link to={{ page: 'settings', view: 'data' }} className={linkClass}>
                Usage data settings
              </Link>
            ) : null}
          </div>
        ) : (
          <Chip tone="good">Full editor coverage</Chip>
        )
      }
      testId={testId}
      className={cn(loading && 'opacity-70 transition-opacity')}
    >
      <div className="space-y-3.5">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-12 md:items-center">
          <div className="space-y-1.5 md:col-span-5">
            <div className="flex items-center justify-between text-caption text-mid">
              <span>Editor telemetry adoption</span>
              <span className="font-mono-tabular font-semibold text-ink">
                {formatPercentWhole(pct)} ({num(coverage.clientOtlpUsers)}/{num(totalUsers)} devs)
              </span>
            </div>
            <SplitBar
              height={10}
              label="Active developers by telemetry layer"
              parts={[
                {
                  id: 'editor',
                  label: 'Editor telemetry',
                  value: coverage.clientOtlpUsers,
                  color: 'var(--good-fill)',
                  display: `${num(coverage.clientOtlpUsers)} devs`,
                },
                {
                  id: 'gateway-only',
                  label: 'Gateway wire only',
                  value: gatewayOnlyUsers,
                  color: 'var(--viz-0)',
                  display: `${num(gatewayOnlyUsers)} devs`,
                },
              ]}
            />
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:col-span-7">
            <div className="rounded-xl border border-line bg-well/45 px-3 py-2">
              <p className="text-caption text-muted">Gateway wire</p>
              <p className="mt-0.5 font-mono-tabular text-body font-semibold text-ink">
                {num(coverage.gatewayWireUsers)} devs
              </p>
              <p className="font-mono-tabular text-caption text-muted">
                {formatCount(coverage.gatewayWireEvents)} calls
              </p>
            </div>
            <div className="rounded-xl border border-line bg-well/45 px-3 py-2">
              <p className="text-caption text-muted">Editor telemetry</p>
              <p className="mt-0.5 font-mono-tabular text-body font-semibold text-ink">
                {num(coverage.clientOtlpUsers)} devs
              </p>
              <p className="font-mono-tabular text-caption text-muted">
                {formatCount(coverage.clientOtlpEvents)} calls
              </p>
            </div>
            <div className="col-span-2 rounded-xl border border-line bg-well/45 px-3 py-2 sm:col-span-1">
              <p className="text-caption text-muted">Coalesced overlap</p>
              <p className="mt-0.5 font-mono-tabular text-body font-semibold text-ink">
                {formatPercentWhole(coverage.coalesceOverlapPct)}
              </p>
              <p className="font-mono-tabular text-caption text-muted">
                {formatCount(coverage.deduplicatedEvents)} matched
              </p>
            </div>
          </div>
        </div>

        {surfaces.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-line pt-3">
            <span className="mr-1 text-caption font-medium text-muted">Active clients:</span>
            {surfaces.map((s) => {
              const label = `${formatClientSurfaceLabel(s.clientSurface)}${formatVersion(s.clientVersion)}`;
              const hasEditor = s.clientOtlpEvents > 0;
              return (
                <Chip
                  key={`${s.clientSurface}-${s.clientVersion}`}
                  tone={hasEditor ? 'good' : 'plain'}
                  title={`${formatCount(s.gatewayWireEvents)} gateway calls, ${formatCount(s.clientOtlpEvents)} editor telemetry events`}
                >
                  {label} · {num(s.uniqueUsers)} {s.uniqueUsers === 1 ? 'dev' : 'devs'}
                  {hasEditor ? ` (${Math.round(s.otlpCoveragePct)}%)` : ' (wire only)'}
                </Chip>
              );
            })}
          </div>
        ) : null}

        {partialOrMissing && !compact ? (
          <p className="text-caption text-mid">
            {pct === 0
              ? 'Run times, programming language mix, and agent turn completion reasons require direct editor telemetry. Share the '
              : 'Some active editors still report at the gateway only. Use the '}
            <a href="/setup" className="font-medium text-plot underline-offset-2 hover:underline">
              workstation setup guide (/setup)
            </a>
            {' to enable full client reporting across remaining machines.'}
          </p>
        ) : null}
      </div>
    </Card>
  );
}
