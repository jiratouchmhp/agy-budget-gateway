import { useRef, useState, type ChangeEvent } from 'react';
import type { TenantConfigExport } from '@agy/shared';
import { Download, FileJson, ListChecks, RotateCcw, Upload } from 'lucide-react';
import { exportTenantConfig, importTenantConfig, type TenantConfigImportResponse } from '../../api/client';
import { useSession } from '../../session';
import { pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { Card } from '../ui/Card';
import { FactList } from '../ui/Page';
import { ConfirmDialog } from './SettingsCard';
import { downloadTextFile } from './SettingsShared';

/** Opens the setup guide again, or starts it from the beginning. */
export function SetupGuideCard() {
  const { setupFinished, openSetup, restartSetup } = useSession();
  const { pushToast } = useToast();
  const [asking, setAsking] = useState(false);
  const [resetting, setResetting] = useState(false);
  if (!openSetup) return null;

  async function reset() {
    if (!restartSetup) return;
    setResetting(true);
    try {
      await restartSetup();
      setAsking(false);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not reset setup guide',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setResetting(false);
    }
  }

  return (
    <Card
      span={4}
      icon={ListChecks}
      tone={setupFinished ? 'good' : 'warn'}
      testId="ops-setup-wizard-card"
      title="Setup guide"
      finding={setupFinished ? 'Completed' : 'Incomplete'}
      info="Walks through sign-in, initial budgets, and billing. You can reopen it at any time."
    >
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          id="btn-ops-open-wizard"
          data-testid="btn-ops-open-wizard"
          onClick={openSetup}
          className="ledger-btn-secondary"
        >
          Open setup guide
        </button>
        {restartSetup ? (
          <button
            type="button"
            id="btn-ops-reset-wizard"
            data-testid="btn-ops-reset-wizard"
            onClick={() => setAsking(true)}
            className="ledger-btn-secondary"
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            Reset
          </button>
        ) : null}
      </div>
      {asking ? (
        <ConfirmDialog
          title="Reset the setup guide?"
          icon={RotateCcw}
          danger
          busy={resetting}
          confirm="Reset and open"
          onConfirm={() => void reset()}
          onClose={() => setAsking(false)}
        >
          <p>The guide restarts from step 1. Existing budgets, models, and users remain unchanged.</p>
        </ConfirmDialog>
      ) : null}
    </Card>
  );
}

interface Staged {
  name: string;
  config: TenantConfigExport;
  preview: TenantConfigImportResponse;
}

const importedParts = ({ summary }: TenantConfigImportResponse) =>
  `${pluralize(summary.teamsUpserted, 'team')}, ${pluralize(summary.policiesUpserted, 'budget')} and ${pluralize(summary.modelsUpserted, 'model')}`;

/** Saves the configuration as a file and reads one back, after showing what it would change. */
export function ConfigurationFileCard({ onImported }: { onImported: () => Promise<void> }) {
  const { pushToast } = useToast();
  const [busy, setBusy] = useState<'export' | 'check' | 'apply' | null>(null);
  const [staged, setStaged] = useState<Staged | null>(null);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  async function run(kind: NonNullable<typeof busy>, work: () => Promise<void>) {
    setBusy(kind);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Operation failed. Please try again.');
    } finally {
      setBusy(null);
    }
  }

  const save = () =>
    run('export', async () => {
      const config = await exportTenantConfig();
      downloadTextFile(
        `agy-config-${new Date().toISOString().slice(0, 10)}.json`,
        JSON.stringify(config, null, 2),
        'application/json;charset=utf-8',
      );
      pushToast({ variant: 'success', title: 'Configuration downloaded', description: 'Secrets and webhook URLs are excluded.' });
    });

  async function check(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setStaged(null);
    await run('check', async () => {
      let config: TenantConfigExport;
      try {
        config = JSON.parse(await file.text()) as TenantConfigExport;
      } catch {
        throw new Error('The selected file is not a valid configuration file.');
      }
      if (!config || typeof config !== 'object') throw new Error('The selected file is not a valid configuration file.');
      setStaged({ name: file.name, config, preview: await importTenantConfig(config, true) });
    });
    if (input.current) input.current.value = '';
  }

  const apply = () =>
    run('apply', async () => {
      if (!staged) return;
      const result = await importTenantConfig(staged.config, false).finally(() => setAsking(false));
      setStaged(null);
      await onImported();
      pushToast({ variant: 'success', title: 'Configuration imported', description: `Updated ${importedParts(result)}.` });
    });

  const summary = staged?.preview.summary;
  return (
    <Card
      span={4}
      icon={FileJson}
      testId="ops-tenant-config-portability"
      title="Configuration file"
      info="Includes business units, teams, budgets, models, and guardrails. Secrets and webhook URLs are excluded. Imports display a dry-run preview before applying changes."
    >
      <div className="space-y-4">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            id="btn-export-tenant-config"
            data-testid="btn-export-tenant-config"
            disabled={busy !== null}
            aria-busy={busy === 'export' || undefined}
            onClick={() => void save()}
            className="ledger-btn-secondary"
          >
            {busy === 'export' ? null : <Download className="size-3.5" aria-hidden="true" />}
            Export
          </button>
          <button
            type="button"
            disabled={busy !== null}
            aria-busy={busy === 'check' || undefined}
            onClick={() => input.current?.click()}
            className="ledger-btn-secondary"
          >
            {busy === 'check' ? null : <Upload className="size-3.5" aria-hidden="true" />}
            Import
          </button>
          <input
            ref={input}
            id="input-import-tenant-config"
            data-testid="input-import-tenant-config"
            type="file"
            accept=".json,application/json"
            aria-label="Configuration file to import"
            tabIndex={-1}
            onChange={(e) => void check(e)}
            className="sr-only"
          />
        </div>
        {error ? (
          <p role="alert" className="rounded-lg bg-bad-soft px-3 py-2 text-small break-words text-bad">
            {error}
          </p>
        ) : null}
        {staged && summary ? (
          <div data-testid="tenant-config-dryrun-preview" className="anim-fade rounded-xl bg-paper p-3.5">
            <p className="text-small font-semibold break-all text-ink">{staged.name}</p>
            <p className="text-caption text-mid">Dry-run preview (no changes applied yet):</p>
            <FactList
              className="mt-1"
              items={[
                { label: 'Organizations', value: summary.organizationsUpserted },
                { label: 'Business units', value: summary.businessUnitsUpserted },
                { label: 'Teams', value: summary.teamsUpserted },
                { label: 'Budgets', value: summary.policiesUpserted },
                { label: 'Models', value: summary.modelsUpserted },
              ]}
            />
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                data-testid="btn-apply-tenant-import"
                onClick={() => setAsking(true)}
                className="ledger-btn-secondary ledger-btn-sm"
              >
                Apply
              </button>
              <button type="button" onClick={() => setStaged(null)} className="ledger-btn-secondary ledger-btn-sm">
                Discard
              </button>
            </div>
          </div>
        ) : null}
      </div>
      {asking && staged ? (
        <ConfirmDialog
          title="Apply this configuration?"
          icon={Upload}
          tone="blue"
          busy={busy === 'apply'}
          confirm="Apply configuration"
          onConfirm={() => void apply()}
          onClose={() => setAsking(false)}
        >
          <p>
            <span className="font-code break-all text-ink">{staged.name}</span> updates {importedParts(staged.preview)}.
          </p>
        </ConfirmDialog>
      ) : null}
    </Card>
  );
}
