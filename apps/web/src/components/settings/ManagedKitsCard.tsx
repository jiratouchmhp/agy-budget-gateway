import { useEffect, useMemo, useRef, useState } from 'react';
import type { MdmBundleResponse, WorkstationOs } from '@agy/shared';
import { Download, Laptop, LaptopMinimalCheck, Monitor, Terminal, type LucideIcon } from 'lucide-react';
import { getMdmBundle } from '../../api/client';
import { useSession } from '../../session';
import { useToast } from '../ToastProvider';
import { SearchableSelect } from '../ui/SearchableSelect';
import { CopyButton, Field, SettingsCard, SwitchRow } from './SettingsCard';
import { downloadTextFile } from './SettingsShared';
import { useSettings, useSettingsCard } from './settingsStore';

type SignInMode = 'broker' | 'mtls' | 'direct_paygo';

const SYSTEMS: ReadonlyArray<{ os: WorkstationOs; name: string; tool: string; icon: LucideIcon }> = [
  { os: 'macos', name: 'macOS', tool: 'Jamf Pro', icon: Laptop },
  { os: 'windows', name: 'Windows', tool: 'Intune', icon: Monitor },
  { os: 'linux', name: 'Linux', tool: 'Ansible', icon: Terminal },
];

/** Hands the browser several files, one after the other so that none is dropped. */
function downloadKit(kit: MdmBundleResponse, timers: number[]) {
  const files: Array<[string, string, string?]> = [
    [kit.installScriptFilename, kit.installScriptContent],
    [`admin_settings.${kit.os}.${kit.mode}.json`, kit.adminSettingsJson, 'application/json;charset=utf-8'],
  ];
  if (kit.detectOrServiceFilename && kit.detectOrServiceContent) files.push([kit.detectOrServiceFilename, kit.detectOrServiceContent]);
  files.forEach((file, i) => {
    timers.push(window.setTimeout(() => downloadTextFile(...file), i * 150));
  });
}

/** Installers for laptops that a company manages: the switch, the options, a preview and the downloads. */
export function ManagedKitsCard() {
  const { settings } = useSettings();
  const { capabilities, tree, role, buId } = useSession();
  const { pushToast } = useToast();
  const card = useSettingsCard('managed', { on: settings.distMdmKitsEnabled ?? true });
  const { on } = card.value;
  const timersRef = useRef<number[]>([]);
  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const id of timers) window.clearTimeout(id);
      timers.length = 0;
    };
  }, []);

  const [mode, setMode] = useState<SignInMode>(capabilities.mtlsEnabled ? 'mtls' : 'broker');
  const [scope, setScope] = useState('');
  const [project, setProject] = useState(capabilities.gcpProjectId ?? '');
  const [busy, setBusy] = useState<WorkstationOs | 'preview' | null>(null);
  const [kit, setKit] = useState<MdmBundleResponse | null>(null);

  const scopes = useMemo(
    () =>
      (tree?.organizations ?? [])
        .flatMap((org) => org.businessUnits)
        .filter((unit) => role !== 'bu_admin' || !buId || unit.buId === buId)
        .flatMap((unit) => [
          { value: `unit:${unit.buId}`, label: unit.name, buId: unit.buId, teamId: undefined as string | undefined },
          ...unit.teams.map((t) => ({ value: `team:${t.teamId}`, label: `${unit.name}: ${t.name}`, buId: unit.buId, teamId: t.teamId as string | undefined })),
        ]),
    [tree, role, buId],
  );

  async function build(os: WorkstationOs, what: WorkstationOs | 'preview') {
    setBusy(what);
    const { name } = SYSTEMS.find((s) => s.os === os) ?? SYSTEMS[0];
    try {
      const chosen = scopes.find((s) => s.value === scope);
      const next = await getMdmBundle(os, {
        mode,
        buId: chosen?.buId,
        teamId: chosen?.teamId,
        ...(mode === 'direct_paygo' && project.trim() ? { gcpProjectId: project.trim() } : {}),
      });
      setKit(next);
      if (what === 'preview') return;
      downloadKit(next, timersRef.current);
      pushToast({ variant: 'success', title: `${name} bundle downloaded` });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: `Could not generate ${name} bundle`,
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setBusy(null);
    }
  }

  // The preview belongs to the options it was made with.
  const choose = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    setKit(null);
  };
  const shown = SYSTEMS.find((s) => s.os === kit?.os);

  return (
    <div data-span="12" data-wide="" className="flex flex-col" data-testid="dist-card-mdm-kits">
      <SettingsCard
        state={card}
        className="flex-1"
        icon={LaptopMinimalCheck}
        tone={on ? 'blue' : 'plain'}
        testId="turnkey-mdm-kits-card"
        title="Managed devices"
        info="Bundles for Jamf Pro, Intune, and Ansible. Deploy these bundles via MDM for zero-touch workstation setup. Choose an authentication mode and model scope, then download the bundle for each OS."
        onSave={() => void card.submit(() => ({ distMdmKitsEnabled: on }), 'Managed device settings saved')}
      >
        <SwitchRow
          id="toggle-dist-mdm-kits"
          label="Enabled"
          name="Enable managed fleet kits"
          canEdit={card.canEdit}
          checked={on}
          onChange={(next) => card.set({ on: next })}
        />
        {on ? (
          <div className="space-y-4 border-t border-line pt-4" data-testid="mdm-kit-downloads">
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Sign-in" htmlFor="mdm-kit-mode">
                <select
                  id="mdm-kit-mode"
                  data-testid="mdm-kit-mode"
                  value={mode}
                  onChange={(e) => choose(setMode)(e.target.value as SignInMode)}
                  className="ledger-input"
                >
                  <option value="broker">Short-lived token</option>
                  <option value="mtls">{capabilities.mtlsEnabled ? 'Device certificate' : 'Device certificate (not active)'}</option>
                  <option value="direct_paygo">Direct Vertex AI (user identity)</option>
                </select>
              </Field>
              <Field label="Model access scope" htmlFor="mdm-kit-scope">
                <SearchableSelect
                  id="mdm-kit-scope"
                  testId="mdm-kit-scope"
                  ariaLabel="Model access scope"
                  value={scope}
                  onChange={choose(setScope)}
                  options={[
                    { value: '', label: role === 'bu_admin' ? 'My business unit' : 'Entire organization' },
                    ...scopes.map((s) => ({ value: s.value, label: s.label })),
                  ]}
                  placeholder={role === 'bu_admin' ? 'My business unit' : 'Entire organization'}
                  searchPlaceholder="Search business units or teams…"
                />
              </Field>
              {mode === 'direct_paygo' ? (
                <Field label="Google Cloud project ID" htmlFor="mdm-kit-gcp-project">
                  <input
                    id="mdm-kit-gcp-project"
                    data-testid="mdm-kit-gcp-project"
                    type="text"
                    placeholder="my-project-id"
                    value={project}
                    onChange={(e) => choose(setProject)(e.target.value)}
                    className="ledger-input font-code"
                  />
                </Field>
              ) : null}
            </div>

            <div className="grid gap-2.5 sm:grid-cols-3">
              {SYSTEMS.map(({ os, name, tool, icon: Icon }) => (
                <button
                  key={os}
                  type="button"
                  id={`btn-download-mdm-kit-${os}`}
                  data-testid={`btn-download-mdm-kit-${os}`}
                  aria-label={`Download ${name} bundle`}
                  aria-busy={busy === os || undefined}
                  disabled={busy !== null}
                  onClick={() => void build(os, os)}
                  className="group flex items-center gap-3 rounded-xl border border-line bg-card p-3 text-left transition-[background-color,border-color,box-shadow] enabled:hover:border-line-strong enabled:hover:bg-well disabled:opacity-60"
                >
                  <Icon className="size-5 shrink-0 text-muted" strokeWidth={1.5} aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <b className="block text-small font-semibold text-ink">{name}</b>
                    <span className="block text-caption text-muted">{busy === os ? 'Preparing…' : tool}</span>
                  </span>
                  <Download className="size-4 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
                </button>
              ))}
            </div>

            <button
              type="button"
              id="btn-preview-mdm-json"
              data-testid="btn-preview-mdm-json"
              disabled={busy !== null}
              aria-busy={busy === 'preview' || undefined}
              onClick={() => void build(kit?.os ?? 'macos', 'preview')}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              Preview settings
            </button>

            {kit && shown ? (
              <div data-testid="mdm-kit-preview" className="anim-fade space-y-3 rounded-xl bg-paper p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-small font-semibold text-ink">Settings for {shown.name}</p>
                  <CopyButton text={kit.adminSettingsJson} label="Copy config" />
                </div>
                <pre
                  data-testid="mdm-json-preview"
                  tabIndex={0}
                  className="max-h-64 overflow-auto rounded-lg border border-line bg-card p-3 font-code text-caption text-ink"
                >
                  {kit.adminSettingsJson}
                </pre>
              </div>
            ) : null}
          </div>
        ) : (
          <p data-testid="mdm-kits-disabled-notice" className="text-small text-mid">
            {card.canEdit ? 'Enable this option to download managed device bundles.' : 'Disabled by an organization admin.'}
          </p>
        )}
      </SettingsCard>
    </div>
  );
}
