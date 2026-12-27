import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import type { TenantConfigExport } from '@agy/shared';
import {
  Building2,
  Cpu,
  Download,
  FileJson,
  ListChecks,
  RotateCcw,
  Upload,
  Users,
} from 'lucide-react';
import {
  exportTenantConfig,
  getModels,
  importTenantConfig,
  type TenantConfigImportResponse,
} from '../../api/client';
import { useSession } from '../../session';
import { pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { Card } from '../ui/Card';
import { FactList } from '../ui/Page';
import { ConfirmDialog } from './SettingsCard';
import { downloadTextFile } from './SettingsShared';
import { useSettings } from './settingsStore';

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

/** Live inventory tiles + JSON export/import with dry-run preview. */
export function ConfigurationFileCard({ onImported }: { onImported: () => Promise<void> }) {
  const { tree } = useSession();
  const { canEdit } = useSettings();
  const { pushToast } = useToast();
  const [busy, setBusy] = useState<'export' | 'check' | 'apply' | null>(null);
  const [staged, setStaged] = useState<Staged | null>(null);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelCount, setModelCount] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    getModels()
      .then((list) => {
        if (active) setModelCount(list.length);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const inventory = useMemo(() => {
    const units = (tree?.organizations ?? []).flatMap((o) => o.businessUnits);
    const teams = units.flatMap((u) => u.teams).filter((t) => t.active !== false);
    return {
      units: units.length,
      teams: teams.length,
    };
  }, [tree]);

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
      pushToast({
        variant: 'success',
        title: 'Configuration downloaded',
        description: 'Secrets and webhook URLs are excluded.',
      });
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
      if (!config || typeof config !== 'object') {
        throw new Error('The selected file is not a valid configuration file.');
      }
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
      pushToast({
        variant: 'success',
        title: 'Configuration imported',
        description: `Updated ${importedParts(result)}.`,
      });
    });

  const summary = staged?.preview.summary;
  const tiles = [
    {
      id: 'units',
      icon: Building2,
      value: inventory.units.toLocaleString('en-US'),
      label: inventory.units === 1 ? 'unit' : 'units',
    },
    {
      id: 'teams',
      icon: Users,
      value: inventory.teams.toLocaleString('en-US'),
      label: inventory.teams === 1 ? 'team' : 'teams',
    },
    {
      id: 'models',
      icon: Cpu,
      value: modelCount === null ? '–' : modelCount.toLocaleString('en-US'),
      label: modelCount === 1 ? 'model' : 'models',
    },
  ];

  return (
    <Card
      span={4}
      icon={FileJson}
      testId="ops-tenant-config-portability"
      title="Configuration portability"
      finding="Snapshot structure, budgets, and models as JSON."
      info="Includes business units, teams, budgets, models, and guardrails. Secrets and webhook URLs are excluded. Imports display a dry-run preview before applying changes."
    >
      <div className="flex flex-1 flex-col gap-4">
        <dl
          data-testid="config-inventory-tiles"
          className="grid grid-cols-3 gap-2"
        >
          {tiles.map(({ id, icon: Icon, value, label }) => (
            <div
              key={id}
              data-testid={`inventory-tile-${id}`}
              className="rounded-xl border border-line bg-paper px-3 py-2.5 text-center"
            >
              <Icon className="mx-auto size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
              <dd className="mt-1 font-mono-tabular text-lead font-semibold text-secondary-ink">
                {value}
              </dd>
              <dt className="text-caption text-muted">{label}</dt>
            </div>
          ))}
        </dl>

        <p className="text-small text-mid">
          Export your workspace configuration for backups or staging environments. Secrets and webhook URLs are always omitted.
        </p>

        {canEdit ? (
          <div className="mt-auto space-y-3 border-t border-line pt-3.5">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                id="btn-export-tenant-config"
                data-testid="btn-export-tenant-config"
                disabled={busy !== null}
                aria-busy={busy === 'export' || undefined}
                onClick={() => void save()}
                className="ledger-btn-secondary w-full justify-center"
              >
                {busy === 'export' ? null : <Download className="size-3.5" aria-hidden="true" />}
                Export JSON
              </button>
              <button
                type="button"
                disabled={busy !== null}
                aria-busy={busy === 'check' || undefined}
                onClick={() => input.current?.click()}
                className="ledger-btn-secondary w-full justify-center"
              >
                {busy === 'check' ? null : <Upload className="size-3.5" aria-hidden="true" />}
                Import JSON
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
              <div data-testid="tenant-config-dryrun-preview" className="anim-fade rounded-xl border border-line bg-paper p-3.5">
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
                <div className="mt-2.5 flex flex-wrap gap-2">
                  <button
                    type="button"
                    data-testid="btn-apply-tenant-import"
                    onClick={() => setAsking(true)}
                    className="ledger-btn-primary ledger-btn-sm"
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
        ) : (
          <p className="mt-auto border-t border-line pt-3 text-caption text-muted">
            Organization admins can export or import workspace JSON snapshots.
          </p>
        )}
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
