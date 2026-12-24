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
    return id === 'proxy' ? 'Not set up. The address of LiteLLM is part of the deployment settings.' : 'Not set up. Enter a table first.';
  if (!ok) return `Cannot be read: ${sanitizePlainText(message)}`;
  if (id === 'proxy') return sanitizePlainText(message);
  return rowCountSampled === undefined ? 'It can be read.' : `It can be read, ${rowCountSampled.toLocaleString('en-US')} rows checked.`;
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
      result = { ok: false, message: err instanceof Error ? err.message : 'The test could not run.' };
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
    detail: has(id) ? 'Set up' : 'Not set up',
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
        detail: log === undefined || log === 'unconfigured' ? 'In the console' : log === 'healthy' ? 'In BigQuery' : 'Cannot be read',
        state: log === 'degraded' || log === 'down' ? 'attention' : 'ok',
      },
      results.log,
    ),
    tested(
      {
        id: 'proxy',
        icon: ListChecks,
        label: 'LiteLLM',
        detail: !has('proxy') ? 'Not set up' : gateway === 'healthy' ? 'Connected' : 'Not reachable',
        state: !has('proxy') ? 'off' : gateway === 'healthy' ? 'ok' : 'attention',
      },
      results.proxy,
    ),
    tested(known('direct', ArrowUpRight, 'Direct calls'), results.direct ?? results.audit),
    known('bill', ReceiptText, 'Google bill'),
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
    { id: 'proxy' as const, title: 'LiteLLM' },
  ];
  return (
    <Card
      icon={Database}
      title="Where the numbers come from"
      finding={describeUsageSources(sources.filter((s) => s.setUp).length, sources.length)}
      info="Every request is written to the request log. LiteLLM counts the same requests again, direct calls are added, and the Google bill shows what was really charged."
    >
      {error ? (
        <LoadError what="The live state" detail={error} onRetry={() => setAttempt((n) => n + 1)} />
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
  table ? <Code>{table}</Code> : elsewhere ? 'Set at deployment' : 'Not set up';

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
      title="Google bill"
      finding={setUp ? 'Connected' : 'Estimates only'}
      info="The billing export of Google Cloud in BigQuery. With it, the console compares its estimates with what you were charged."
      facts={[{ label: 'Table', value: tableValue(settings.bqBillingExportTable, setUp) }]}
      onSave={() => void card.submit(() => ({ bqBillingExportTable: card.value.table.trim() || null }), 'Billing table saved')}
      form={
        <Field label="Billing export table" htmlFor="ops-bq-billing-table" hint="Leave empty if you have none.">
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
      info="Counts calls that skip the gateway: people who call Vertex AI with their own Google identity. The audit log table is the fallback when request logging is off in Vertex AI."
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
          title="Send audit logs to BigQuery"
          icon={SquareTerminal}
          size="lg"
          onClose={() => setShowCommand(false)}
          footer={<CopyButton text={command} label="Copy command" />}
        >
          <p className="text-body text-mid">Run this once in Google Cloud. It creates the audit log table that you can enter here.</p>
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
      info="Security findings and prompt records are removed by a scheduled check. The number of days is part of the deployment settings."
    >
      <FactList
        className="-my-2"
        items={[
          { label: 'Kept for', value: `${days} days` },
          { label: 'Changed in', value: 'Deployment settings' },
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
