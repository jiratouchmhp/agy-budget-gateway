import { useId, useMemo, useState } from 'react';
import {
  DEFAULT_LAPTOP_SAFETY_POLICY,
  MINIMUM_ANTIGRAVITY_CLI_VERSION_FOR_LAPTOP_SAFETY,
  buildAntigravityAdminSafetySettings,
  cloneLaptopSafetyPolicy,
  isValidActuationAllowedUrlPattern,
  type LaptopSafetyJsExecutionPolicy,
  type LaptopSafetyMcpAllowlist,
  type LaptopSafetyMcpLocalServer,
  type LaptopSafetyMcpRemoteServer,
  type LaptopSafetyPermissionPreset,
  type LaptopSafetyPolicy,
  type LaptopSafetyRemotePermissionPreset,
} from '@agy/shared';
import {
  ChevronDown,
  ChevronUp,
  Download,
  Globe,
  Laptop,
  Plug,
  Puzzle,
  RotateCcw,
  Save,
  Server,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Zap,
} from 'lucide-react';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { useToast } from '../ToastProvider';
import { ChoiceTiles, CopyButton, OnOff, type Choice } from '../settings/SettingsCard';
import { ToggleSwitch, downloadTextFile } from '../settings/SettingsShared';
import { Callout } from '../ui/Callout';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { SettingRow } from './SettingRow';
import { saveSettings, useDraft, useSave, type GuardrailCardProps } from './useGuardrailSettings';

/** Endpoint serving the saved safety-only Antigravity `admin_settings.json` file. */
export const ADMIN_SETTINGS_DOWNLOAD_URL = '/api/v1/setup/admin-settings.json';

const MAX_LIST_ITEMS = 200;
const MAX_SERVER_ID_LENGTH = 128;

const PERMISSION_PRESET_OPTIONS: ReadonlyArray<Choice<LaptopSafetyPermissionPreset>> = [
  {
    id: 'default',
    label: 'Default (recommended)',
    hint: 'Runs commands in the sandbox and blocks Turbo.',
    icon: ShieldCheck,
    testId: 'laptop-safety-preset-default',
  },
  {
    id: 'request_review',
    label: 'Ask before running',
    hint: 'Asks the developer to approve each command first.',
    icon: Terminal,
    testId: 'laptop-safety-preset-request_review',
  },
  {
    id: 'turbo',
    label: 'Turbo',
    hint: 'Allows commands without asking, outside the sandbox.',
    icon: Zap,
    testId: 'laptop-safety-preset-turbo',
  },
];

const REMOTE_PRESET_OPTIONS: ReadonlyArray<{
  value: '' | LaptopSafetyRemotePermissionPreset;
  label: string;
}> = [
  { value: '', label: 'Not set' },
  { value: 'request_review', label: 'Ask before running' },
  { value: 'default', label: 'Default' },
  { value: 'auto', label: 'Auto' },
  { value: 'turbo', label: 'Turbo' },
];

const JS_POLICY_OPTIONS: ReadonlyArray<{
  id: LaptopSafetyJsExecutionPolicy;
  label: string;
}> = [
  { id: 'not_enforced', label: 'Not enforced' },
  { id: 'request_review', label: 'Ask first' },
  { id: 'disabled', label: 'Disabled' },
];

export interface LaptopSafetyDraft {
  permissionPreset: LaptopSafetyPermissionPreset;
  remotePermissionPreset: '' | LaptopSafetyRemotePermissionPreset;
  browserEnabled: boolean;
  javascriptExecutionPolicy: LaptopSafetyJsExecutionPolicy;
  actuationAllowedUrlsText: string;
  mcpEnabled: boolean;
  localMcpIdsText: string;
  remoteMcpIdsText: string;
  pluginsDisabled: boolean;
  marketplaceDisabled: boolean;
}

export interface LaptopSafetyValidation {
  valid: boolean;
  invalidUrls: string[];
  tooManyUrls: boolean;
  invalidLocalMcpIds: string[];
  invalidRemoteMcpIds: string[];
  tooManyLocalMcpIds: boolean;
  tooManyRemoteMcpIds: boolean;
}

export interface LaptopSafetyCardProps extends GuardrailCardProps {
  /** Optional org-level gateway MCP allowlist for one-click import into the laptop allowlist. */
  orgAllowedMcpServers?: readonly string[];
}

function splitListTokens(raw: string, separator: RegExp = /[\r\n,]+/): string[] {
  return Array.from(
    new Set(
      raw
        .split(separator)
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  );
}

/** Splits newline- or whitespace-separated browser URL patterns and removes duplicates. */
export function parseActuationAllowedUrls(raw: string): string[] {
  return splitListTokens(raw, /\s+/);
}

/** Returns URL patterns that do not satisfy the shared Antigravity allowlist rule. */
export function findInvalidActuationAllowedUrls(urls: readonly string[]): string[] {
  return urls.filter((url) => !isValidActuationAllowedUrlPattern(url));
}

/** Splits newline- or comma-separated MCP server IDs and removes duplicates. */
export function parseMcpServerIdList(raw: string): string[] {
  return splitListTokens(raw);
}

/** Returns MCP server IDs that contain control characters or exceed the 128-character limit. */
export function findInvalidMcpServerIds(ids: readonly string[]): string[] {
  return ids.filter((id) => id.length > MAX_SERVER_ID_LENGTH || /[\x00-\x1f\x7f]/.test(id));
}

/** Builds a normalized MCP allowlist while keeping stored command, args, and URL fields for matching IDs. */
export function buildMcpAllowlistFromIds(
  localIds: readonly string[],
  remoteIds: readonly string[],
  existing?: LaptopSafetyMcpAllowlist | null,
): LaptopSafetyMcpAllowlist | null {
  const existingLocal = new Map<string, LaptopSafetyMcpLocalServer>();
  for (const entry of existing?.mcpServers?.local_servers ?? []) {
    existingLocal.set(entry.id, entry);
  }
  const existingRemote = new Map<string, LaptopSafetyMcpRemoteServer>();
  for (const entry of existing?.mcpServers?.remote_servers ?? []) {
    existingRemote.set(entry.id, entry);
  }

  const local_servers = localIds.map((id): LaptopSafetyMcpLocalServer => {
    const prev = existingLocal.get(id);
    if (!prev) return { id };
    return {
      id,
      ...(prev.command !== undefined ? { command: prev.command } : {}),
      ...(prev.args !== undefined ? { args: [...prev.args] } : {}),
    };
  });

  const remote_servers = remoteIds.map((id): LaptopSafetyMcpRemoteServer => {
    const prev = existingRemote.get(id);
    if (!prev) return { id };
    return {
      id,
      ...(prev.url !== undefined ? { url: prev.url } : {}),
    };
  });

  if (local_servers.length === 0 && remote_servers.length === 0) {
    return null;
  }

  return {
    mcpServers: {
      ...(local_servers.length > 0 ? { local_servers } : {}),
      ...(remote_servers.length > 0 ? { remote_servers } : {}),
    },
  };
}

/** Converts a stored policy into editable form state. */
export function laptopSafetyDraftFromPolicy(
  policy?: LaptopSafetyPolicy | null,
): LaptopSafetyDraft {
  const cloned = cloneLaptopSafetyPolicy(policy);
  const localIds = (cloned.mcpControls.mcpAllowlist?.mcpServers?.local_servers ?? []).map(
    (entry) => entry.id,
  );
  const remoteIds = (cloned.mcpControls.mcpAllowlist?.mcpServers?.remote_servers ?? []).map(
    (entry) => entry.id,
  );
  const pluginsDisabled = cloned.pluginControls.pluginsDisabled;
  return {
    permissionPreset: cloned.agentControls.permissionPreset,
    remotePermissionPreset: cloned.agentControls.remotePermissionPreset ?? '',
    browserEnabled: cloned.browserControls.browserEnabled,
    javascriptExecutionPolicy: cloned.browserControls.javascriptExecutionPolicy,
    actuationAllowedUrlsText: cloned.browserControls.actuationAllowedUrls.join('\n'),
    mcpEnabled: cloned.mcpControls.mcpEnabled,
    localMcpIdsText: localIds.join('\n'),
    remoteMcpIdsText: remoteIds.join('\n'),
    pluginsDisabled,
    marketplaceDisabled: pluginsDisabled ? true : cloned.pluginControls.marketplaceDisabled,
  };
}

/** Converts editable form state back into a normalized `LaptopSafetyPolicy`. */
export function buildLaptopSafetyPolicyFromDraft(
  draft: LaptopSafetyDraft,
  existingMcpAllowlist?: LaptopSafetyMcpAllowlist | null,
): LaptopSafetyPolicy {
  const urls = parseActuationAllowedUrls(draft.actuationAllowedUrlsText);
  const localIds = parseMcpServerIdList(draft.localMcpIdsText);
  const remoteIds = parseMcpServerIdList(draft.remoteMcpIdsText);
  const pluginsDisabled = draft.pluginsDisabled;
  return {
    agentControls: {
      permissionPreset: draft.permissionPreset,
      ...(draft.remotePermissionPreset !== ''
        ? { remotePermissionPreset: draft.remotePermissionPreset }
        : {}),
    },
    browserControls: {
      browserEnabled: draft.browserEnabled,
      javascriptExecutionPolicy: draft.javascriptExecutionPolicy,
      actuationAllowedUrls: urls,
    },
    mcpControls: {
      mcpEnabled: draft.mcpEnabled,
      mcpAllowlist: buildMcpAllowlistFromIds(localIds, remoteIds, existingMcpAllowlist),
    },
    pluginControls: {
      pluginsDisabled,
      marketplaceDisabled: pluginsDisabled ? true : draft.marketplaceDisabled,
    },
  };
}

/** Validates editable draft fields before saving so Antigravity never receives an invalid policy. */
export function validateLaptopSafetyDraft(draft: LaptopSafetyDraft): LaptopSafetyValidation {
  const urls = parseActuationAllowedUrls(draft.actuationAllowedUrlsText);
  const localIds = parseMcpServerIdList(draft.localMcpIdsText);
  const remoteIds = parseMcpServerIdList(draft.remoteMcpIdsText);
  const invalidUrls = findInvalidActuationAllowedUrls(urls);
  const invalidLocalMcpIds = findInvalidMcpServerIds(localIds);
  const invalidRemoteMcpIds = findInvalidMcpServerIds(remoteIds);
  const tooManyUrls = urls.length > MAX_LIST_ITEMS;
  const tooManyLocalMcpIds = localIds.length > MAX_LIST_ITEMS;
  const tooManyRemoteMcpIds = remoteIds.length > MAX_LIST_ITEMS;
  return {
    valid:
      invalidUrls.length === 0 &&
      !tooManyUrls &&
      invalidLocalMcpIds.length === 0 &&
      invalidRemoteMcpIds.length === 0 &&
      !tooManyLocalMcpIds &&
      !tooManyRemoteMcpIds,
    invalidUrls,
    tooManyUrls,
    invalidLocalMcpIds,
    invalidRemoteMcpIds,
    tooManyLocalMcpIds,
    tooManyRemoteMcpIds,
  };
}

function hasExtraMcpMetadata(allowlist?: LaptopSafetyMcpAllowlist | null): boolean {
  const local = allowlist?.mcpServers?.local_servers ?? [];
  const remote = allowlist?.mcpServers?.remote_servers ?? [];
  return (
    local.some((entry) => entry.command !== undefined || (entry.args && entry.args.length > 0)) ||
    remote.some((entry) => entry.url !== undefined)
  );
}

function extractResponseError(text: string, status: number): string {
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        const record = parsed as Record<string, unknown>;
        if (typeof record.error === 'string' && record.error.trim()) return record.error.trim();
        if (typeof record.message === 'string' && record.message.trim()) {
          return record.message.trim();
        }
      }
    } catch {
      // Ignore non-JSON error bodies and return a clean status message below.
    }
  }
  return `Request failed (${status}).`;
}

/** Downloads the saved safety-only `admin_settings.json` file from the server after verifying it is valid JSON. */
export async function downloadAdminSettingsJson(opts?: {
  fetchImpl?: typeof fetch;
  downloadImpl?: typeof downloadTextFile;
}): Promise<string> {
  const fetchFn = opts?.fetchImpl ?? fetch;
  const downloadFn = opts?.downloadImpl ?? downloadTextFile;
  const res = await fetchFn(ADMIN_SETTINGS_DOWNLOAD_URL, {
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(extractResponseError(text, res.status));
  }
  const contentType = res.headers?.get('content-type')?.trim() ?? '';
  if (contentType && !contentType.toLowerCase().includes('json')) {
    throw new Error('The server did not return a valid admin_settings.json file.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('The server did not return a valid admin_settings.json file.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('agentControls' in parsed)) {
    throw new Error('The server did not return a valid admin_settings.json file.');
  }
  const output = text.endsWith('\n') ? text : `${text}\n`;
  downloadFn('admin_settings.json', output, 'application/json;charset=utf-8');
  return output;
}

const DEFAULT_RENDERED_JSON = JSON.stringify(
  buildAntigravityAdminSafetySettings(DEFAULT_LAPTOP_SAFETY_POLICY),
);

function presetLabel(preset: LaptopSafetyPermissionPreset): string {
  return PERMISSION_PRESET_OPTIONS.find((opt) => opt.id === preset)?.label ?? 'Default (recommended)';
}

function remotePresetLabel(value: '' | LaptopSafetyRemotePermissionPreset): string {
  return REMOTE_PRESET_OPTIONS.find((opt) => opt.value === value)?.label ?? 'Not set';
}

function jsPolicyLabel(value: LaptopSafetyJsExecutionPolicy): string {
  return JS_POLICY_OPTIONS.find((opt) => opt.id === value)?.label ?? 'Not enforced';
}

/** Workstation runtime governance card rendered into safety-only Antigravity `admin_settings.json`. */
export function LaptopSafetyCard({
  settings,
  canEdit,
  onSaved,
  onStale,
  orgAllowedMcpServers = [],
}: LaptopSafetyCardProps) {
  const { refresh } = useSession();
  const { pushToast } = useToast();
  const { saving, run } = useSave(onStale);
  const previewId = useId();
  const [previewOpen, setPreviewOpen] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const savedPolicy = useMemo(
    () => cloneLaptopSafetyPolicy(settings.laptopSafetyPolicy),
    [settings.laptopSafetyPolicy],
  );
  const savedDraft = useMemo(() => laptopSafetyDraftFromPolicy(savedPolicy), [savedPolicy]);
  const { draft, dirty, set, discard } = useDraft(savedDraft, canEdit);

  const validation = useMemo(() => validateLaptopSafetyDraft(draft), [draft]);
  const draftPolicy = useMemo(
    () => buildLaptopSafetyPolicyFromDraft(draft, savedPolicy.mcpControls.mcpAllowlist),
    [draft, savedPolicy.mcpControls.mcpAllowlist],
  );
  const previewSettings = useMemo(
    () => buildAntigravityAdminSafetySettings(draftPolicy),
    [draftPolicy],
  );
  const previewJson = useMemo(() => JSON.stringify(previewSettings, null, 2), [previewSettings]);
  const isDefault = JSON.stringify(previewSettings) === DEFAULT_RENDERED_JSON;
  const keepsExtraMetadata = hasExtraMcpMetadata(savedPolicy.mcpControls.mcpAllowlist);

  const cleanGatewayMcp = useMemo(
    () => Array.from(new Set(orgAllowedMcpServers.map((s) => s.trim()).filter(Boolean))),
    [orgAllowedMcpServers],
  );
  const parsedUrls = useMemo(
    () => parseActuationAllowedUrls(draft.actuationAllowedUrlsText),
    [draft.actuationAllowedUrlsText],
  );
  const parsedLocalMcp = useMemo(
    () => parseMcpServerIdList(draft.localMcpIdsText),
    [draft.localMcpIdsText],
  );
  const parsedRemoteMcp = useMemo(
    () => parseMcpServerIdList(draft.remoteMcpIdsText),
    [draft.remoteMcpIdsText],
  );

  function handleSave() {
    if (!validation.valid) {
      pushToast({
        variant: 'error',
        title: 'Check highlighted laptop safety fields',
        description: 'Fix invalid website patterns or MCP server IDs before saving.',
      });
      return;
    }
    void run(async () => {
      const next = await saveSettings(settings, {
        laptopSafetyPolicy: draftPolicy,
      });
      onSaved(next);
      await refresh();
      return {
        title: 'Laptop safety saved',
        description: 'Download admin_settings.json to roll out the updated rules.',
      };
    }, 'Could not save laptop safety');
  }

  function handleResetDefaults() {
    set(laptopSafetyDraftFromPolicy(DEFAULT_LAPTOP_SAFETY_POLICY));
  }

  function handleImportGatewayMcp() {
    const existing = new Set([...parsedLocalMcp, ...parsedRemoteMcp]);
    const added = cleanGatewayMcp.filter((id) => !existing.has(id));
    if (added.length === 0) {
      pushToast({
        variant: 'info',
        title: 'No new MCP servers to add',
        description: 'Every server from the gateway allowlist is already listed here.',
      });
      return;
    }
    set({ localMcpIdsText: [...parsedLocalMcp, ...added].join('\n') });
    pushToast({
      variant: 'success',
      title: `Added ${added.length} MCP ${added.length === 1 ? 'server' : 'servers'}`,
      description: 'Move any remote servers into the remote box if needed.',
    });
  }

  async function handleDownload() {
    setDownloading(true);
    try {
      await downloadAdminSettingsJson();
      pushToast({
        variant: 'success',
        title: 'Downloaded admin_settings.json',
        description: 'Push this file with your device management tool.',
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not download admin_settings.json',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setDownloading(false);
    }
  }

  const savedPreset = savedPolicy.agentControls.permissionPreset;
  const statusChip =
    savedPreset === 'turbo' ? (
      <Chip tone="warn" icon={ShieldAlert}>
        Turbo allowed
      </Chip>
    ) : savedPreset === 'request_review' ? (
      <Chip tone="good" icon={ShieldCheck}>
        Ask first
      </Chip>
    ) : (
      <Chip tone="blue" icon={ShieldCheck}>
        Default ceiling
      </Chip>
    );

  return (
    <Card
      span={12}
      wide
      icon={Laptop}
      tone={savedPreset === 'turbo' ? 'warn' : 'blue'}
      title="Laptop safety"
      finding={`Set rules for commands, browser, MCP servers, and plugins on developer laptops. Needs Antigravity CLI ${MINIMUM_ANTIGRAVITY_CLI_VERSION_FOR_LAPTOP_SAFETY} or later.`}
      info="Cloud policy does not apply when Antigravity runs through a company gateway. Push this safety-only admin_settings.json file with your device management tool beside the extension kit. Antigravity blocks sign-in if the file is invalid, so rules are checked before saving."
      testId="laptop-safety-card"
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          {dirty ? <Chip tone="warn">Unsaved</Chip> : null}
          <span data-testid="laptop-safety-status-chip">{statusChip}</span>
        </div>
      }
    >
      <div className="flex flex-col">
        <SettingRow
          icon={Terminal}
          title="Highest permission level"
          detail="Sets the highest mode a developer can choose in Antigravity on their laptop."
          info="Matches agentControls.permissionPreset in admin_settings.json. Antigravity starts in Ask before running, and leaving this unset allows Turbo."
        >
          {canEdit ? (
            <ChoiceTiles
              label="Highest permission level"
              testId="laptop-safety-preset-group"
              options={PERMISSION_PRESET_OPTIONS}
              value={draft.permissionPreset}
              onChange={(permissionPreset) => set({ permissionPreset })}
              className="grid-cols-1 md:grid-cols-3"
            />
          ) : (
            <div
              data-testid="laptop-safety-preset-readonly"
              className="inline-flex rounded-lg border border-line bg-paper px-3 py-1.5 text-small font-medium text-ink"
            >
              {presetLabel(savedDraft.permissionPreset)}
            </div>
          )}

          <p className="mt-2 text-caption text-muted">
            Any choice below Turbo turns off Auto mode in company gateway sessions. Default keeps
            sandboxed commands working while blocking Turbo.
          </p>

          {draft.permissionPreset === 'turbo' ? (
            <Callout tone="warn" testId="laptop-safety-turbo-warning" className="mt-2.5">
              Turbo lets the agent run commands without asking and outside the sandbox. Most teams
              keep Default or Ask before running.
            </Callout>
          ) : null}

          <div className="mt-3 max-w-xs">
            <label htmlFor="laptop-safety-remote-preset" className="ledger-label">
              Remote permission ceiling (optional)
            </label>
            {canEdit ? (
              <select
                id="laptop-safety-remote-preset"
                data-testid="laptop-safety-remote-preset"
                value={draft.remotePermissionPreset}
                onChange={(e) =>
                  set({
                    remotePermissionPreset: e.target
                      .value as '' | LaptopSafetyRemotePermissionPreset,
                  })
                }
                className="ledger-input"
              >
                {REMOTE_PRESET_OPTIONS.map((opt) => (
                  <option key={opt.value || 'unset'} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            ) : (
              <p className="text-small text-ink">
                {remotePresetLabel(savedDraft.remotePermissionPreset)}
              </p>
            )}
          </div>
        </SettingRow>

        <SettingRow
          icon={Globe}
          title="Browser and allowed websites"
          detail="Choose whether the built-in browser is on and limit which website patterns it may open."
          info="Matches browserControls in admin_settings.json. Antigravity supports an allowlist of URL patterns only, not a blocklist."
          control={
            <div className="flex items-center gap-2">
              <span className="text-caption text-muted">Allow browser</span>
              {canEdit ? (
                <ToggleSwitch
                  id="toggle-laptop-safety-browser"
                  testId="toggle-laptop-safety-browser"
                  label="Allow built-in browser"
                  checked={draft.browserEnabled}
                  onChange={(browserEnabled) => set({ browserEnabled })}
                />
              ) : (
                <OnOff on={savedDraft.browserEnabled} off="Blocked" />
              )}
            </div>
          }
        >
          {draft.browserEnabled ? (
            <div className="space-y-3">
              <div>
                <p id="laptop-safety-js-label" className="ledger-label">
                  JavaScript in browser
                </p>
                {canEdit ? (
                  <div
                    role="radiogroup"
                    aria-labelledby="laptop-safety-js-label"
                    data-testid="laptop-safety-js-group"
                    className="inline-flex flex-wrap gap-1 rounded-xl border border-line bg-paper p-1"
                  >
                    {JS_POLICY_OPTIONS.map((opt) => {
                      const selected = draft.javascriptExecutionPolicy === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          data-testid={`laptop-safety-js-${opt.id}`}
                          aria-checked={selected}
                          onClick={() => set({ javascriptExecutionPolicy: opt.id })}
                          className={cn(
                            'min-h-8 rounded-lg border px-3 py-1 text-caption font-medium transition-colors',
                            selected
                              ? 'border-plot bg-plot-fill font-semibold text-white'
                              : 'border-transparent text-mid hover:bg-card hover:text-ink',
                          )}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-small text-ink">
                    {jsPolicyLabel(savedDraft.javascriptExecutionPolicy)}
                  </p>
                )}
              </div>

              <div>
                <label htmlFor="laptop-safety-allowed-urls" className="ledger-label">
                  Allowed websites (allowlist only)
                </label>
                {canEdit ? (
                  <textarea
                    id="laptop-safety-allowed-urls"
                    data-testid="laptop-safety-allowed-urls"
                    rows={3}
                    value={draft.actuationAllowedUrlsText}
                    onChange={(e) => set({ actuationAllowedUrlsText: e.target.value })}
                    placeholder={'https://*.example.com/*\nhttp://localhost:3000/*'}
                    aria-invalid={validation.invalidUrls.length > 0 || validation.tooManyUrls}
                    className="ledger-input font-code"
                  />
                ) : parsedUrls.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {parsedUrls.map((url) => (
                      <Chip key={url} tone="plain">
                        <span className="font-code">{url}</span>
                      </Chip>
                    ))}
                  </div>
                ) : (
                  <p className="text-small text-muted">All websites allowed.</p>
                )}
                <p className="ledger-hint">
                  Enter one URL pattern per line or separate with spaces. Leave empty to allow all
                  websites. Antigravity has no blocklist field for websites.
                </p>
              </div>
            </div>
          ) : (
            <p className="text-caption text-muted">
              Browser actions are blocked on the laptop.
              {parsedUrls.length > 0
                ? ' Saved website patterns are kept if you turn the browser back on.'
                : ''}
            </p>
          )}

          {validation.invalidUrls.length > 0 || validation.tooManyUrls ? (
            <Callout tone="bad" alert testId="laptop-safety-url-error" className="mt-2.5">
              {validation.invalidUrls.length > 0
                ? `Invalid website pattern: ${validation.invalidUrls.slice(0, 3).join(', ')}. Use http or https with no spaces, passwords, or # anchors.`
                : `Enter at most ${MAX_LIST_ITEMS} website patterns.`}
            </Callout>
          ) : null}
        </SettingRow>

        <SettingRow
          icon={Server}
          title="MCP servers"
          detail="Allow or block MCP servers on the laptop, or limit them to approved server IDs."
          info="Matches mcpControls in admin_settings.json. This also governs local MCP servers that do not pass through the company gateway."
          control={
            <div className="flex items-center gap-2">
              <span className="text-caption text-muted">Allow MCP</span>
              {canEdit ? (
                <ToggleSwitch
                  id="toggle-laptop-safety-mcp"
                  testId="toggle-laptop-safety-mcp"
                  label="Allow MCP servers"
                  checked={draft.mcpEnabled}
                  onChange={(mcpEnabled) => set({ mcpEnabled })}
                />
              ) : (
                <OnOff on={savedDraft.mcpEnabled} off="Blocked" />
              )}
            </div>
          }
        >
          {draft.mcpEnabled ? (
            <div className="space-y-2.5">
              {canEdit && cleanGatewayMcp.length > 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-caption text-muted">
                    Reuse servers already approved for this organization.
                  </span>
                  <button
                    type="button"
                    data-testid="btn-import-gateway-mcp"
                    onClick={handleImportGatewayMcp}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    <Plug className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                    Add from gateway list ({cleanGatewayMcp.length})
                  </button>
                </div>
              ) : null}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="laptop-safety-mcp-local" className="ledger-label">
                    Allowed local MCP server IDs
                  </label>
                  {canEdit ? (
                    <textarea
                      id="laptop-safety-mcp-local"
                      data-testid="laptop-safety-mcp-local"
                      rows={2}
                      value={draft.localMcpIdsText}
                      onChange={(e) => set({ localMcpIdsText: e.target.value })}
                      placeholder={'git\nfilesystem'}
                      aria-invalid={
                        validation.invalidLocalMcpIds.length > 0 || validation.tooManyLocalMcpIds
                      }
                      className="ledger-input font-code"
                    />
                  ) : parsedLocalMcp.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {parsedLocalMcp.map((id) => (
                        <Chip key={id} tone="plain">
                          <span className="font-code">{id}</span>
                        </Chip>
                      ))}
                    </div>
                  ) : (
                    <p className="text-small text-muted">No local restriction.</p>
                  )}
                </div>

                <div>
                  <label htmlFor="laptop-safety-mcp-remote" className="ledger-label">
                    Allowed remote MCP server IDs
                  </label>
                  {canEdit ? (
                    <textarea
                      id="laptop-safety-mcp-remote"
                      data-testid="laptop-safety-mcp-remote"
                      rows={2}
                      value={draft.remoteMcpIdsText}
                      onChange={(e) => set({ remoteMcpIdsText: e.target.value })}
                      placeholder={'docs\nissues'}
                      aria-invalid={
                        validation.invalidRemoteMcpIds.length > 0 || validation.tooManyRemoteMcpIds
                      }
                      className="ledger-input font-code"
                    />
                  ) : parsedRemoteMcp.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {parsedRemoteMcp.map((id) => (
                        <Chip key={id} tone="plain">
                          <span className="font-code">{id}</span>
                        </Chip>
                      ))}
                    </div>
                  ) : (
                    <p className="text-small text-muted">No remote restriction.</p>
                  )}
                </div>
              </div>

              <p className="ledger-hint">
                Leave both empty to allow all MCP servers. Enter one server ID per line or separate
                with commas.
                {keepsExtraMetadata
                  ? ' Existing command and URL settings for matching IDs are kept.'
                  : ''}
              </p>
            </div>
          ) : (
            <p className="text-caption text-muted">
              All local and remote MCP servers are blocked on the laptop.
            </p>
          )}

          {validation.invalidLocalMcpIds.length > 0 ||
          validation.invalidRemoteMcpIds.length > 0 ||
          validation.tooManyLocalMcpIds ||
          validation.tooManyRemoteMcpIds ? (
            <Callout tone="bad" alert testId="laptop-safety-mcp-error" className="mt-2.5">
              Each MCP server ID must be at most {MAX_SERVER_ID_LENGTH} characters with no control
              characters, and at most {MAX_LIST_ITEMS} entries per box.
            </Callout>
          ) : null}
        </SettingRow>

        <SettingRow
          icon={Puzzle}
          title="Plugins and marketplace"
          detail="Choose whether developers can use plugins or browse the plugin marketplace."
          info="Matches pluginControls in admin_settings.json. Blocking all plugins also blocks the marketplace."
        >
          <div className="space-y-2.5 rounded-xl border border-line bg-paper p-3">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-small font-medium text-ink">Allow plugins</p>
                <p className="text-caption text-muted">
                  Turn off to disable all Antigravity plugins on managed laptops.
                </p>
              </div>
              {canEdit ? (
                <ToggleSwitch
                  id="toggle-laptop-safety-plugins"
                  testId="toggle-laptop-safety-plugins"
                  label="Allow plugins"
                  checked={!draft.pluginsDisabled}
                  onChange={(allowed) =>
                    set({
                      pluginsDisabled: !allowed,
                      marketplaceDisabled: !allowed ? true : draft.marketplaceDisabled,
                    })
                  }
                />
              ) : (
                <OnOff on={!savedDraft.pluginsDisabled} off="Blocked" />
              )}
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-line pt-2.5">
              <div className="min-w-0">
                <p className="text-small font-medium text-ink">Allow plugin marketplace</p>
                <p className="text-caption text-muted">
                  {draft.pluginsDisabled
                    ? 'Blocked automatically while all plugins are turned off.'
                    : 'Turn off to stop new installs from the marketplace while keeping existing plugins.'}
                </p>
              </div>
              {canEdit ? (
                <ToggleSwitch
                  id="toggle-laptop-safety-marketplace"
                  testId="toggle-laptop-safety-marketplace"
                  label="Allow plugin marketplace"
                  checked={!draft.pluginsDisabled && !draft.marketplaceDisabled}
                  disabled={draft.pluginsDisabled}
                  onChange={(allowed) => set({ marketplaceDisabled: !allowed })}
                />
              ) : (
                <OnOff
                  on={!savedDraft.pluginsDisabled && !savedDraft.marketplaceDisabled}
                  off="Blocked"
                />
              )}
            </div>
          </div>
        </SettingRow>

        {canEdit && dirty ? (
          <Callout tone="warn" testId="laptop-safety-dirty-notice" className="mt-3">
            You have unsaved changes. Downloading exports the last saved file, so save first if you
            want your edits included.
          </Callout>
        ) : null}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2.5 border-t border-line pt-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              id="btn-download-admin-settings"
              data-testid="btn-download-admin-settings"
              disabled={downloading}
              aria-busy={downloading || undefined}
              onClick={() => void handleDownload()}
              className="ledger-btn-secondary"
            >
              <Download className="size-4" strokeWidth={1.75} aria-hidden="true" />
              {downloading ? 'Downloading…' : 'Download admin_settings.json'}
            </button>
            <button
              type="button"
              id="btn-preview-admin-settings"
              data-testid="btn-preview-admin-settings"
              aria-expanded={previewOpen}
              aria-controls={previewId}
              onClick={() => setPreviewOpen((open) => !open)}
              className="ledger-btn-secondary"
            >
              {previewOpen ? (
                <ChevronUp className="size-4" strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <ChevronDown className="size-4" strokeWidth={1.75} aria-hidden="true" />
              )}
              {previewOpen ? 'Hide JSON' : 'Preview JSON'}
            </button>
          </div>

          {canEdit ? (
            <div className="flex flex-wrap items-center gap-2">
              {!isDefault ? (
                <button
                  type="button"
                  data-testid="btn-reset-laptop-safety"
                  disabled={saving}
                  onClick={handleResetDefaults}
                  className="ledger-btn-secondary"
                >
                  <RotateCcw className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                  Reset to defaults
                </button>
              ) : null}
              {dirty ? (
                <button
                  type="button"
                  data-testid="btn-discard-laptop-safety"
                  disabled={saving}
                  onClick={discard}
                  className="ledger-btn-secondary"
                >
                  Discard
                </button>
              ) : null}
              <button
                type="button"
                id="btn-save-laptop-safety"
                data-testid="btn-save-laptop-safety"
                disabled={!dirty || saving || !validation.valid}
                aria-busy={saving || undefined}
                onClick={handleSave}
                className={dirty ? 'ledger-btn-primary' : 'ledger-btn-secondary'}
              >
                <Save className="size-4" strokeWidth={1.75} aria-hidden="true" />
                {saving ? 'Saving…' : 'Save'}
              </button>
            </div>
          ) : null}
        </div>

        {previewOpen ? (
          <div
            id={previewId}
            data-testid="laptop-safety-json-preview"
            className="anim-fade mt-3 space-y-2 rounded-xl border border-line bg-paper p-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-small font-semibold text-ink">
                {dirty
                  ? 'Safety-only admin_settings.json (unsaved draft)'
                  : 'Safety-only admin_settings.json'}
              </p>
              <CopyButton text={previewJson} label="Copy JSON" />
            </div>
            <pre
              tabIndex={0}
              className="max-h-64 overflow-auto rounded-lg border border-line bg-card p-3 font-code text-caption text-ink"
            >
              {previewJson}
            </pre>
            <p className="text-caption text-muted">
              Only the four safety sections are included. Other keys such as gateway, models, and
              sign-in settings stay untouched when merged.
            </p>
          </div>
        ) : null}
      </div>
    </Card>
  );
}
