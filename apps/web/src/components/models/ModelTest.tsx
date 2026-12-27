import { useState } from 'react';
import { Link } from '../../router';
import { canOpenPage } from '../../routes';
import { useSession } from '../../session';
import { TopUpDrawer, type TopUpDrawerTarget } from '../TopUpDrawer';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { Grid } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton } from '../ui/Page';
import { BudgetGauges } from './test/BudgetGauges';
import { RequestCard } from './test/RequestCard';
import { ResultCard, wasStopped } from './test/ResultCard';
import { TestHistory } from './test/TestHistory';
import { useModelTest, type TestOutcome } from './test/useModelTest';

/** Simulates a request against prompt protection, budget thresholds, and routing policies. */
export function ModelTest() {
  const { access, can, role, userId, buId } = useSession();
  const isAuditor = role === 'security_auditor';
  const test = useModelTest();
  const [trace, setTrace] = useState<TestOutcome | null>(null);
  const [topUp, setTopUp] = useState<TopUpDrawerTarget | null>(null);

  if ((test.loading && test.models.length === 0) || (!test.tree && !test.error)) {
    return (
      <Grid>
        <Skeleton className="h-[560px] rounded-2xl [--span:5]" />
        <Skeleton className="h-[560px] rounded-2xl [--span:7]" />
        <Skeleton className="h-[250px] rounded-2xl" />
      </Grid>
    );
  }
  if (test.error && test.models.length === 0) {
    return <LoadError what="Policy simulator" detail={test.error} onRetry={() => void test.reload()} />;
  }
  if (!test.loading && test.models.length === 0) {
    return (
      <EmptyArt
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
        <RequestCard test={test} person={test.person} isAuditor={isAuditor} />
        <ResultCard test={test} person={test.person} onTrace={setTrace} onGrant={setTopUp} />
        <BudgetGauges
          person={test.person}
          triggered={test.outcome && (wasStopped(test.outcome) || test.outcome.wasDowngraded) ? test.outcome.triggeredScope : null}
        />
        <TestHistory test={test} onTrace={setTrace} />
      </Grid>

      <TraceWaterfallDrawer traceId={trace?.traceId ?? null} preloadedSpans={trace?.spans} onClose={() => setTrace(null)} />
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
