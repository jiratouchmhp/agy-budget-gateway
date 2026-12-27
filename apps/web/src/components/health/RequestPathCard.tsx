import { countOf, formatMs, shownStatus } from '@agy/shared';
import { Activity, Cpu, Database, Laptop, Network, ShieldCheck, Sparkles, Wallet } from 'lucide-react';
import type { ExtendedOpsHealthSummaryResponse } from '../../api/client';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { RequestPath, type PathStep } from '../viz';
import type { HealthComponent } from './healthText';

/** The stops of a request with what was measured at each one. */
function pathSteps(summary: ExtendedOpsHealthSummaryResponse, requests: number, isLocal: boolean): PathStep[] {
  const { slo24h: slo, workstationAuth: auth } = summary;
  const find = (id: HealthComponent['id']) => {
    const comp = summary.components.find((c) => c.id === id);
    return comp ? { ...comp, status: shownStatus(comp, isLocal) } : undefined;
  };
  const ms = (value: number | null | undefined, otherwise: string) => (value === null || value === undefined ? otherwise : formatMs(value));

  const gateway = find('gateway');
  const cache = find('redis');
  const armor = find('model_armor');
  const log = find('bigquery_finops');

  const laptops = auth.activeEnrolledDevices ?? auth.activeLoopbackKeys;
  const keys = auth.activePhase1Keys;
  return [
    {
      id: 'laptop',
      icon: Laptop,
      label: 'Workstations',
      detail: laptops > 0 ? `${laptops.toLocaleString('en-US')} active` : keys > 0 ? countOf(keys, 'key in use', 'keys in use') : 'None yet',
      state: laptops + keys > 0 ? 'ok' : 'off',
    },
    {
      id: 'gateway',
      icon: Cpu,
      label: 'Gateway',
      detail: !gateway || gateway.status === 'unconfigured' ? 'Simulated' : gateway.status === 'down' ? 'Unreachable' : ms(gateway.latencyMs, 'Healthy'),
      state: !gateway || gateway.status === 'unconfigured' ? 'off' : gateway.status === 'healthy' ? 'ok' : 'attention',
    },
    {
      id: 'budget',
      icon: Wallet,
      label: 'Budget check',
      detail: cache?.status === 'down' ? 'Unreachable' : cache?.status === 'degraded' ? 'Starting' : ms(slo.avgBudgetCheckMs ?? cache?.latencyMs, 'In memory'),
      state: !cache || cache.status === 'healthy' ? 'ok' : 'attention',
    },
    {
      id: 'protection',
      icon: ShieldCheck,
      label: 'Protection',
      // A status the console lacks permission to read says nothing about the protection itself. The gateway's own checks do.
      ...(!armor || armor.status === 'unconfigured'
        ? { detail: 'Off', state: 'off' as const }
        : armor.status === 'healthy' || (armor.status === 'needs_access' && armor.workedLast24h === true)
          ? { detail: ms(slo.avgModelArmorMs ?? (armor.status === 'healthy' ? armor.latencyMs : null), 'Healthy'), state: 'ok' as const }
          : { detail: armor.status === 'needs_access' && armor.workedLast24h !== false ? 'Missing permission' : 'Needs attention', state: 'attention' as const }),
    },
    {
      id: 'model',
      icon: Sparkles,
      label: 'Model',
      detail: ms(slo.p50LatencyMs, requests > 0 ? 'Not measured' : 'Idle'),
      state: requests > 0 ? 'ok' : 'off',
    },
    {
      id: 'log',
      icon: Database,
      label: 'Usage log',
      detail: !log || log.status === 'unconfigured' ? 'Database' : log.status === 'healthy' ? ms(log.latencyMs, 'Healthy') : 'Needs attention',
      state: !log || log.status === 'unconfigured' || log.status === 'healthy' ? 'ok' : 'attention',
    },
  ];
}

export function RequestPathCard({
  summary,
  requests,
  isLocal,
  checking,
  onRunChecks,
}: {
  summary: ExtendedOpsHealthSummaryResponse;
  requests: number;
  isLocal: boolean;
  checking: boolean;
  onRunChecks: () => void;
}) {
  // Requests only move when they can get past the gateway.
  const isFlowing = requests > 0 && summary.components.some((c) => c.id === 'gateway' && c.status === 'healthy');
  return (
    <Card
      icon={Network}
      title="Request path"
      finding={requests > 0 ? `**${countOf(requests, 'request', 'requests')}** in 24h.` : 'No requests in 24h.'}
      info="Gateway checks and model timings reflect 24-hour medians; gateway and log latency show the latest health probe."
      action={
        <div className="flex flex-wrap items-center gap-2">
          <span data-testid="health-request-path-live-chip">
            <Chip tone="plain">Live 24h</Chip>
          </span>
          <button
            type="button"
            id="health-refresh-btn"
            data-testid="health-refresh-btn"
            disabled={checking}
            onClick={onRunChecks}
            className="ledger-btn-secondary"
          >
            <Activity className={checking ? 'size-3.5 animate-pulse' : 'size-3.5'} strokeWidth={1.75} aria-hidden="true" />
            {checking ? 'Running checks…' : 'Run checks'}
          </button>
        </div>
      }
    >
      <RequestPath label="Request processing path" steps={pathSteps(summary, requests, isLocal)} live={isFlowing} />
    </Card>
  );
}
