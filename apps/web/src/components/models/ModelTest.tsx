import { useState } from 'react';
import {
  FileLock2,
  Gauge,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { Link } from '../../router';
import { canOpenPage } from '../../routes';
import { useSession } from '../../session';
import { formatLatency } from '../../utils/format';
import { TopUpDrawer, type TopUpDrawerTarget } from '../TopUpDrawer';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { Card, Grid } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import type { Tone } from '../ui/tones';
import { BudgetGauges } from './test/BudgetGauges';
import { RequestCard } from './test/RequestCard';
import { ResultCard, wasStopped } from './test/ResultCard';
import { TestHistory } from './test/TestHistory';
import {
  useModelTest,
  type GuardrailCheckId,
  type GuardrailCheckStatus,
  type ModelTestState,
  type TestOutcome,
} from './test/useModelTest';

const CHECK_META: ReadonlyArray<{
  id: GuardrailCheckId;
  title: string;
  icon: LucideIcon;
}> = [
  { id: 'prompt_injection', title: 'Prompt injection', icon: ShieldAlert },
  { id: 'sdp_masking', title: 'Sensitive data masking', icon: FileLock2 },
  { id: 'tool_mcp_blocking', title: 'Tool / MCP blocking', icon: Wrench },
  { id: 'budget_routing', title: 'Budget & routing', icon: Gauge },
];

const STATUS_BADGE: Record<GuardrailCheckStatus, { label: string; tone: Tone }> = {
  idle: { label: 'Ready', tone: 'plain' },
  running: { label: 'Running…', tone: 'blue' },
  passed: { label: 'Passed', tone: 'good' },
  blocked_expected: { label: 'Blocked (expected)', tone: 'good' },
  monitor_only: { label: 'Monitor only', tone: 'warn' },
  not_configured: { label: 'Not configured', tone: 'plain' },
  failed: { label: 'Failed', tone: 'bad' },
};

/** 1-Click 4-Point Guardrail Check Suite executing 4 real sequential gateway checks. */
function GuardrailCheckSuiteCard({
  test,
  onTrace,
}: {
  test: ModelTestState;
  onTrace: (outcome: TestOutcome) => void;
}) {
  const results = Object.values(test.suiteResults);
  const completedCount = results.filter(
    (r) => r.status !== 'idle' && r.status !== 'running',
  ).length;
  const passingCount = results.filter(
    (r) => r.status === 'passed' || r.status === 'blocked_expected',
  ).length;

  return (
    <Card
      span={12}
      icon={ShieldCheck}
      tone={
        completedCount === 0
          ? 'blue'
          : passingCount === 4
            ? 'good'
            : results.some((r) => r.status === 'failed')
              ? 'bad'
              : 'warn'
      }
      title="4-point guardrail check suite"
      finding={
        test.suiteRunning
          ? 'Running live sequential checks through the gateway…'
          : completedCount > 0
            ? `**${passingCount} of 4** checks verified cleanly against live policies.`
            : 'Verify prompt injection, sensitive data masking, tool blocking, and budget routing in one click.'
      }
      info="Runs four real sequential requests against the active gateway (or local simulator) using your active account and live policies."
      testId="sim-4point-suite-card"
      action={
        <button
          type="button"
          data-testid="sim-run-4point-suite-btn"
          disabled={test.suiteRunning || test.running}
          onClick={() => void test.runFourPointSuite()}
          className="ledger-btn-primary"
        >
          {test.suiteRunning ? (
            <RefreshCw className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Play className="size-3.5" aria-hidden="true" />
          )}
          {test.suiteRunning ? 'Running checks…' : 'Run 4-point check'}
        </button>
      }
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {CHECK_META.map((item) => {
          const res = test.suiteResults[item.id];
          const badge = STATUS_BADGE[res.status];
          return (
            <div
              key={item.id}
              data-testid={`suite-check-${item.id}`}
              className="flex flex-col justify-between gap-2.5 rounded-xl border border-line bg-paper/50 p-3.5 transition-colors hover:border-line-strong"
            >
              <div className="space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <IconTile
                      icon={item.icon}
                      size="sm"
                      tone={res.status === 'idle' ? 'plain' : badge.tone}
                    />
                    <span className="truncate text-small font-semibold text-secondary-ink">
                      {item.title}
                    </span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <Chip
                    tone={badge.tone}
                    icon={res.status === 'running' ? RefreshCw : ShieldCheck}
                  >
                    {badge.label}
                  </Chip>
                  {res.latencyMs !== null ? (
                    <span className="font-mono-tabular text-caption text-muted">
                      {formatLatency(res.latencyMs)}
                    </span>
                  ) : null}
                </div>
                <p className="text-caption leading-snug text-mid">{res.detail}</p>
              </div>

              {res.outcome ? (
                <div className="flex items-center justify-between gap-2 border-t border-line pt-2 text-caption">
                  <button
                    type="button"
                    onClick={() => test.inspectSuiteOutcome(res.outcome!)}
                    className={linkClass}
                  >
                    View pipeline
                  </button>
                  {res.outcome.traceId ? (
                    <button
                      type="button"
                      onClick={() => onTrace(res.outcome!)}
                      className={linkClass}
                    >
                      Inspect trace
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

/** Simulates requests against prompt protection, tool/MCP rules, budget thresholds, and routing policies. */
export function ModelTest() {
  const { access, can, role, userId, buId } = useSession();
  const isAuditor = access.role === 'security_auditor';
  const test = useModelTest();
  const [trace, setTrace] = useState<TestOutcome | null>(null);
  const [topUp, setTopUp] = useState<TopUpDrawerTarget | null>(null);

  if ((test.loading && test.models.length === 0) || (!test.tree && !test.error)) {
    return (
      <Grid>
        <Skeleton className="h-[180px] rounded-2xl [--span:12]" />
        <Skeleton className="h-[540px] rounded-2xl [--span:5]" />
        <Skeleton className="h-[540px] rounded-2xl [--span:7]" />
        <Skeleton className="h-[240px] rounded-2xl" />
      </Grid>
    );
  }
  if (test.error && test.models.length === 0) {
    return <LoadError what="Policy simulator" detail={test.error} onRetry={() => void test.reload()} />;
  }
  if (!test.loading && test.models.length === 0) {
    return (
      <EmptyArt
        scene="shield"
        title="No active models to simulate"
        detail="Verify and enable at least one model in the catalog before running policy simulations here."
        action={
          canOpenPage('models', access) ? (
            <Link to={{ page: 'models' }} className="ledger-btn-secondary">
              Open model catalog
            </Link>
          ) : undefined
        }
      />
    );
  }
  if (!test.person) {
    return (
      <EmptyArt
        scene="list"
        title="No eligible user selected"
        detail="Select an active user with a budget policy to run a policy simulation."
        action={
          canOpenPage('people', access) ? (
            <Link to={{ page: 'people' }} className="ledger-btn-secondary">
              Open People
            </Link>
          ) : undefined
        }
      />
    );
  }

  return (
    <div data-testid="simulator-page">
      <Grid>
        <GuardrailCheckSuiteCard test={test} onTrace={setTrace} />
        <RequestCard test={test} person={test.person} isAuditor={isAuditor} />
        <ResultCard test={test} person={test.person} onTrace={setTrace} onGrant={setTopUp} />
        <BudgetGauges
          person={test.person}
          triggered={
            test.outcome && (wasStopped(test.outcome) || test.outcome.wasDowngraded)
              ? test.outcome.triggeredScope
              : null
          }
        />
        <TestHistory test={test} onTrace={setTrace} />
      </Grid>

      <TraceWaterfallDrawer
        traceId={trace?.traceId ?? null}
        preloadedSpans={trace?.spans}
        onClose={() => setTrace(null)}
      />
      {can.canIssueEmergencyTopUp && !isAuditor ? (
        <TopUpDrawer
          target={topUp}
          userRole={role}
          currentUserId={userId}
          currentBuId={buId}
          onClose={() => setTopUp(null)}
          onCompleted={() => void test.refreshPerson()}
        />
      ) : null}
    </div>
  );
}
