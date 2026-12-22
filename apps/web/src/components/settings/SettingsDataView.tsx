import { useEffect, useState } from 'react';
import type {
  ConcreteTelemetrySourceId,
  OpsSettings,
  TestTelemetrySourceResponse,
} from '@agy/shared';
import { Check, Copy } from 'lucide-react';
import { ApiError, testTelemetrySource, updateOpsSettings } from '../../api/client';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { sanitizePlainText } from '../finops/finopsFormat';
import { useToast } from '../ToastProvider';
import {
  ReadOnlySettingRows,
  SettingsSection,
  useUnsavedChangesGuard,
} from './SettingsShared';

const SOURCE_LABELS: Record<ConcreteTelemetrySourceId, string> = {
  custom_logs: 'Gateway request logs',
  litellm: 'LiteLLM usage logs',
  antigravity_direct: 'Direct Vertex AI table',
};

export function SettingsDataView({
  settings,
  canEdit,
  onSaved,
  onReload,
}: {
  settings: OpsSettings;
  canEdit: boolean;
  onSaved: (updated: OpsSettings) => Promise<void>;
  onReload: () => Promise<void>;
}) {
  const { capabilities } = useSession();
  const { pushToast } = useToast();

  const [billingTable, setBillingTable] = useState(settings.bqBillingExportTable ?? '');
  const [directTable, setDirectTable] = useState(settings.bqAgyVertexDirectTable ?? '');
  const [auditTable, setAuditTable] = useState(settings.bqAgyVertexAuditTable ?? '');
  const [saving, setSaving] = useState(false);

  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestTelemetrySourceResponse>>({});
  const [copiedCmd, setCopiedCmd] = useState(false);

  useEffect(() => {
    setBillingTable(settings.bqBillingExportTable ?? '');
    setDirectTable(settings.bqAgyVertexDirectTable ?? '');
    setAuditTable(settings.bqAgyVertexAuditTable ?? '');
  }, [settings]);

  const dirty =
    billingTable.trim() !== (settings.bqBillingExportTable ?? '') ||
    directTable.trim() !== (settings.bqAgyVertexDirectTable ?? '') ||
    auditTable.trim() !== (settings.bqAgyVertexAuditTable ?? '');

  useUnsavedChangesGuard(canEdit && dirty);

  const retentionDays =
    capabilities.deployedPromptAuditRetentionDays ?? settings.promptAuditRetentionDays;
  const sinkProject = capabilities.gcpProjectId || '<YOUR_GCP_PROJECT_ID>';
  const sinkCommand = `gcloud logging sinks create vertex-direct-usage-sink \\
  bigquery.googleapis.com/projects/${sinkProject}/datasets/ai_usage \\
  --project=${sinkProject} \\
  --use-partitioned-tables \\
  --log-filter='protoPayload.serviceName="aiplatform.googleapis.com" AND protoPayload.methodName:("GenerateContent" OR "RawPredict") AND NOT protoPayload.authenticationInfo.principalEmail:"agy-gateway-sa"'`;

  async function handleSaveTables() {
    if (!canEdit) return;
    setSaving(true);
    try {
      const updated = await updateOpsSettings({
        bqBillingExportTable: billingTable.trim() || null,
        bqAgyVertexDirectTable: directTable.trim() || null,
        bqAgyVertexAuditTable: auditTable.trim() || null,
        expectedUpdatedAt: settings.updatedAt,
      });
      await onSaved(updated);
      pushToast({ variant: 'success', title: 'Usage data sources saved' });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === 'STALE_SETTINGS')) {
        pushToast({
          variant: 'warning',
          title: 'Settings changed elsewhere',
          description: 'Reloaded the latest saved values. Review and save again.',
        });
        await onReload();
      } else {
        pushToast({
          variant: 'error',
          title: 'Could not save usage data sources',
          description: err instanceof Error ? err.message : 'Save failed.',
        });
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleTestSource(
    resultKey: string,
    source: ConcreteTelemetrySourceId,
    tableFqn?: string,
  ) {
    if (!canEdit) return;
    setTestingKey(resultKey);
    try {
      const res = await testTelemetrySource({
        source,
        ...(tableFqn !== undefined ? { tableFqn: tableFqn.trim() || null } : {}),
      });
      setTestResults((prev) => ({ ...prev, [resultKey]: res }));
      pushToast({
        variant: res.ok ? 'success' : 'warning',
        title: res.ok
          ? `${SOURCE_LABELS[source]} verified`
          : `${SOURCE_LABELS[source]} needs attention`,
        description: sanitizePlainText(res.message),
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Source test failed',
        description: err instanceof Error ? err.message : 'Could not test data source.',
      });
    } finally {
      setTestingKey(null);
    }
  }

  function renderTestOutcome(key: string) {
    const res = testResults[key];
    if (!res) return null;
    return (
      <p
        role="status"
        className={cn('mt-1.5 text-small', res.ok ? 'text-positive' : 'text-status-alert')}
      >
        {sanitizePlainText(res.message)}
      </p>
    );
  }

  return (
    <div className="space-y-8">
      {/* Built-in gateway telemetry checks */}
      <SettingsSection
        title="Gateway telemetry checks"
        hint="Verify that gateway request logs and LiteLLM usage records are arriving normally."
        canEdit={false}
      >
        <div className="divide-y divide-line border-y border-line">
          <div className="flex flex-wrap items-center justify-between gap-4 py-3.5">
            <div className="min-w-0 flex-1">
              <p className="text-body font-medium text-ink">Gateway request logs</p>
              <p className="mt-0.5 text-small text-muted">
                Primary source for per-person budgets, cost breakdowns, and latency tracking.
              </p>
              {renderTestOutcome('custom_logs')}
            </div>
            {canEdit ? (
              <button
                type="button"
                disabled={testingKey !== null}
                onClick={() => void handleTestSource('custom_logs', 'custom_logs')}
                className="ledger-btn-secondary shrink-0"
              >
                {testingKey === 'custom_logs' ? 'Testing…' : 'Test source'}
              </button>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 py-3.5">
            <div className="min-w-0 flex-1">
              <p className="text-body font-medium text-ink">LiteLLM usage logs</p>
              <p className="mt-0.5 text-small text-muted">
                Cross-checks token counts and provider responses against gateway logs.
              </p>
              {renderTestOutcome('litellm')}
            </div>
            {canEdit ? (
              <button
                type="button"
                disabled={testingKey !== null}
                onClick={() => void handleTestSource('litellm', 'litellm')}
                className="ledger-btn-secondary shrink-0"
              >
                {testingKey === 'litellm' ? 'Testing…' : 'Test source'}
              </button>
            ) : null}
          </div>
        </div>
      </SettingsSection>

      {/* BigQuery tables */}
      <SettingsSection
        title="BigQuery billing and direct usage tables"
        hint="Optional BigQuery tables used to reconcile actual Google Cloud bills and track direct Vertex AI calls outside the gateway."
        canEdit={canEdit}
        dirty={dirty}
        saving={saving}
        saveLabel="Save tables"
        onSave={() => void handleSaveTables()}
        onReset={() => {
          setBillingTable(settings.bqBillingExportTable ?? '');
          setDirectTable(settings.bqAgyVertexDirectTable ?? '');
          setAuditTable(settings.bqAgyVertexAuditTable ?? '');
        }}
      >
        {!canEdit ? (
          <ReadOnlySettingRows
            rows={[
              {
                label: 'BigQuery billing export table',
                hint: 'Reconciles estimated costs with actual Google Cloud billing.',
                value: settings.bqBillingExportTable ? (
                  <span className="font-code">{settings.bqBillingExportTable}</span>
                ) : (
                  'Not configured'
                ),
              },
              {
                label: 'Direct Vertex AI usage table',
                hint: 'Tracks token usage for direct Vertex AI callers.',
                value: settings.bqAgyVertexDirectTable ? (
                  <span className="font-code">{settings.bqAgyVertexDirectTable}</span>
                ) : (
                  'Not configured'
                ),
              },
              {
                label: 'Cloud Audit logs table',
                hint: 'Fallback attribution table for direct Vertex AI calls.',
                value: settings.bqAgyVertexAuditTable ? (
                  <span className="font-code">{settings.bqAgyVertexAuditTable}</span>
                ) : (
                  'Not configured'
                ),
              },
            ]}
          />
        ) : (
          <div className="max-w-3xl space-y-5">
            <div>
              <label htmlFor="ops-bq-billing-table" className="ledger-label whitespace-normal">
                BigQuery billing export table
              </label>
              <input
                id="ops-bq-billing-table"
                data-testid="ops-bq-billing-table"
                type="text"
                placeholder="project.billing_export.gcp_billing_export_v1_…"
                value={billingTable}
                onChange={(e) => setBillingTable(e.target.value)}
                className="ledger-input font-code"
              />
              <p className="ledger-hint">
                Matches gateway cost estimates against your actual Google Cloud bill. Leave blank if
                not configured.
              </p>
            </div>

            <div>
              <label htmlFor="ops-bq-vertex-direct-table" className="ledger-label whitespace-normal">
                Direct Vertex AI usage table
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id="ops-bq-vertex-direct-table"
                  data-testid="ops-bq-vertex-direct-table"
                  type="text"
                  placeholder="project.dataset.vertex_request_response_logging"
                  value={directTable}
                  onChange={(e) => setDirectTable(e.target.value)}
                  className="ledger-input font-code"
                />
                <button
                  type="button"
                  disabled={testingKey !== null || !directTable.trim()}
                  onClick={() =>
                    void handleTestSource('direct', 'antigravity_direct', directTable)
                  }
                  className="ledger-btn-secondary shrink-0"
                >
                  {testingKey === 'direct' ? 'Testing…' : 'Test source'}
                </button>
              </div>
              <p className="ledger-hint">
                Captures token counts for people calling Vertex AI directly with their own identity.
              </p>
              {renderTestOutcome('direct')}
            </div>

            <div>
              <label htmlFor="ops-bq-vertex-audit-table" className="ledger-label whitespace-normal">
                Cloud Audit logs table (optional fallback)
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id="ops-bq-vertex-audit-table"
                  data-testid="ops-bq-vertex-audit-table"
                  type="text"
                  placeholder="project.dataset.cloudaudit_googleapis_com_data_access"
                  value={auditTable}
                  onChange={(e) => setAuditTable(e.target.value)}
                  className="ledger-input font-code"
                />
                <button
                  type="button"
                  disabled={testingKey !== null || !auditTable.trim()}
                  onClick={() => void handleTestSource('audit', 'antigravity_direct', auditTable)}
                  className="ledger-btn-secondary shrink-0"
                >
                  {testingKey === 'audit' ? 'Testing…' : 'Test source'}
                </button>
              </div>
              <p className="ledger-hint">
                Attributes direct Vertex AI usage from Cloud Audit Logs when request-response
                logging is off.
              </p>
              {renderTestOutcome('audit')}
            </div>

            <details className="rounded-xl border border-line bg-paper p-3.5 text-small">
              <summary className="cursor-pointer font-medium text-ink">
                Show command to create a Cloud Audit log export sink
              </summary>
              <div className="mt-3 space-y-2">
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(sinkCommand);
                      setCopiedCmd(true);
                      window.setTimeout(() => setCopiedCmd(false), 1600);
                    }}
                    className="ledger-btn-secondary"
                  >
                    {copiedCmd ? (
                      <Check className="size-3.5 text-positive" aria-hidden="true" />
                    ) : (
                      <Copy className="size-3.5" aria-hidden="true" />
                    )}
                    {copiedCmd ? 'Copied' : 'Copy command'}
                  </button>
                </div>
                <pre className="overflow-x-auto rounded-lg border border-line bg-card p-3 font-code text-caption leading-relaxed text-ink">
                  {sinkCommand}
                </pre>
              </div>
            </details>
          </div>
        )}
      </SettingsSection>

      {/* Prompt audit retention */}
      <SettingsSection
        title="Prompt audit retention"
        hint="How long security findings and prompt audit records are kept before automatic cleanup."
        canEdit={false}
        testId="ops-deployed-soc-retention"
      >
        <ReadOnlySettingRows
          rows={[
            {
              label: 'Retention window',
              hint: 'Configured in deployment settings and enforced automatically by scheduled checks.',
              value: `${retentionDays} days`,
            },
          ]}
        />
      </SettingsSection>
    </div>
  );
}
