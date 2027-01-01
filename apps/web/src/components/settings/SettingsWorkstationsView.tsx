import { useEffect, useMemo, useState } from 'react';
import {
  EXTENSION_DISPLAY_NAME,
  EXTENSION_PUBLISHER_ID_REGEX,
  describeConnections,
  describeDuration,
  isModelSelectableForRouting,
  type ModelCatalogEntry,
  type OpsSettings,
  type SetupManifestArtifact,
  type SetupManifestResponse,
} from '@agy/shared';
import {
  AlertTriangle,
  ArrowUpRight,
  Blocks,
  CheckCircle2,
  Download,
  KeyRound,
  Laptop,
  Minus,
  Network,
  PlugZap,
  Plus,
  Puzzle,
  RefreshCw,
  ShieldCheck,
  Timer,
  UserCheck,
} from 'lucide-react';
import { getModels, getSetupManifest, revokePhase1Keys } from '../../api/client';
import { Link } from '../../router';
import { type RouteInput } from '../../routes';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { pluralize } from '../../utils/format';
import { AntigravityLogo, GitHubCopilotLogo } from '../icons/BrandIcons';
import { useToast } from '../ToastProvider';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { ConnectionPicture } from './ConnectionPicture';
import { ManagedKitsCard } from './ManagedKitsCard';
import { Code, ConfirmDialog, CopyButton, Field, SettingsCard, SwitchRow } from './SettingsCard';
import { DEFAULT_PUBLISHER } from './installChannels';
import { Invalid, httpsAddress, useSettings, useSettingsCard, type SettingsPatch } from './settingsStore';

const TTL = { min: 300, max: 3600, usual: 900 };
const REFRESH_TTL_DAYS = { min: 1, max: 90, usual: 14 };
const MAX_LAPTOPS = 10;

const CONNECT_IDE_ROUTE: RouteInput = {
  page: 'connect',
  params: { connect: 'ide' },
};

const PLACEHOLDER_HOST_RE =
  /(?:^|\.)example\.(?:com|org|net)$|\.invalid$|^your[-_.]|placeholder|change[-_]?me/i;

/** Extracts a non-placeholder host from `controlPlaneUrl` for pre-configured extension notices. */
export function resolvePreconfiguredHost(controlPlaneUrl: string | null | undefined): string | null {
  if (!controlPlaneUrl) return null;
  const trimmed = controlPlaneUrl.trim();
  if (!trimmed || trimmed.includes('<') || trimmed.includes('>')) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const host = parsed.host.trim();
    if (!host || PLACEHOLDER_HOST_RE.test(parsed.hostname)) return null;
    return host;
  } catch {
    return null;
  }
}

function formatSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return bytes >= 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${bytes} B`;
}

function isExternalDownloadUrl(url: string): boolean {
  if (!url.startsWith('https://')) return false;
  try {
    return typeof window !== 'undefined' && new URL(url).origin !== window.location.origin;
  } catch {
    return false;
  }
}

const SEMVER_RE = /^\d+\.\d+\.\d+$/;

function isNewerSemver(candidate: string, baseline: string): boolean {
  const a = candidate.split('.').map(Number);
  const b = baseline.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

function formatVersionTag(version: string | null | undefined): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
}

export interface SecurityPostureCheck {
  id: string;
  label: string;
  detail: string;
  ok: boolean;
  statusLabel: string;
}

/** Evaluates the 6 extension-only workstation security posture controls. */
export function evaluateWorkstationPosture(
  settings: OpsSettings,
  manifest: SetupManifestResponse | null,
  activePhase1KeyCount = 0,
): {
  checks: SecurityPostureCheck[];
  passedCount: number;
  needsHardening: boolean;
} {
  const readyVsix = (manifest?.artifacts ?? []).find((a) => a.available && a.kind === 'vsix');
  const preconfiguredHost = resolvePreconfiguredHost(manifest?.controlPlaneUrl);
  const extensionOnly =
    settings.distIdeExtensionEnabled !== false &&
    settings.distDesktopInstallerEnabled !== true &&
    settings.distBrowserWorkspaceEnabled !== true;
  const zeroStaticKeys = settings.allowPhase1StaticKeys !== true && activePhase1KeyCount === 0;
  const hostPinningLocked = Boolean(preconfiguredHost || readyVsix?.available);
  const autoUpdatesOn = manifest?.autoUpdateSupported ?? Boolean(readyVsix?.available);
  const pipeToShellBlocked = settings.allowPipeToShellInstallers !== true;
  const accessMins = Math.max(1, Math.round((settings.brokerAccessTokenTtlSeconds ?? 900) / 60));
  const refreshDays = settings.brokerRefreshTokenTtlDays ?? 14;
  const shortLivedTokens = settings.zeroExposureBrokerEnabled !== false && refreshDays <= 14;

  const checks: SecurityPostureCheck[] = [
    {
      id: 'extension-only',
      label: 'Extension-only onboarding',
      detail: extensionOnly
        ? 'Single IDE extension path active'
        : 'Legacy desktop or browser channels still enabled',
      ok: extensionOnly,
      statusLabel: extensionOnly ? 'Active' : 'Action needed',
    },
    {
      id: 'zero-static-keys',
      label: 'Zero static API keys',
      detail: zeroStaticKeys
        ? 'Disabled for all developer workstations'
        : settings.allowPhase1StaticKeys === true
          ? 'Legacy static API keys are still enabled'
          : `${pluralize(activePhase1KeyCount, 'legacy static key')} still active`,
      ok: zeroStaticKeys,
      statusLabel: zeroStaticKeys ? 'Locked' : 'Action needed',
    },
    {
      id: 'host-pinning',
      label: 'Host pinning locked',
      detail: preconfiguredHost
        ? `Pinned to ${preconfiguredHost} inside stamped .vsix`
        : readyVsix?.available
          ? 'Stamped .vsix enforces pinned trusted hosts'
          : 'Waiting for stamped .vsix package',
      ok: hostPinningLocked,
      statusLabel: hostPinningLocked ? 'Locked' : 'Pending',
    },
    {
      id: 'in-ide-auto-updates',
      label: 'In-IDE auto-updates',
      detail: autoUpdatesOn
        ? 'Verified via SHA-256 digest & publisher check'
        : 'Hosted .vsix manifest unavailable',
      ok: autoUpdatesOn,
      statusLabel: autoUpdatesOn ? 'Verified' : 'Unavailable',
    },
    {
      id: 'pipe-to-shell-blocked',
      label: 'Pipe-to-shell blocked',
      detail: pipeToShellBlocked
        ? 'Terminal script endpoints return HTTP 403'
        : 'Shell script installer channel is enabled',
      ok: pipeToShellBlocked,
      statusLabel: pipeToShellBlocked ? 'Blocked' : 'Action needed',
    },
    {
      id: 'short-lived-tokens',
      label: 'Short-lived device-bound tokens',
      detail: `${accessMins}m access · ${refreshDays}d rotating refresh`,
      ok: shortLivedTokens,
      statusLabel: shortLivedTokens ? 'Hardened' : 'Review',
    },
  ];

  const needsHardening =
    settings.allowPhase1StaticKeys === true ||
    settings.distDesktopInstallerEnabled === true ||
    settings.distBrowserWorkspaceEnabled === true ||
    settings.allowPipeToShellInstallers === true ||
    settings.distIdeExtensionEnabled === false ||
    (settings.primaryDistributionChannel ?? 'ide_extension') !== 'ide_extension' ||
    settings.zeroExposureBrokerEnabled === false ||
    refreshDays > 14;

  return {
    checks,
    passedCount: checks.filter((c) => c.ok).length,
    needsHardening,
  };
}

/**
 * Card 1 (`span=5`): 6-check Workstation Security Posture with 1-click hardening
 * and inline urgent legacy static-key remediation ONLY when active > 0 or still enabled.
 */
function SecurityPostureCard({ manifest }: { manifest: SetupManifestResponse | null }) {
  const { settings, canEdit, save, reload } = useSettings();
  const { capabilities, refresh } = useSession();
  const { pushToast } = useToast();
  const [enforcing, setEnforcing] = useState(false);
  const [askingRevoke, setAskingRevoke] = useState(false);
  const [revoking, setRevoking] = useState(false);

  const legacyAllowed = settings.allowPhase1StaticKeys === true;
  const activeLegacyKeys = capabilities.activePhase1KeyCount ?? 0;
  const { checks, passedCount, needsHardening } = evaluateWorkstationPosture(
    settings,
    manifest,
    activeLegacyKeys,
  );
  const pct = Math.round((100 * passedCount) / checks.length);
  const showLegacyRemediation = legacyAllowed || activeLegacyKeys > 0;

  async function enforceHardenedPosture() {
    if (!canEdit || enforcing) return;
    setEnforcing(true);
    try {
      await save({
        allowPhase1StaticKeys: false,
        distIdeExtensionEnabled: true,
        distDesktopInstallerEnabled: false,
        distBrowserWorkspaceEnabled: false,
        allowPipeToShellInstallers: false,
        primaryDistributionChannel: 'ide_extension',
        zeroExposureBrokerEnabled: true,
        brokerRefreshTokenTtlDays: 14,
      });
      pushToast({
        variant: 'success',
        title: 'Hardened posture enforced',
        description: 'Extension-only onboarding, zero static keys, and 14-day rotating refresh tokens are active.',
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not enforce hardened posture',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setEnforcing(false);
    }
  }

  async function revokeAllAndDisable() {
    setRevoking(true);
    try {
      const { revokedCount } = await revokePhase1Keys({ disablePhase1: true });
      setAskingRevoke(false);
      await Promise.all([reload(), refresh()]);
      pushToast({
        variant: 'success',
        title: 'Static keys permanently disabled',
        description:
          revokedCount > 0
            ? `Revoked ${pluralize(revokedCount, 'legacy key')} and locked static key issuance off.`
            : 'Static key issuance is now permanently disabled.',
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not revoke static keys',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setRevoking(false);
    }
  }

  return (
    <Card
      span={5}
      wide
      icon={ShieldCheck}
      tone={showLegacyRemediation ? 'bad' : needsHardening ? 'warn' : 'good'}
      testId="dist-card-security-posture"
      title="Workstation Security Posture"
      finding={`**${passedCount} of ${checks.length}** controls hardened`}
      info="Tracks extension-only onboarding, zero static keys, host pinning, verified auto-updates, blocked shell scripts, and short-lived device tokens."
      action={
        <Chip tone={showLegacyRemediation ? 'bad' : needsHardening ? 'warn' : 'good'}>
          {showLegacyRemediation ? 'Action needed' : needsHardening ? 'Review needed' : 'Hardened'}
        </Chip>
      }
    >
      <div className="flex flex-1 flex-col gap-3.5">
        <div aria-hidden="true" className="h-1.5 w-full overflow-hidden rounded-full bg-well">
          <div
            style={{ width: `${pct}%` }}
            className={cn(
              'h-full rounded-full transition-[width] duration-300',
              showLegacyRemediation
                ? 'bg-[var(--bad-fill)]'
                : needsHardening
                  ? 'bg-[var(--warn-fill)]'
                  : 'bg-[var(--good-fill)]',
            )}
          />
        </div>

        <ul className="divide-y divide-line" data-testid="security-posture-checks">
          {checks.map((item) => {
            const Icon = item.ok ? CheckCircle2 : AlertTriangle;
            return (
              <li
                key={item.id}
                data-testid={`posture-check-${item.id}`}
                className="flex items-start justify-between gap-2.5 py-2 first:pt-0 last:pb-0"
              >
                <div className="flex min-w-0 items-start gap-2">
                  <Icon
                    className={cn('mt-0.5 size-4 shrink-0', item.ok ? 'text-good' : 'text-warn')}
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <p className="text-small font-medium text-ink">{item.label}</p>
                    <p className="text-caption text-muted">{item.detail}</p>
                  </div>
                </div>
                <Chip tone={item.ok ? 'good' : 'warn'} className="shrink-0">
                  {item.statusLabel}
                </Chip>
              </li>
            );
          })}
        </ul>

        {showLegacyRemediation ? (
          <div
            role="alert"
            data-testid="ops-phase1-danger-zone"
            className="space-y-2.5 rounded-xl border border-status-blocked-border bg-bad-soft px-3.5 py-3 text-small"
          >
            <div className="flex items-center justify-between gap-2">
              <p className="font-semibold text-bad">Legacy static keys active</p>
              <Chip tone="bad" className="shrink-0">
                {activeLegacyKeys.toLocaleString('en-US')} active
              </Chip>
            </div>
            <p className="text-caption text-ink">
              {activeLegacyKeys > 0
                ? `${pluralize(activeLegacyKeys, 'active static key')} found. Revoke all keys and permanently lock static key issuance off.`
                : 'Static key issuance is still enabled from a previous configuration. Lock it off permanently below.'}
            </p>
            {canEdit ? (
              <button
                type="button"
                id="btn-revoke-phase1-keys"
                data-testid="btn-revoke-phase1-keys"
                disabled={revoking}
                aria-busy={revoking || undefined}
                onClick={() => setAskingRevoke(true)}
                className="ledger-btn-danger ledger-btn-sm w-full justify-center"
              >
                <KeyRound className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                Revoke all &amp; disable permanently
              </button>
            ) : null}
          </div>
        ) : null}

        {needsHardening && canEdit ? (
          <div className="mt-auto border-t border-line pt-3">
            <button
              type="button"
              id="btn-enforce-hardened-posture"
              data-testid="btn-enforce-hardened-posture"
              disabled={enforcing}
              aria-busy={enforcing || undefined}
              onClick={() => void enforceHardenedPosture()}
              className="ledger-btn-primary w-full"
            >
              <ShieldCheck className="size-4" strokeWidth={1.75} aria-hidden="true" />
              {enforcing ? 'Applying hardened posture…' : 'Enforce hardened posture'}
            </button>
          </div>
        ) : null}
      </div>

      {askingRevoke ? (
        <ConfirmDialog
          title="Revoke all static keys and disable permanently?"
          icon={KeyRound}
          danger
          busy={revoking}
          confirmId="btn-confirm-revoke-phase1"
          confirm="Revoke all & disable"
          onConfirm={() => void revokeAllAndDisable()}
          onClose={() => setAskingRevoke(false)}
        >
          <p>
            {activeLegacyKeys > 0
              ? `${pluralize(activeLegacyKeys, 'active static key')} will stop working immediately, and static key issuance will be permanently disabled.`
              : 'Static key issuance will be permanently disabled.'}{' '}
            Short-lived extension tokens and device certificates continue working uninterrupted.
          </p>
        </ConfirmDialog>
      ) : null}
    </Card>
  );
}

/** Card 2 (`span=7`): AI Enterprise Gateway Extension (.vsix) distribution, stamping, and single minimum version policy. */
function ExtensionPackageCard({
  manifest,
  extension,
  preconfiguredHost,
}: {
  manifest: SetupManifestResponse | null;
  extension: SetupManifestArtifact | undefined;
  preconfiguredHost: string | null;
}) {
  const { settings } = useSettings();
  const { capabilities } = useSession();
  const publisher =
    settings.extensionPublisherId && settings.extensionPublisherId !== DEFAULT_PUBLISHER
      ? settings.extensionPublisherId
      : (capabilities.extensionPublisherId ?? settings.extensionPublisherId ?? DEFAULT_PUBLISHER);

  const card = useSettingsCard('ide_extension', {
    publisher,
    listing: settings.extensionMarketplaceUrl ?? '',
    minVersion: settings.minClientVersion ?? '',
  });

  const servedVersion = manifest?.extensionVersion?.trim().replace(/^v/i, '') || null;
  const versionTag = formatVersionTag(manifest?.extensionVersion);
  const buildHash = manifest?.extensionBuildHash?.trim() || null;
  const sha256 = manifest?.vsixSha256 ?? extension?.sha256 ?? null;
  const autoUpdatesOn = manifest?.autoUpdateSupported ?? Boolean(extension?.available);
  const externalDownload = extension ? isExternalDownloadUrl(extension.downloadUrl) : false;

  return (
    <SettingsCard
      state={card}
      span={7}
      wide
      icon={Puzzle}
      tone="blue"
      testId="dist-card-ide-extension"
      title={`${EXTENSION_DISPLAY_NAME} Extension (.vsix)`}
      finding={
        preconfiguredHost
          ? `Pre-configured for **${preconfiguredHost}** with automatic in-IDE updates.`
          : 'Single pre-configured IDE extension with built-in host pinning and automatic updates.'
      }
      info="Developers install this pre-configured extension once in Antigravity IDE or VS Code. Portal URLs, trusted host pinning, and SHA-256 verified auto-updates are built in."
      facts={[
        { label: 'Publisher ID', value: <Code>{publisher}</Code> },
        {
          label: 'Private Marketplace URL',
          value: settings.extensionMarketplaceUrl ? <Code>{settings.extensionMarketplaceUrl}</Code> : 'Not configured',
        },
        {
          label: 'Minimum extension version',
          value: settings.minClientVersion ? <Code>{settings.minClientVersion}</Code> : 'Any version',
        },
      ]}
      form={
        <>
          <Field label="Publisher ID" htmlFor="ops-ext-publisher-id">
            <input
              id="ops-ext-publisher-id"
              data-testid="ops-ext-publisher-id"
              type="text"
              value={card.value.publisher}
              onChange={(e) => card.set({ publisher: e.target.value })}
              className="ledger-input font-code"
            />
          </Field>
          <Field
            label="Private Marketplace URL (optional)"
            htmlFor="ops-ext-marketplace-url"
            hint="Optional internal Open VSX or private marketplace listing."
          >
            <input
              id="ops-ext-marketplace-url"
              data-testid="ops-ext-marketplace-url"
              type="url"
              placeholder="https://open-vsx.org/extension/…"
              value={card.value.listing}
              onChange={(e) => card.set({ listing: e.target.value })}
              className="ledger-input font-code"
            />
          </Field>
          <Field
            label="Minimum extension version (optional)"
            htmlFor="ops-ext-min-client-version"
            hint={
              servedVersion
                ? `Currently served: v${servedVersion}. Older versions prompt developers to update inside the IDE.`
                : 'Older versions prompt developers to update inside the IDE.'
            }
          >
            <input
              id="ops-ext-min-client-version"
              data-testid="ops-ext-min-client-version"
              type="text"
              maxLength={64}
              placeholder={manifest?.extensionVersion ? `e.g., ${manifest.extensionVersion}` : 'e.g., 1.2.0'}
              value={card.value.minVersion}
              onChange={(e) => card.set({ minVersion: e.target.value })}
              className="ledger-input font-code"
            />
          </Field>
        </>
      }
      onSave={() =>
        void card.submit(() => {
          const extensionPublisherId = card.value.publisher.trim() || DEFAULT_PUBLISHER;
          if (!EXTENSION_PUBLISHER_ID_REGEX.test(extensionPublisherId)) {
            throw new Invalid(`Enter the publisher ID as publisher.extension (e.g., ${DEFAULT_PUBLISHER}).`);
          }
          const minClientVersion = card.value.minVersion.trim() || null;
          if (minClientVersion) {
            if (!SEMVER_RE.test(minClientVersion)) {
              throw new Invalid('Enter a version as major.minor.patch, such as 1.5.1.');
            }
            if (servedVersion && SEMVER_RE.test(servedVersion) && isNewerSemver(minClientVersion, servedVersion)) {
              throw new Invalid(
                `Your server hands out version ${servedVersion}. A higher minimum would stop everyone.`,
              );
            }
          }
          return {
            distIdeExtensionEnabled: true,
            primaryDistributionChannel: 'ide_extension',
            extensionPublisherId,
            extensionMarketplaceUrl: httpsAddress(card.value.listing),
            minClientVersion,
          };
        }, 'Extension settings saved')
      }
    >
      <div className="space-y-2.5 rounded-xl border border-line bg-paper p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {versionTag ? (
              <Chip tone="blue" className="font-mono-tabular">
                <span data-testid="dist-extension-version">{versionTag}</span>
              </Chip>
            ) : null}
            {buildHash ? (
              <Chip tone="plain" title={`Build hash: ${buildHash}`} className="font-mono-tabular">
                <span data-testid="dist-extension-build-hash">Build {buildHash.slice(0, 10)}</span>
              </Chip>
            ) : null}
          </div>
          <p className="text-caption text-mid">
            <span data-testid="dist-extension-host-pinned-badge">Host-pinned &amp; verified</span>
            {' · '}
            <span data-testid="dist-extension-autoupdate-chip">
              In-IDE auto-updates: {autoUpdatesOn ? 'On' : 'Off'}
            </span>
          </p>
        </div>

        {preconfiguredHost ? (
          <p data-testid="ide-extension-preconfigured-chip" className="text-caption text-mid">
            Pre-configured for {preconfiguredHost} — downloads include portal URLs and locked trusted hosts.
          </p>
        ) : null}

        {extension ? (
          <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-line pt-2.5">
            <a
              href={extension.downloadUrl}
              {...(externalDownload ? { target: '_blank', rel: 'noopener noreferrer' } : { download: true })}
              data-testid="btn-settings-download-vsix"
              className="flex min-w-0 items-center gap-2 text-small font-semibold text-plot hover:underline"
            >
              <Download className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              <span className="break-all">{extension.filename}</span>
              {extension.sizeBytes ? (
                <span className="font-mono-tabular text-caption font-normal text-muted">
                  ({formatSize(extension.sizeBytes)})
                </span>
              ) : null}
            </a>
            {sha256 ? (
              <div className="flex flex-wrap items-center gap-2">
                <span title={sha256} className="font-mono-tabular text-caption text-muted">
                  SHA-256: {sha256.slice(0, 14)}…
                </span>
                <CopyButton text={sha256} label="Copy SHA-256" copied="Checksum copied" />
              </div>
            ) : null}
          </div>
        ) : (
          <p className="border-t border-line pt-2.5 text-caption text-warn">
            Stamped .vsix package is not ready on this server yet.
          </p>
        )}
      </div>

      <div className="order-1 mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
        <span className="min-w-0 flex-1 text-caption text-mid">
          Check what developers see on Connect tools.
        </span>
        <Link
          to={CONNECT_IDE_ROUTE}
          data-testid="btn-distribution-preview-user-setup"
          className="ledger-btn-secondary ledger-btn-sm shrink-0"
        >
          Preview user setup
          <ArrowUpRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
        </Link>
      </div>
    </SettingsCard>
  );
}

const shareAccess = (seconds: number) =>
  (100 * (Math.min(TTL.max, Math.max(TTL.min, seconds)) - TTL.min)) / (TTL.max - TTL.min);

const shareRefresh = (days: number) =>
  (100 * (Math.min(REFRESH_TTL_DAYS.max, Math.max(REFRESH_TTL_DAYS.min, days)) - REFRESH_TTL_DAYS.min)) /
  (REFRESH_TTL_DAYS.max - REFRESH_TTL_DAYS.min);

type CopilotModelSettings = OpsSettings & {
  copilotDefaultModelId?: string | null;
  copilotSmallTaskModelId?: string | null;
};

type CopilotModelSettingsPatch = SettingsPatch & {
  copilotDefaultModelId?: string | null;
  copilotSmallTaskModelId?: string | null;
};

/**
 * Card 3 (`span=12`): Merged inline Token Broker & Device Policy.
 * Replaces 4 separate cards (Connection, Access TTL, Refresh TTL, Device Limits) with
 * a live visual flow strip + 3-column always-interactive inline controls, the tools that
 * may use the gateway, and ONE Save bar.
 */
function TokenBrokerPolicyCard({ models }: { models: ModelCatalogEntry[] }) {
  const { settings, canEdit } = useSettings();
  const { capabilities } = useSession();

  const savedAccess = settings.brokerAccessTokenTtlSeconds ?? TTL.usual;
  const savedRefresh = settings.brokerRefreshTokenTtlDays ?? REFRESH_TTL_DAYS.usual;
  const savedMax = settings.maxDevicesPerUser ?? 2;
  const copilotSettings = settings as CopilotModelSettings;
  const savedCopilotDefaultModel = copilotSettings.copilotDefaultModelId?.trim() ?? '';
  const savedCopilotSmallTaskModel = copilotSettings.copilotSmallTaskModelId?.trim() ?? '';

  const card = useSettingsCard('broker-device-policy', {
    broker: settings.zeroExposureBrokerEnabled ?? true,
    accessSeconds: String(savedAccess),
    refreshDays: String(savedRefresh),
    maxDevices: String(savedMax),
    approvedToolsOnly: settings.enforceAntigravityClientOnly ?? false,
    copilot: settings.copilotEnabled ?? true,
    copilotDefaultModelId: savedCopilotDefaultModel,
    copilotSmallTaskModelId: savedCopilotSmallTaskModel,
  });

  const enabledModels = useMemo(
    () =>
      models
        .filter((model) => isModelSelectableForRouting(model))
        .sort((a, b) => (a.displayName || a.modelId).localeCompare(b.displayName || b.modelId)),
    [models],
  );
  const enabledModelIds = useMemo(() => new Set(enabledModels.map((model) => model.modelId)), [enabledModels]);
  const modelLabels = useMemo(
    () => new Map(models.map((model) => [model.modelId, model.displayName || model.modelId])),
    [models],
  );

  const [askingTurnOff, setAskingTurnOff] = useState(false);

  const certificate = capabilities.mtlsEnabled ?? false;
  const staticKey = settings.allowPhase1StaticKeys === true;

  const parsedAccess = Number(card.value.accessSeconds);
  const accessValid =
    card.value.accessSeconds.trim() !== '' &&
    parsedAccess >= TTL.min &&
    parsedAccess <= TTL.max;
  const shownAccess = accessValid ? Math.round(parsedAccess) : savedAccess;

  const parsedRefresh = Number(card.value.refreshDays);
  const refreshValid =
    card.value.refreshDays.trim() !== '' &&
    Number.isInteger(parsedRefresh) &&
    parsedRefresh >= REFRESH_TTL_DAYS.min &&
    parsedRefresh <= REFRESH_TTL_DAYS.max;
  const shownRefresh = refreshValid ? parsedRefresh : savedRefresh;

  const parsedDevices = Number(card.value.maxDevices);
  const devicesValid =
    Number.isInteger(parsedDevices) && parsedDevices >= 1 && parsedDevices <= MAX_LAPTOPS;
  const shownDevices = devicesValid ? parsedDevices : savedMax;

  const accessTicks = [TTL.min, 900, 1800, TTL.max];
  const refreshTicks = [1, 14, 30, 90];
  const refreshLabel = shownRefresh === 1 ? '1 day' : `${shownRefresh} days`;
  const tokenDetail = `${describeDuration(shownAccess)} access · ${shownRefresh}d rotating refresh`;

  function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!canEdit || !card.dirty || card.saving) return;
    void card.submit(() => {
      if (!accessValid) throw new Invalid('Enter an access token lifetime from 300 to 3,600 seconds.');
      if (!refreshValid) throw new Invalid('Enter a refresh token lifetime from 1 to 90 days.');
      if (!devicesValid) throw new Invalid('Enter between 1 and 10 devices per person.');
      const nextDefaultModel = card.value.copilotDefaultModelId.trim();
      const nextSmallTaskModel = card.value.copilotSmallTaskModelId.trim();
      const patch: CopilotModelSettingsPatch = {
        zeroExposureBrokerEnabled: card.value.broker,
        brokerAccessTokenTtlSeconds: Math.round(parsedAccess),
        brokerRefreshTokenTtlDays: parsedRefresh,
        maxDevicesPerUser: parsedDevices,
        enforceAntigravityClientOnly: card.value.approvedToolsOnly,
        copilotEnabled: card.value.copilot,
        ...(nextDefaultModel !== savedCopilotDefaultModel
          ? { copilotDefaultModelId: nextDefaultModel || null }
          : {}),
        ...(nextSmallTaskModel !== savedCopilotSmallTaskModel
          ? { copilotSmallTaskModelId: nextSmallTaskModel || null }
          : {}),
      };
      return patch;
    }, 'Token broker & device policy saved');
  }

  return (
    <Card
      span={12}
      wide
      icon={Network}
      testId="gateway-zero-exposure-broker-card"
      title="Token Broker & Device Policy"
      finding={describeConnections({ token: card.value.broker, certificate, staticKey })}
      info={
        'Controls how enrolled workstations authenticate, how often short-lived tokens rotate, how many active devices each person may connect, and which tools may use the gateway. "Approved tools only" does not check CI tokens and static keys.'
      }
      action={card.dirty ? <Chip tone="warn">Unsaved changes</Chip> : null}
    >
      <form noValidate onSubmit={handleSave} className="space-y-5">
        <ConnectionPicture
          token={card.value.broker}
          tokenLife={tokenDetail}
          certificate={certificate}
          staticKey={staticKey}
          devices={shownDevices}
          profile="Extension broker"
        />

        <div className="grid grid-cols-1 gap-5 border-t border-line pt-5 lg:grid-cols-3">
          {/* Column 1: Access token TTL (5–60 min) */}
          <div className="flex flex-col gap-3 rounded-xl border border-line bg-paper p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Timer className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
                <h3 className="text-small font-semibold text-secondary-ink">Access token lifetime</h3>
              </div>
              <span className="font-mono-tabular text-lead font-semibold text-secondary-ink">
                {describeDuration(shownAccess)}
              </span>
            </div>

            <div>
              {canEdit ? (
                <input
                  type="range"
                  aria-label="Access token lifetime"
                  aria-valuetext={describeDuration(shownAccess)}
                  min={TTL.min}
                  max={TTL.max}
                  step="60"
                  value={shownAccess}
                  onChange={(e) => card.set({ accessSeconds: e.target.value })}
                  className="block h-6 w-full cursor-pointer accent-plot"
                />
              ) : (
                <div className="flex h-6 items-center">
                  <div className="relative h-2 w-full rounded-full bg-well">
                    <span
                      style={{ width: `${Math.max(2, shareAccess(shownAccess))}%` }}
                      className="absolute inset-y-0 left-0 rounded-full bg-[var(--viz-1)]"
                    />
                  </div>
                </div>
              )}
              <div aria-hidden="true" className="relative mt-1 h-4 text-caption text-muted">
                {accessTicks.map((t) => (
                  <span
                    key={t}
                    style={{ left: `${shareAccess(t)}%` }}
                    className={cn(
                      'absolute whitespace-nowrap font-mono-tabular',
                      t === TTL.max ? '-translate-x-full' : t !== TTL.min && '-translate-x-1/2',
                    )}
                  >
                    {t === TTL.max ? '60 min' : `${t / 60}m`}
                  </span>
                ))}
              </div>
            </div>

            {canEdit ? (
              <div className="mt-auto flex items-center justify-between gap-2 pt-1">
                <label htmlFor="ops-broker-ttl-seconds" className="text-caption text-mid">
                  Exact seconds (300–3,600)
                </label>
                <input
                  id="ops-broker-ttl-seconds"
                  data-testid="ops-broker-ttl-seconds"
                  type="number"
                  min={TTL.min}
                  max={TTL.max}
                  step="60"
                  value={card.value.accessSeconds}
                  onChange={(e) => card.set({ accessSeconds: e.target.value })}
                  className="ledger-input w-24 py-1 text-right font-mono-tabular"
                />
              </div>
            ) : (
              <p className="mt-auto text-caption text-muted">Renewed automatically in the IDE extension.</p>
            )}
          </div>

          {/* Column 2: Refresh token TTL (1–90 days, 14d recommended marker) */}
          <div
            data-testid="ops-broker-refresh-ttl-card"
            className="flex flex-col gap-3 rounded-xl border border-line bg-paper p-4"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <RefreshCw className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
                <h3 className="text-small font-semibold text-secondary-ink">Refresh token lifetime</h3>
              </div>
              <span className="font-mono-tabular text-lead font-semibold text-secondary-ink">
                {refreshLabel}
              </span>
            </div>

            <div className="relative">
              {canEdit ? (
                <input
                  type="range"
                  aria-label="Refresh token lifetime"
                  aria-valuetext={refreshLabel}
                  min={REFRESH_TTL_DAYS.min}
                  max={REFRESH_TTL_DAYS.max}
                  step="1"
                  value={shownRefresh}
                  onChange={(e) => card.set({ refreshDays: e.target.value })}
                  className="block h-6 w-full cursor-pointer accent-plot"
                />
              ) : (
                <div className="flex h-6 items-center">
                  <div className="relative h-2 w-full rounded-full bg-well">
                    <span
                      style={{ width: `${Math.max(2, shareRefresh(shownRefresh))}%` }}
                      className="absolute inset-y-0 left-0 rounded-full bg-[var(--viz-1)]"
                    />
                  </div>
                </div>
              )}

              {/* 14-day recommended marker */}
              <span
                aria-hidden="true"
                title="14 days recommended hardened policy"
                style={{ left: `${shareRefresh(14)}%` }}
                className="pointer-events-none absolute top-0.5 h-5 w-0.5 -translate-x-1/2 rounded-full bg-[var(--good-fill)]"
              />

              <div aria-hidden="true" className="relative mt-1 h-4 text-caption text-muted">
                {refreshTicks.map((t) => (
                  <span
                    key={t}
                    style={{ left: `${shareRefresh(t)}%` }}
                    className={cn(
                      'absolute whitespace-nowrap font-mono-tabular',
                      t === REFRESH_TTL_DAYS.max
                        ? '-translate-x-full'
                        : t !== REFRESH_TTL_DAYS.min && '-translate-x-1/2',
                      t === 14 && 'font-semibold text-good',
                    )}
                  >
                    {t === REFRESH_TTL_DAYS.max ? '90 days' : `${t}d`}
                  </span>
                ))}
              </div>
            </div>

            {canEdit ? (
              <div className="mt-auto flex items-center justify-between gap-2 pt-1">
                <label htmlFor="ops-broker-refresh-ttl-days" className="text-caption text-mid">
                  Exact days (14d recommended)
                </label>
                <div className="flex items-center gap-1.5">
                  {shownRefresh !== 14 ? (
                    <button
                      type="button"
                      onClick={() => card.set({ refreshDays: '14' })}
                      className="text-caption font-medium text-plot hover:underline"
                    >
                      Use 14d
                    </button>
                  ) : null}
                  <input
                    id="ops-broker-refresh-ttl-days"
                    data-testid="ops-broker-refresh-ttl-days"
                    type="number"
                    min={REFRESH_TTL_DAYS.min}
                    max={REFRESH_TTL_DAYS.max}
                    step="1"
                    value={card.value.refreshDays}
                    onChange={(e) => card.set({ refreshDays: e.target.value })}
                    className="ledger-input w-20 py-1 text-right font-mono-tabular"
                  />
                </div>
              </div>
            ) : (
              <p className="mt-auto text-caption text-muted">14 days is the recommended hardened rotation window.</p>
            )}
          </div>

          {/* Column 3: Broker switch + Max devices per person stepper */}
          <div className="flex flex-col gap-3.5 rounded-xl border border-line bg-paper p-4">
            <div className="flex items-center gap-2">
              <UserCheck className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
              <h3 className="text-small font-semibold text-secondary-ink">Device rules</h3>
            </div>

            <SwitchRow
              id="toggle-zero-exposure-broker"
              label="Broker enabled"
              name="Enable extension token broker"
              canEdit={canEdit}
              checked={card.value.broker}
              onChange={(next) => (next ? card.set({ broker: true }) : setAskingTurnOff(true))}
            />

            <div className="space-y-2 border-t border-line pt-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-small text-ink">Max devices per person</span>
                {canEdit ? (
                  <div className="inline-flex items-center gap-1 rounded-lg border border-line bg-card p-0.5">
                    <button
                      type="button"
                      aria-label="Decrease max devices per person"
                      disabled={shownDevices <= 1}
                      onClick={() => card.set({ maxDevices: String(Math.max(1, shownDevices - 1)) })}
                      className="grid size-7 place-items-center rounded-md text-mid hover:bg-well hover:text-ink disabled:opacity-40"
                    >
                      <Minus className="size-3.5" aria-hidden="true" />
                    </button>
                    <input
                      id="ops-max-devices-per-user"
                      data-testid="ops-max-devices-per-user"
                      aria-label="Max devices per person"
                      type="number"
                      min="1"
                      max={MAX_LAPTOPS}
                      value={card.value.maxDevices}
                      onChange={(e) => card.set({ maxDevices: e.target.value })}
                      className="w-10 bg-transparent text-center font-mono-tabular text-small font-semibold text-ink focus:outline-none"
                    />
                    <button
                      type="button"
                      aria-label="Increase max devices per person"
                      disabled={shownDevices >= MAX_LAPTOPS}
                      onClick={() => card.set({ maxDevices: String(Math.min(MAX_LAPTOPS, shownDevices + 1)) })}
                      className="grid size-7 place-items-center rounded-md text-mid hover:bg-well hover:text-ink disabled:opacity-40"
                    >
                      <Plus className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                ) : (
                  <strong className="font-mono-tabular text-small font-semibold text-ink">
                    {shownDevices}
                  </strong>
                )}
              </div>

              <div aria-hidden="true" className="flex justify-between gap-1">
                {Array.from({ length: MAX_LAPTOPS }, (_, i) => (
                  <Laptop
                    key={i}
                    strokeWidth={1.75}
                    className={cn(
                      'size-4 shrink-0 transition-colors duration-200',
                      i < shownDevices ? 'text-plot' : 'text-line-strong',
                    )}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>

        <div data-testid="approved-tools" className="rounded-xl border border-line bg-paper p-4">
          <div className="flex items-center gap-2">
            <Blocks className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
            <h3 className="text-small font-semibold text-secondary-ink">Tools</h3>
          </div>
          <div className="mt-3 grid grid-cols-1 divide-y divide-line lg:grid-cols-3 lg:divide-x lg:divide-y-0">
            <div className="flex min-h-8 items-center justify-between gap-3 pb-3 lg:pr-5 lg:pb-0">
              <div className="flex min-w-0 items-center gap-2.5">
                <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-lg bg-well">
                  <AntigravityLogo size={16} />
                </span>
                <span className="text-small text-ink">Antigravity</span>
              </div>
              <Chip tone="good">Always on</Chip>
            </div>
            <div className="grid items-center py-3 lg:px-5 lg:py-0">
              <SwitchRow
                id="toggle-copilot-enabled"
                label="GitHub Copilot"
                hint="Developers can pick your models in Copilot Chat and the Copilot CLI."
                mark={
                  <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-lg bg-well text-ink">
                    <GitHubCopilotLogo size={16} />
                  </span>
                }
                canEdit={canEdit}
                checked={card.value.copilot}
                onChange={(copilot) => card.set({ copilot })}
              />
            </div>
            <div className="grid items-center pt-3 lg:pt-0 lg:pl-5">
              <SwitchRow
                id="toggle-enforce-antigravity-client"
                label="Approved tools only"
                hint="Only Antigravity and the tools switched on here can use the gateway."
                canEdit={canEdit}
                checked={card.value.approvedToolsOnly}
                onChange={(approvedToolsOnly) => card.set({ approvedToolsOnly })}
              />
            </div>
          </div>
          {card.value.copilot ? (
            <div
              data-testid="copilot-model-settings"
              className="mt-3 grid grid-cols-1 gap-4 border-t border-line pt-3 sm:grid-cols-2"
            >
              <Field
                label="Start model for Copilot"
                htmlFor="ops-copilot-default-model"
                hint="Used for new Copilot chats and Start Copilot CLI when the user has not picked one."
              >
                {canEdit ? (
                  <select
                    id="ops-copilot-default-model"
                    data-testid="ops-copilot-default-model"
                    value={card.value.copilotDefaultModelId}
                    onChange={(e) => card.set({ copilotDefaultModelId: e.target.value })}
                    className="ledger-input"
                  >
                    <option value="">No default (use picker)</option>
                    {card.value.copilotDefaultModelId && !enabledModelIds.has(card.value.copilotDefaultModelId) ? (
                      <option value={card.value.copilotDefaultModelId}>
                        {modelLabels.get(card.value.copilotDefaultModelId) ?? card.value.copilotDefaultModelId}
                      </option>
                    ) : null}
                    {enabledModels.map((model) => (
                      <option key={model.modelId} value={model.modelId}>
                        {model.displayName || model.modelId}
                      </option>
                    ))}
                  </select>
                ) : (
                  <p
                    data-testid="ops-copilot-default-model-value"
                    className="rounded-lg border border-line bg-card px-3 py-2 text-small font-medium text-ink"
                  >
                    {card.value.copilotDefaultModelId
                      ? (modelLabels.get(card.value.copilotDefaultModelId) ?? card.value.copilotDefaultModelId)
                      : 'No default (use picker)'}
                  </p>
                )}
              </Field>
              <Field
                label="Model for small Copilot tasks"
                htmlFor="ops-copilot-small-task-model"
                hint="Used for chat titles and commit messages. Risky command checks stay on the picked model."
              >
                {canEdit ? (
                  <select
                    id="ops-copilot-small-task-model"
                    data-testid="ops-copilot-small-task-model"
                    value={card.value.copilotSmallTaskModelId}
                    onChange={(e) => card.set({ copilotSmallTaskModelId: e.target.value })}
                    className="ledger-input"
                  >
                    <option value="">Same as chat model</option>
                    {card.value.copilotSmallTaskModelId &&
                    !enabledModelIds.has(card.value.copilotSmallTaskModelId) ? (
                      <option value={card.value.copilotSmallTaskModelId}>
                        {modelLabels.get(card.value.copilotSmallTaskModelId) ?? card.value.copilotSmallTaskModelId}
                      </option>
                    ) : null}
                    {enabledModels.map((model) => (
                      <option key={model.modelId} value={model.modelId}>
                        {model.displayName || model.modelId}
                      </option>
                    ))}
                  </select>
                ) : (
                  <p
                    data-testid="ops-copilot-small-task-model-value"
                    className="rounded-lg border border-line bg-card px-3 py-2 text-small font-medium text-ink"
                  >
                    {card.value.copilotSmallTaskModelId
                      ? (modelLabels.get(card.value.copilotSmallTaskModelId) ?? card.value.copilotSmallTaskModelId)
                      : 'Same as chat model'}
                  </p>
                )}
              </Field>
            </div>
          ) : null}
        </div>

        {canEdit ? (
          <div className="space-y-2.5 border-t border-line pt-3.5">
            {card.error ? (
              <p role="alert" className="rounded-lg bg-bad-soft px-3 py-2 text-small text-bad">
                {card.error}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-caption text-muted">
                {card.dirty
                  ? 'Save to update token lifetimes, device limits and tools together.'
                  : 'All broker, device and tool policies are saved.'}
              </span>
              <div className="flex items-center gap-2">
                {card.dirty ? (
                  <button
                    type="button"
                    disabled={card.saving}
                    onClick={() => card.cancel()}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    Discard
                  </button>
                ) : null}
                <button
                  type="submit"
                  data-testid="btn-save-broker-policy"
                  disabled={!card.dirty || card.saving}
                  aria-busy={card.saving || undefined}
                  className="ledger-btn-primary ledger-btn-sm"
                >
                  {card.saving ? 'Saving…' : 'Save policy'}
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </form>

      {askingTurnOff ? (
        <ConfirmDialog
          title="Turn off short-lived device tokens?"
          icon={PlugZap}
          danger
          testId="impact-confirmation-dialog"
          confirmId="btn-impact-confirm-proceed"
          confirm="Turn off"
          onConfirm={() => {
            card.set({ broker: false });
            setAskingTurnOff(false);
          }}
          onClose={() => setAskingTurnOff(false)}
        >
          <p>
            Workstations will no longer be able to enroll or renew tokens. Connected workstations lose access when their current token expires.
          </p>
        </ConfirmDialog>
      ) : null}
    </Card>
  );
}

export function SettingsWorkstationsView({
  initialManifest = null,
  initialModels,
}: {
  /** Optional preloaded setup manifest (used by tests). */
  initialManifest?: SetupManifestResponse | null;
  /** Optional preloaded model catalog (used by tests). */
  initialModels?: ModelCatalogEntry[];
}) {
  const { settings } = useSettings();
  const [manifest, setManifest] = useState<SetupManifestResponse | null>(initialManifest);
  const [models, setModels] = useState<ModelCatalogEntry[]>(initialModels ?? []);

  useEffect(() => {
    if (initialManifest) return;
    let active = true;
    getSetupManifest()
      .then((m) => active && setManifest(m))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [settings.updatedAt, initialManifest]);

  useEffect(() => {
    if (initialModels) return;
    let active = true;
    getModels()
      .then((list) => active && setModels(list))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [initialModels]);

  const ready = (manifest?.artifacts ?? []).filter((a) => a.available);
  const extension = ready.find((a) => a.kind === 'vsix');
  const preconfiguredHost = resolvePreconfiguredHost(manifest?.controlPlaneUrl);

  return (
    <div data-testid="workstation-access-unified-form">
      <Grid>
        <SecurityPostureCard manifest={manifest} />
        <ExtensionPackageCard
          manifest={manifest}
          extension={extension}
          preconfiguredHost={preconfiguredHost}
        />
        <TokenBrokerPolicyCard models={models} />
        <ManagedKitsCard />
      </Grid>
    </div>
  );
}
