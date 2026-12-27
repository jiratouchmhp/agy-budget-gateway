import { useEffect, useState } from 'react';
import {
  describeUsageSources,
  type ConcreteTelemetrySourceId,
  type TestTelemetrySourceResponse,
} from '@agy/shared';
import {
  ArrowUpRight,
  Database,
  ListChecks,
  Network,
  Play,
  ReceiptText,
  ScrollText,
  ShieldCheck,
  SquareTerminal,
} from 'lucide-react';
import {
  getOpsHealthSummary,
  testTelemetrySource,
  type ExtendedOpsHealthSummaryResponse,
} from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import { sanitizePlainText } from '../finops/finopsFormat';
import { Card, Grid } from '../ui/Card';
import { Dialog } from '../ui/Dialog';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import { RequestPath, type PathStep } from '../viz';
import { CopyButton, Field, SettingsCard, TestResult } from './SettingsCard';
import { useSettings, useSettingsCard } from './settingsStore';
import { usageSources, type UsageSource } from './usageSources';

type TestId = 'log' | 'proxy' | 'direct' | 'audit' | 'bill';
type Results = Partial<Record<TestId, Pick<TestTelemetrySourceResponse, 'ok' | 'message'>>>;

const SOURCE: Record<TestId, ConcreteTelemetrySourceId> = {
  log: 'custom_logs',
  proxy: 'litellm',
  direct: 'antigravity_direct',
  audit: 'antigravity_direct',
  bill: 'antigravity_direct',
};

/** The answer in words. A failed read keeps the server's reason, because that says what to fix. */
function wordsFor(id: TestId, { ok, status, message, rowCountSampled }: TestTelemetrySourceResponse): string {
  if (status === 'not_configured') {
    return id === 'proxy'
      ? 'Not configured. The gateway proxy address is managed in deployment settings.'
      : 'Not configured. Enter a BigQuery table first.';
  }
  if (!ok) return `Connection failed: ${sanitizePlainText(message)}`;
  if (id === 'proxy') return sanitizePlainText(message);
  return rowCountSampled === undefined
    ? 'Connection verified.'
    : `Connection verified (${rowCountSampled.toLocaleString('en-US')} rows sampled).`;
}

/** Asks the server to read a source now. Supports single-source and sequential Test All runs. */
function useSourceTests() {
  const [running, setRunning] = useState<TestId | 'all' | null>(null);
  const [results, setResults] = useState<Results>({});

  async function runOne(id: TestId, table?: string): Promise<Results[TestId]> {
    try {
      const answer = await testTelemetrySource({
        source: SOURCE[id],
        ...(table === undefined ? {} : { tableFqn: table.trim() || null }),
      });
      return { ok: answer.ok, message: wordsFor(id, answer) };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Could not run connection test.',
      };
    }
  }

  async function test(id: TestId, table?: string) {
    setRunning(id);
    const result = await runOne(id, table);
    setResults((now) => ({ ...now, [id]: result }));
    setRunning(null);
  }

  async function testAll(targets: Array<{ id: TestId; table?: string }>) {
    setRunning('all');
    for (const target of targets) {
      const result = await runOne(target.id, target.table);
      setResults((now) => ({ ...now, [target.id]: result }));
    }
    setRunning(null);
  }

  const forget = (id: TestId) => setResults((now) => ({ ...now, [id]: undefined }));
  return { running, results, test, testAll, forget };
}
type SourceTests = ReturnType<typeof useSourceTests>;

function TestButton({
  id,
  tests,
  table,
  name,
  label,
  testId,
}: {
  id: TestId;
  tests: SourceTests;
  table?: string;
  name: string;
  label?: string;
  testId?: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={`Test ${name}`}
      disabled={tests.running !== null || table?.trim() === ''}
      aria-busy={tests.running === id || tests.running === 'all' || undefined}
      onClick={() => void tests.test(id, table)}
      className="ledger-btn-secondary ledger-btn-sm shrink-0"
    >
      {label ?? 'Test'}
    </button>
  );
}

function Outcome({ id, tests }: { id: TestId; tests: SourceTests }) {
  const result = tests.results[id];
  return result ? <TestResult ok={result.ok}>{result.message}</TestResult> : null;
}

/** Stacked, non-wrapping copyable BigQuery FQN display. */
function TableFqnBox({
  value,
  managedElsewhere = false,
}: {
  value: string | null | undefined;
  managedElsewhere?: boolean;
}) {
  const trimmed = value?.trim();
  if (!trimmed) {
    return (
      <span className="text-small font-normal text-mid">
        {managedElsewhere ? 'Managed in deployment config' : 'Not configured'}
      </span>
    );
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-paper px-3 py-2">
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-code text-caption font-medium text-ink select-all">
        {trimmed}
      </code>
      <CopyButton text={trimmed} label="Copy" />
    </div>
  );
}

function pathSteps(
  sources: UsageSource[],
  health: ExtendedOpsHealthSummaryResponse,
  results: Results,
): PathStep[] {
  const status = (id: string) => health.components.find((c) => c.id === id)?.status;
  const requests = health.slo24h.totalRequests;
  const has = (id: UsageSource['id']) => sources.some((s) => s.id === id && s.setUp);
  const log = status('bigquery_finops');
  const gateway = status('gateway');

  /** A test someone just ran says more than the last regular check. */
  const tested = (step: PathStep, result: Results[TestId]): PathStep =>
    result ? { ...step, state: result.ok ? 'ok' : 'attention', detail: result.ok ? 'Test passed' : 'Test failed' } : step;
  const known = (id: 'direct' | 'bill', icon: PathStep['icon'], label: string): PathStep => ({
    id,
    icon,
    label,
    detail: has(id) ? 'Configured' : 'Not configured',
    state: has(id) ? 'ok' : 'off',
  });

  return [
    {
      id: 'requests',
      icon: Network,
      label: 'Last 24 hours',
      detail: requests > 0 ? `${requests.toLocaleString('en-US')} ${requests === 1 ? 'request' : 'requests'}` : 'No requests',
      state: requests > 0 ? 'ok' : 'off',
    },
    tested(
      {
        id: 'log',
        icon: ScrollText,
        label: 'Request log',
        detail: log === undefined || log === 'unconfigured' ? 'Console DB' : log === 'healthy' ? 'Warehouse' : 'Unreachable',
        state: log === 'degraded' || log === 'down' ? 'attention' : 'ok',
      },
      results.log,
    ),
    tested(
      {
        id: 'proxy',
        icon: ListChecks,
        label: 'Gateway proxy',
        detail: !has('proxy') ? 'Not configured' : gateway === 'healthy' ? 'Connected' : 'Unreachable',
        state: !has('proxy') ? 'off' : gateway === 'healthy' ? 'ok' : 'attention',
      },
      results.proxy,
    ),
    tested(known('direct', ArrowUpRight, 'Direct calls'), results.direct ?? results.audit),
    tested(known('bill', ReceiptText, 'Cloud billing'), results.bill),
  ];
}

function TelemetryPipelineCard({ tests }: { tests: SourceTests }) {
  const { settings, canEdit } = useSettings();
  const { capabilities } = useSession();
  const [health, setHealth] = useState<ExtendedOpsHealthSummaryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setError(null);
    getOpsHealthSummary()
      .then((h) => active && setHealth(h))
      .catch((err) => active && setError(err instanceof Error ? err.message : 'Try again.'));
    return () => {
      active = false;
    };
  }, [attempt]);

  const sources = usageSources(settings, capabilities);
  const retentionDays = capabilities.deployedPromptAuditRetentionDays ?? settings.promptAuditRetentionDays;

  const rows = [
    { id: 'log' as const, title: 'Request log' },
    { id: 'proxy' as const, title: 'Gateway proxy' },
  ];

  function handleTestAll() {
    const targets: Array<{ id: TestId; table?: string }> = [
      { id: 'log' },
      { id: 'proxy' },
    ];
    if (settings.bqBillingExportTable?.trim()) {
      targets.push({ id: 'bill', table: settings.bqBillingExportTable });
    }
    if (settings.bqAgyVertexDirectTable?.trim()) {
      targets.push({ id: 'direct', table: settings.bqAgyVertexDirectTable });
    }
    if (settings.bqAgyVertexAuditTable?.trim()) {
      targets.push({ id: 'audit', table: settings.bqAgyVertexAuditTable });
    }
    void tests.testAll(targets);
  }

  return (
    <Card
      span={12}
      wide
      icon={Database}
      testId="ops-telemetry-pipeline-card"
      title="Telemetry pipeline"
      finding={describeUsageSources(sources.filter((s) => s.setUp).length, sources.length)}
      info="Every request is recorded in the request log. Gateway proxy telemetry reconciles routed volume, direct calls are added separately, and the Cloud billing export compares estimates against actual billed charges."
      action={
        canEdit ? (
          <button
            type="button"
            data-testid="btn-test-all-telemetry"
            disabled={tests.running !== null}
            aria-busy={tests.running === 'all' || undefined}
            onClick={handleTestAll}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            <Play className="size-3" strokeWidth={2} aria-hidden="true" />
            {tests.running === 'all' ? 'Testing…' : 'Test all'}
          </button>
        ) : null
      }
    >
      {error ? (
        <LoadError what="Data source status" detail={error} onRetry={() => setAttempt((n) => n + 1)} />
      ) : health ? (
        <RequestPath
          label="How usage reaches the console"
          height={76}
          steps={pathSteps(sources, health, tests.results)}
          live={health.slo24h.totalRequests > 0}
        />
      ) : (
        <Skeleton className="h-[76px] w-full" />
      )}

      {canEdit ? (
        <ul className="mt-4 grid gap-x-8 gap-y-3 border-t border-line pt-4 lg:grid-cols-2">
          {rows.map((r) => (
            <li key={r.id} className="space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <b className="min-w-0 text-small font-semibold text-ink">{r.title}</b>
                <TestButton id={r.id} tests={tests} name={r.title} />
              </div>
              <Outcome id={r.id} tests={tests} />
            </li>
          ))}
        </ul>
      ) : null}

      <div
        data-testid="ops-deployed-soc-retention"
        className="mt-4 flex flex-wrap items-center justify-between gap-2.5 border-t border-line pt-3.5 text-small"
      >
        <div className="flex min-w-0 items-center gap-2 text-mid">
          <ShieldCheck className="size-4 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
          <span>
            Prompt records retention:{' '}
            <strong className="font-mono-tabular font-semibold text-ink">
              {retentionDays} days
            </strong>{' '}
            (managed in deployment config)
          </span>
        </div>
        <Link
          to={{ page: 'audit', view: 'security' }}
          data-testid="link-telemetry-security-findings"
          className={linkClass}
        >
          Audit log → Security findings
        </Link>
      </div>
    </Card>
  );
}

function CloudBillingExportCard({ tests }: { tests: SourceTests }) {
  const { settings } = useSettings();
  const { capabilities } = useSession();
  const card = useSettingsCard('bill', { table: settings.bqBillingExportTable ?? '' });
  const setUp = capabilities.billingExportConfigured;
  const activeTable = card.value.table.trim();

  return (
    <SettingsCard
      state={card}
      span={6}
      icon={ReceiptText}
      tone={setUp ? 'blue' : 'plain'}
      testId="ops-billing-export-card"
      title="Cloud billing export"
      finding={setUp ? 'Connected' : 'Estimates only'}
      info="Google Cloud billing export BigQuery table. Compares gateway cost estimates against billed charges."
      facts={[
        {
          label: 'BigQuery table',
          stacked: true,
          value: <TableFqnBox value={settings.bqBillingExportTable} managedElsewhere={setUp} />,
        },
      ]}
      onSave={() =>
        void card.submit(
          () => ({ bqBillingExportTable: activeTable || null }),
          'Billing table saved',
        )
      }
      form={
        <Field
          label="Billing export table"
          htmlFor="ops-bq-billing-table"
          hint="Format: project.dataset.gcp_billing_export_v1_…. Leave blank to use estimates only."
        >
          <input
            id="ops-bq-billing-table"
            data-testid="ops-bq-billing-table"
            type="text"
            placeholder="project.dataset.gcp_billing_export_v1_…"
            value={card.value.table}
            onChange={(e) => {
              card.set({ table: e.target.value });
              tests.forget('bill');
            }}
            className="ledger-input font-code"
          />
        </Field>
      }
    >
      {card.canEdit ? (
        <div className="order-1 space-y-2.5">
          <Outcome id="bill" tests={tests} />
          <div className="flex flex-wrap items-center gap-2">
            <TestButton
              id="bill"
              tests={tests}
              table={activeTable}
              name="Cloud billing export"
              label="Test connection"
              testId="btn-test-billing-export"
            />
            {!activeTable && setUp ? (
              <span className="text-caption text-muted">
                Enter the table path above to run an on-demand connection check.
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </SettingsCard>
  );
}

function logExportCommand(project: string) {
  return `gcloud logging sinks create vertex-direct-usage-sink \\
  bigquery.googleapis.com/projects/${project}/datasets/ai_usage \\
  --project=${project} \\
  --use-partitioned-tables \\
  --log-filter='protoPayload.serviceName="aiplatform.googleapis.com" AND protoPayload.methodName:("GenerateContent" OR "RawPredict") AND NOT protoPayload.authenticationInfo.principalEmail:"agy-gateway-sa"'`;
}

function DirectCallsCard({ tests }: { tests: SourceTests }) {
  const { settings } = useSettings();
  const { capabilities } = useSession();
  const card = useSettingsCard('direct-calls', {
    direct: settings.bqAgyVertexDirectTable ?? '',
    audit: settings.bqAgyVertexAuditTable ?? '',
  });
  const [showCommand, setShowCommand] = useState(false);
  const { direct, audit } = card.value;
  const setUp = usageSources(settings, capabilities).some((s) => s.id === 'direct' && s.setUp);
  const elsewhere = setUp && !settings.bqAgyVertexDirectTable && !settings.bqAgyVertexAuditTable;
  const command = logExportCommand(capabilities.gcpProjectId || '<YOUR_GCP_PROJECT_ID>');

  const tables = [
    {
      id: 'direct' as const,
      input: 'ops-bq-vertex-direct-table',
      label: 'Usage table',
      value: direct,
      savedValue: settings.bqAgyVertexDirectTable,
      example: 'project.dataset.request_response_logging',
    },
    {
      id: 'audit' as const,
      input: 'ops-bq-vertex-audit-table',
      label: 'Audit log table',
      value: audit,
      savedValue: settings.bqAgyVertexAuditTable,
      example: 'project.dataset.cloudaudit_googleapis_com_data_access',
    },
  ];

  return (
    <SettingsCard
      state={card}
      span={6}
      icon={ArrowUpRight}
      tone={setUp ? 'blue' : 'plain'}
      testId="ops-direct-vertex-card"
      title="Direct Vertex AI calls"
      finding={setUp ? 'Tracked' : 'Off'}
      info="Tracks calls that bypass the gateway using individual Google identities on Vertex AI. The audit log table serves as a fallback when Vertex AI request logging is disabled."
      facts={tables.map((t) => ({
        label: t.label,
        stacked: true,
        value: <TableFqnBox value={t.savedValue} managedElsewhere={elsewhere && t.id === 'direct'} />,
      }))}
      onSave={() =>
        void card.submit(
          () => ({ bqAgyVertexDirectTable: direct.trim() || null, bqAgyVertexAuditTable: audit.trim() || null }),
          'Tables for direct calls saved',
        )
      }
      form={
        <>
          {tables.map((t) => (
            <Field key={t.id} label={t.label} htmlFor={t.input}>
              <div className="flex items-center gap-2">
                <input
                  id={t.input}
                  data-testid={t.input}
                  type="text"
                  placeholder={t.example}
                  value={t.value}
                  onChange={(e) => {
                    card.set({ [t.id]: e.target.value });
                    tests.forget(t.id);
                  }}
                  className="ledger-input font-code"
                />
                <TestButton id={t.id} tests={tests} table={t.value} name={t.label} />
              </div>
            </Field>
          ))}
        </>
      }
    >
      {card.canEdit ? (
        <div className="order-1 space-y-2.5">
          <Outcome id="direct" tests={tests} />
          <Outcome id="audit" tests={tests} />
          <div className="flex flex-wrap gap-2">
            {card.editing
              ? null
              : tables
                  .filter((t) => t.value.trim())
                  .map((t) => (
                    <TestButton
                      key={t.id}
                      id={t.id}
                      tests={tests}
                      table={t.value}
                      name={t.label}
                      label={`Test ${t.label.toLowerCase()}`}
                    />
                  ))}
            <button type="button" onClick={() => setShowCommand(true)} className="ledger-btn-secondary ledger-btn-sm">
              <SquareTerminal className="size-3.5" aria-hidden="true" />
              Log export command
            </button>
          </div>
        </div>
      ) : null}
      {showCommand ? (
        <Dialog
          title="Configure audit log export"
          icon={SquareTerminal}
          size="lg"
          onClose={() => setShowCommand(false)}
          footer={<CopyButton text={command} label="Copy command" />}
        >
          <p className="text-body text-mid">
            Run this command once in Google Cloud to create the audit log export table, then enter its table path above.
          </p>
          <pre className="mt-3 rounded-xl border border-line bg-paper p-3 font-code text-caption break-words whitespace-pre-wrap text-ink">
            {command}
          </pre>
        </Dialog>
      ) : null}
    </SettingsCard>
  );
}

export function SettingsDataView() {
  const tests = useSourceTests();
  return (
    <Grid>
      <TelemetryPipelineCard tests={tests} />
      <CloudBillingExportCard tests={tests} />
      <DirectCallsCard tests={tests} />
    </Grid>
  );
}
