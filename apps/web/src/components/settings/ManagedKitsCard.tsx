import { useEffect, useMemo, useRef, useState } from 'react';
import {
  EXTENSION_DISPLAY_NAME,
  type MdmBundleResponse,
  type MdmManagedToolPolicyFile,
  type WorkstationOs,
} from '@agy/shared';
import {
  AlertTriangle,
  Download,
  Laptop,
  LaptopMinimalCheck,
  Monitor,
  ShieldCheck,
  Terminal,
  type LucideIcon,
} from 'lucide-react';
import { getMdmBundle } from '../../api/client';
import { useSession } from '../../session';
import { useToast } from '../ToastProvider';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Segmented } from '../ui/KpiTabs';
import { SearchableSelect } from '../ui/SearchableSelect';
import { CopyButton, Field, OnOff } from './SettingsCard';
import { ToggleSwitch, downloadTextFile } from './SettingsShared';
import { useSettings, useSettingsCard } from './settingsStore';

type RolloutKitMode = 'extension_only' | 'extension_and_agent';
type MdmBundleWithUserScript = MdmBundleResponse & {
  userInstallScriptFilename?: string;
  userInstallScriptContent?: string;
};

const POLICY_TOOL_LABELS: Record<MdmManagedToolPolicyFile['tool'], string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
};

const SYSTEMS: ReadonlyArray<{ os: WorkstationOs; name: string; tool: string; icon: LucideIcon }> = [
  { os: 'macos', name: 'macOS', tool: 'Jamf Pro', icon: Laptop },
  { os: 'windows', name: 'Windows', tool: 'Microsoft Intune', icon: Monitor },
  { os: 'linux', name: 'Linux', tool: 'Ansible', icon: Terminal },
];

/** Hands the browser several files, one after the other so that none is dropped. */
function downloadKit(kit: MdmBundleWithUserScript, timers: number[]) {
  const files: Array<[string, string, string?]> = [
    [kit.installScriptFilename, kit.installScriptContent],
    [`admin_settings.${kit.os}.${kit.mode}.json`, kit.adminSettingsJson, 'application/json;charset=utf-8'],
  ];
  if (kit.detectOrServiceFilename && kit.detectOrServiceContent) {
    files.push([kit.detectOrServiceFilename, kit.detectOrServiceContent]);
  }
  if (kit.userInstallScriptContent) {
    files.push([
      kit.userInstallScriptFilename || 'install-user-extension.ps1',
      kit.userInstallScriptContent,
    ]);
  }
  files.forEach((file, i) => {
    timers.push(window.setTimeout(() => downloadTextFile(...file), i * 150));
  });
}

/** IT Fleet Rollout kits for Jamf Pro, Microsoft Intune, and Ansible. */
export function ManagedKitsCard() {
  const { settings } = useSettings();
  const { tree, role, buId } = useSession();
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

  const [mode, setMode] = useState<RolloutKitMode>('extension_only');
  const [scope, setScope] = useState('');
  const [includeToolPolicies, setIncludeToolPolicies] = useState(false);
  const [busy, setBusy] = useState<WorkstationOs | 'preview' | null>(null);
  const [kit, setKit] = useState<MdmBundleWithUserScript | null>(null);
  const [activePolicyKey, setActivePolicyKey] = useState<string>('');

  const scopes = useMemo(
    () =>
      (tree?.organizations ?? [])
        .flatMap((org) => org.businessUnits)
        .filter((unit) => role !== 'bu_admin' || !buId || unit.buId === buId)
        .flatMap((unit) => [
          { value: `unit:${unit.buId}`, label: unit.name, buId: unit.buId, teamId: undefined as string | undefined },
          ...unit.teams.map((t) => ({
            value: `team:${t.teamId}`,
            label: `${unit.name}: ${t.name}`,
            buId: unit.buId,
            teamId: t.teamId as string | undefined,
          })),
        ]),
    [tree, role, buId],
  );

  const includesAgent = mode === 'extension_and_agent';

  async function build(os: WorkstationOs, what: WorkstationOs | 'preview') {
    setBusy(what);
    const { name } = SYSTEMS.find((s) => s.os === os) ?? SYSTEMS[0];
    try {
      const chosen = scopes.find((s) => s.value === scope);
      const next = await getMdmBundle(os, {
        mode,
        buId: chosen?.buId,
        teamId: chosen?.teamId,
        includeToolPolicies: includeToolPolicies || undefined,
      });
      setKit(next);
      const firstPolicy = next.managedToolPolicies?.[0];
      setActivePolicyKey(firstPolicy ? `${firstPolicy.tool}:${firstPolicy.filename}` : '');
      if (what === 'preview') return;
      downloadKit(next, timersRef.current);
      pushToast({
        variant: 'success',
        title: `${name} ${includesAgent ? 'extension and background agent' : 'extension-only'} MDM kit downloaded`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: `Could not generate ${name} kit`,
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setBusy(null);
    }
  }

  const shown = SYSTEMS.find((s) => s.os === kit?.os);
  const userInstallScriptContent = kit?.userInstallScriptContent;
  const userInstallScriptFilename = kit?.userInstallScriptFilename || 'install-user-extension.ps1';
  const managedPolicies = kit?.managedToolPolicies ?? [];
  const activePolicy =
    managedPolicies.find((file) => `${file.tool}:${file.filename}` === activePolicyKey) ??
    managedPolicies[0] ??
    null;

  return (
    <div data-span="12" data-wide="" className="flex flex-col" data-testid="dist-card-mdm-kits">
      <Card
        span={12}
        wide
        className="flex-1"
        icon={LaptopMinimalCheck}
        tone={on ? 'blue' : 'plain'}
        testId="turnkey-mdm-kits-card"
        title="IT Fleet Rollout (MDM)"
        finding={
          includesAgent
            ? `Silently push the pre-configured ${EXTENSION_DISPLAY_NAME} extension, the verified agy-connect binary, and pinned-host policy across managed laptops.`
            : `Silently push the pre-configured ${EXTENSION_DISPLAY_NAME} extension and host-pinning policy across managed laptops, with no extra background agent required.`
        }
        info="Each kit downloads the verified .vsix package, checks its SHA-256 digest, installs it into Antigravity IDE or VS Code, and writes the locked pinned-host JSON policy. Choose Extension and background agent to also install and verify the agy-connect binary and run agy-connect service install in user context when a developer is signed in (best effort). For Windows Intune, deploy the user-context install script for each developer or let Active Setup run it at sign-in. Developers without an active session can run agy-connect service install or agy-connect login once after signing in."
        action={
          <div className="flex flex-wrap items-center gap-2">
            {card.dirty ? (
              <>
                <Chip tone="warn">Unsaved</Chip>
                <button
                  type="button"
                  data-testid="btn-save-mdm-kits"
                  disabled={card.saving}
                  aria-busy={card.saving || undefined}
                  onClick={() =>
                    void card.submit(() => ({ distMdmKitsEnabled: on }), 'IT fleet rollout settings saved')
                  }
                  className="ledger-btn-primary ledger-btn-sm"
                >
                  {card.saving ? 'Saving…' : 'Save'}
                </button>
                <button
                  type="button"
                  disabled={card.saving}
                  onClick={() => card.cancel()}
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  Cancel
                </button>
              </>
            ) : null}
            <div className="flex items-center gap-2 rounded-lg border border-line bg-paper px-2.5 py-1">
              <span className="text-caption font-medium text-ink">Enabled</span>
              {card.canEdit ? (
                <ToggleSwitch
                  id="toggle-dist-mdm-kits"
                  testId="toggle-dist-mdm-kits"
                  label="Enable extension-only MDM fleet kits"
                  checked={on}
                  onChange={(next) => card.set({ on: next })}
                />
              ) : (
                <OnOff on={on} />
              )}
            </div>
          </div>
        }
      >
        <div className="space-y-4">
          {card.error ? (
            <p role="alert" className="rounded-lg bg-bad-soft px-3 py-2 text-small text-bad">
              {card.error}
            </p>
          ) : null}

          <div
            role="note"
            data-testid="mdm-kit-settings-remark"
            className="flex items-start gap-2.5 rounded-xl border border-status-alert-border bg-warn-soft/45 px-3.5 py-2.5 text-small text-ink"
          >
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" strokeWidth={1.75} aria-hidden="true" />
            <div className="space-y-0.5">
              <p className="font-semibold text-ink">Replace older Mac and Windows rollout kits</p>
              <p className="text-caption text-mid">
                Do not hand out any Mac or Windows rollout kit downloaded before 1 January 2027. Older copies can clear a developer's Antigravity or VS Code settings. Fresh kits downloaded here leave that file alone. Client 2.0.0 includes per-user Windows Intune extension installation and enforced managed host pinning. Run the bundled Windows user script in user context, or let Active Setup run it when each developer signs in.
              </p>
            </div>
          </div>

          {on ? (
            <div className="space-y-4" data-testid="mdm-kit-downloads">
              <div className="flex flex-wrap items-end justify-between gap-4">
                <div className="flex flex-wrap items-end gap-4">
                  <div className="space-y-1.5">
                    <span className="ledger-label block whitespace-normal">Kit contents</span>
                    <Segmented
                      label="Rollout kit mode"
                      testId="mdm-bundle-mode"
                      value={mode}
                      onChange={(next) => {
                        setMode(next);
                        setKit(null);
                      }}
                      options={[
                        {
                          id: 'extension_only',
                          label: 'Extension only',
                          testId: 'mdm-bundle-mode-extension_only',
                        },
                        {
                          id: 'extension_and_agent',
                          label: 'Extension and background agent',
                          testId: 'mdm-bundle-mode-extension_and_agent',
                        },
                      ]}
                    />
                  </div>
                  <div className="w-full min-w-[240px] max-w-sm">
                    <Field label="Model access scope" htmlFor="mdm-kit-scope">
                      <SearchableSelect
                        id="mdm-kit-scope"
                        testId="mdm-kit-scope"
                        ariaLabel="Model access scope"
                        value={scope}
                        onChange={(next) => {
                          setScope(next);
                          setKit(null);
                        }}
                        options={[
                          { value: '', label: role === 'bu_admin' ? 'My business unit' : 'Entire organization' },
                          ...scopes.map((s) => ({ value: s.value, label: s.label })),
                        ]}
                        placeholder={role === 'bu_admin' ? 'My business unit' : 'Entire organization'}
                        searchPlaceholder="Search business units or teams…"
                      />
                    </Field>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 pb-1">
                  <Chip tone="good" icon={ShieldCheck}>
                    {includesAgent ? 'Extension and background agent' : 'Extension only'}
                  </Chip>
                  <Chip tone="plain">
                    {includesAgent
                      ? '.vsix + agy-connect + SHA-256 + policy'
                      : '.vsix + SHA-256 + pinned-host JSON'}
                  </Chip>
                </div>
              </div>

              <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-line bg-paper px-3.5 py-2.5 text-small text-ink">
                <input
                  id="mdm-include-tool-policies"
                  data-testid="mdm-include-tool-policies"
                  type="checkbox"
                  checked={includeToolPolicies}
                  onChange={(e) => {
                    setIncludeToolPolicies(e.target.checked);
                    setKit(null);
                    setActivePolicyKey('');
                  }}
                  className="mt-0.5 size-4 shrink-0 accent-plot"
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block font-medium text-ink">
                    Include Claude Code and Codex managed policy files
                  </span>
                  <span className="block text-caption text-muted">
                    Adds optional system-level policy templates that block reading secret and .env files and turn off non-essential Claude telemetry.
                  </span>
                </span>
              </label>

              <div className="grid gap-2.5 sm:grid-cols-3">
                {SYSTEMS.map(({ os, name, tool, icon: Icon }) => (
                  <button
                    key={os}
                    type="button"
                    id={`btn-download-mdm-kit-${os}`}
                    data-testid={`btn-download-mdm-kit-${os}`}
                    aria-label={`Download ${name} ${tool} ${includesAgent ? 'extension and background agent' : 'extension-only'} kit`}
                    aria-busy={busy === os || undefined}
                    disabled={busy !== null}
                    onClick={() => void build(os, os)}
                    className="group flex items-center gap-3 rounded-xl border border-line bg-card p-3.5 text-left transition-[background-color,border-color,box-shadow] enabled:hover:border-line-strong enabled:hover:bg-well disabled:opacity-60"
                  >
                    <Icon className="size-5 shrink-0 text-muted" strokeWidth={1.5} aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <b className="block text-small font-semibold text-ink">
                        {name} · {tool}
                      </b>
                      <span className="block text-caption text-muted">
                        {busy === os
                          ? 'Preparing kit…'
                          : includesAgent
                            ? 'Verified .vsix + agy-connect + policy'
                            : 'Verified .vsix + pinned-host JSON'}
                      </span>
                    </span>
                    <Download className="size-4 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <button
                  type="button"
                  id="btn-preview-mdm-json"
                  data-testid="btn-preview-mdm-json"
                  disabled={busy !== null}
                  aria-busy={busy === 'preview' || undefined}
                  onClick={() => void build(kit?.os ?? 'macos', 'preview')}
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  Preview managed policy JSON
                </button>
                <p className="text-caption text-muted">
                  Old kits stop working after an upgrade or a new organization name, so download them again.
                </p>
              </div>
              {includesAgent ? (
                <p data-testid="mdm-kit-agent-service-note" className="text-caption text-mid">
                  This kit installs the <code className="font-code">agy-connect</code> binary and runs <code className="font-code">agy-connect service install</code> in user context when a developer is signed in (best effort). For Windows Intune, run the user-context kit for each signed-in developer or have them run <code className="font-code">agy-connect login</code> once after sign-in.
                </p>
              ) : null}

              {kit && shown ? (
                <div data-testid="mdm-kit-preview" className="anim-fade space-y-3 rounded-xl bg-paper p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-small font-semibold text-ink">
                      Managed policy JSON for {shown.name} ({shown.tool})
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      {userInstallScriptContent ? (
                        <button
                          type="button"
                          data-testid="btn-download-mdm-user-script"
                          onClick={() =>
                            downloadTextFile(userInstallScriptFilename, userInstallScriptContent)
                          }
                          className="ledger-btn-secondary ledger-btn-sm inline-flex items-center gap-1.5"
                        >
                          <Download className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                          Download user install script
                        </button>
                      ) : null}
                      <CopyButton text={kit.adminSettingsJson} label="Copy policy JSON" />
                    </div>
                  </div>
                  <pre
                    data-testid="mdm-json-preview"
                    tabIndex={0}
                    className="max-h-64 overflow-auto rounded-lg border border-line bg-card p-3 font-code text-caption text-ink"
                  >
                    {kit.adminSettingsJson}
                  </pre>

                  {activePolicy ? (
                    <div
                      data-testid="mdm-tool-policies-preview"
                      className="space-y-2.5 border-t border-line pt-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="space-y-0.5">
                          <p className="text-small font-semibold text-ink">
                            Managed tool policy files ({shown.name})
                          </p>
                          <p className="text-caption text-muted">
                            {POLICY_TOOL_LABELS[activePolicy.tool]} ·{' '}
                            <span data-testid="mdm-tool-policy-filename" className="font-medium text-ink">
                              {activePolicy.filename}
                            </span>
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {managedPolicies.length > 1 ? (
                            <Segmented
                              label="Managed tool policy files"
                              testId="mdm-tool-policy-tabs"
                              value={`${activePolicy.tool}:${activePolicy.filename}`}
                              onChange={setActivePolicyKey}
                              options={managedPolicies.map((file) => ({
                                id: `${file.tool}:${file.filename}`,
                                label: file.filename,
                                testId: `mdm-tool-policy-tab-${file.tool}`,
                              }))}
                            />
                          ) : null}
                          <CopyButton
                            text={activePolicy.content}
                            label={`Copy ${activePolicy.filename}`}
                          />
                        </div>
                      </div>
                      <p className="text-caption text-muted">
                        Target path:{' '}
                        <code
                          data-testid="mdm-tool-policy-target-path"
                          className="font-code break-all text-ink"
                        >
                          {activePolicy.targetPath}
                        </code>
                      </p>
                      <pre
                        data-testid={`mdm-tool-policy-content-${activePolicy.tool}`}
                        tabIndex={0}
                        className="max-h-64 overflow-auto rounded-lg border border-line bg-card p-3 font-code text-caption text-ink"
                      >
                        {activePolicy.content}
                      </pre>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : (
            <p data-testid="mdm-kits-disabled-notice" className="text-small text-mid">
              {card.canEdit
                ? 'Enable this option in the card header to download MDM rollout kits.'
                : 'Disabled by an organization admin.'}
            </p>
          )}
        </div>
      </Card>
    </div>
  );
}
