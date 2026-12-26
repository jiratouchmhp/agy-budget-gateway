import { useEffect, useState } from 'react';
import { describeUsageSources, type ConcreteTelemetrySourceId, type OpsSettings, type TestTelemetrySourceResponse } from '@agy/shared';
import { ArrowUpRight, Database, ListChecks, Network, ReceiptText, ScrollText, ShieldCheck, SquareTerminal } from 'lucide-react';
import { getOpsHealthSummary, testTelemetrySource, type ExtendedOpsHealthSummaryResponse } from '../../api/client';
import { useSession } from '../../session';
import { sanitizePlainText } from '../finops/finopsFormat';
import { Card, Grid } from '../ui/Card';
import { Dialog } from '../ui/Dialog';
import { FactList, LoadError, Skeleton } from '../ui/Page';
import { RequestPath, type PathStep } from '../viz';
import { Code, CopyButton, Field, SettingsCard, TestResult } from './SettingsCard';
import { useSettings, useSettingsCard } from './settingsStore';
import { usageSources, type UsageSource } from './usageSources';

type TestId = 'log' | 'proxy' | 'direct' | 'audit';
type Results = Partial<Record<TestId, Pick<TestTelemetrySourceResponse, 'ok' | 'message'>>>;

const SOURCE: Record<TestId, ConcreteTelemetrySourceId> = {
  log: 'custom_logs',
  proxy: 'litellm',
  direct: 'antigravity_direct',
  audit: 'antigravity_direct',
};

/** The answer in words. A failed read keeps the server's reason, because that says what to fix. */
function wordsFor(id: TestId, { ok, status, message, rowCountSampled }: TestTelemetrySourceResponse): string {
  if (status === 'not_configured')
    return id === 'proxy'
      ? 'Not configured. The gateway proxy address is managed in deployment settings.'
      : 'Not configured. Enter a table first.';
  if (!ok) return `Connection failed: ${sanitizePlainText(message)}`;
  if (id === 'proxy') return sanitizePlainText(message);
  return rowCountSampled === undefined
    ? 'Connection verified.'
    : `Connection verified (${rowCountSampled.toLocaleString('en-US')} rows sampled).`;
}

/** Asks the server to read a source now. One test at a time. */
function useSourceTests() {
  const [running, setRunning] = useState<TestId | null>(null);
  const [results, setResults] = useState<Results>({});
  async function test(id: TestId, table?: string) {
    setRunning(id);
    let result: Results[TestId];
    try {
      const answer = await testTelemetrySource({ source: SOURCE[id], ...(table === undefined ? {} : { tableFqn: table.trim() || null }) });
      result = { ok: answer.ok, message: wordsFor(id, answer) };
    } catch (err) {
      result = { ok: false, message: err instanceof Error ? err.message : 'Could not run connection test.' };
    }
    setResults((now) => ({ ...now, [id]: result }));
    setRunning(null);
  }
  const forget = (id: TestId) => setResults((now) => ({ ...now, [id]: undefined }));
  return { running, results, test, forget };
}
type SourceTests = ReturnType<typeof useSourceTests>;

function TestButton({ id, tests, table, name, long }: { id: TestId; tests: SourceTests; table?: string; name: string; long?: boolean }) {
  return (
    <button
      type="button"
      aria-label={`Test ${name}`}
      disabled={tests.running !== null || table?.trim() === ''}
      aria-busy={tests.running === id || undefined}
      onClick={() => void tests.test(id, table)}
      className="ledger-btn-secondary ledger-btn-sm shrink-0"
    >
      {long ? `Test ${name.toLowerCase()}` : 'Test'}
    </button>
  );
}

function Outcome({ id, tests }: { id: TestId; tests: SourceTests }) {
  const result = tests.results[id];
  return result ? <TestResult ok={result.ok}>{result.message}</TestResult> : null;
}

function pathSteps(sources: UsageSource[], health: ExtendedOpsHealthSummaryResponse, results: Results): PathStep[] {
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
        detail: log === undefined || log === 'unconfigured' ? 'Console database' : log === 'healthy' ? 'Usage warehouse' : 'Unreachable',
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
    known('bill', ReceiptText, 'Cloud billing export'),
  ];
}

function PathCard({ tests }: { tests: SourceTests }) {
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
  const rows = [
    { id: 'log' as const, title: 'Request log' },
    { id: 'proxy' as const, title: 'Gateway proxy' },
  ];
  return (
    <Card
      icon={Database}
      title="Usage data sources"
      finding={describeUsageSources(sources.filter((s) => s.setUp).length, sources.length)}
      info="Every request is recorded in the request log. Gateway proxy telemetry reconciles routed volume, direct calls are added separately, and the Cloud billing export compares estimates against actual billed charges."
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
    </Card>
  );
}

const tableValue = (table: string | null | undefined, elsewhere = false) =>
  table ? <Code>{table}</Code> : elsewhere ? 'Managed in deployment config' : 'Not configured';

function BillCard() {
  const { settings } = useSettings();
  const { capabilities } = useSession();
  const card = useSettingsCard('bill', { table: settings.bqBillingExportTable ?? '' });
  const setUp = capabilities.billingExportConfigured;
  return (
    <SettingsCard
      state={card}
      icon={ReceiptText}
      tone={setUp ? 'blue' : 'plain'}
      title="Cloud billing export"
      finding={setUp ? 'Connected' : 'Estimates only'}
      info="Google Cloud billing export table. Compares gateway cost estimates against billed charges."
      facts={[{ label: 'Table', value: tableValue(settings.bqBillingExportTable, setUp) }]}
      onSave={() => void card.submit(() => ({ bqBillingExportTable: card.value.table.trim() || null }), 'Billing table saved')}
      form={
        <Field label="Billing export table" htmlFor="ops-bq-billing-table" hint="Leave blank if no billing export table is configured.">
          <input
            id="ops-bq-billing-table"
            data-testid="ops-bq-billing-table"
            type="text"
            placeholder="project.dataset.gcp_billing_export_v1_…"
            value={card.value.table}
            onChange={(e) => card.set({ table: e.target.value })}
            className="ledger-input font-code"
          />
        </Field>
      }
    />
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
    { id: 'direct' as const, input: 'ops-bq-vertex-direct-table', label: 'Usage table', value: direct, example: 'project.dataset.request_response_logging' },
    { id: 'audit' as const, input: 'ops-bq-vertex-audit-table', label: 'Audit log table', value: audit, example: 'project.dataset.cloudaudit_googleapis_com_data_access' },
  ];

  return (
    <SettingsCard
      state={card}
      icon={ArrowUpRight}
      tone={setUp ? 'blue' : 'plain'}
      title="Direct calls"
      finding={setUp ? 'Tracked' : 'Off'}
      info="Tracks calls that bypass the gateway using individual Google identities on Vertex AI. The audit log table serves as a fallback when Vertex AI request logging is disabled."
      facts={tables.map((t) => ({
        label: t.label,
        value: tableValue(settings[t.id === 'direct' ? 'bqAgyVertexDirectTable' : 'bqAgyVertexAuditTable'], elsewhere && t.id === 'direct'),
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
                  .map((t) => <TestButton key={t.id} id={t.id} tests={tests} table={t.value} name={t.label} long />)}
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
          <p className="text-body text-mid">Run this command once in Google Cloud to create the audit log export table, then enter its table path above.</p>
          <pre className="mt-3 rounded-xl border border-line bg-paper p-3 font-code text-caption break-words whitespace-pre-wrap text-ink">{command}</pre>
        </Dialog>
      ) : null}
    </SettingsCard>
  );
}

function RecordsCard({ settings }: { settings: OpsSettings }) {
  const { capabilities } = useSession();
  const days = capabilities.deployedPromptAuditRetentionDays ?? settings.promptAuditRetentionDays;
  return (
    <Card
      span={4}
      icon={ShieldCheck}
      testId="ops-deployed-soc-retention"
      title="Prompt records"
      info="Security findings and prompt records are purged automatically by a scheduled job. Retention duration is configured in deployment settings."
    >
      <FactList
        className="-my-2"
        items={[
          { label: 'Retention period', value: `${days} days` },
          { label: 'Managed in', value: 'Deployment config' },
        ]}
      />
    </Card>
  );
}

export function SettingsDataView() {
  const { settings } = useSettings();
  const tests = useSourceTests();
  return (
    <Grid>
      <PathCard tests={tests} />
      <BillCard />
      <DirectCallsCard tests={tests} />
      <RecordsCard settings={settings} />
    </Grid>
  );
}
