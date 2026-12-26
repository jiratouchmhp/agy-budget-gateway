import { useEffect, useState } from 'react';
import {
  EXTENSION_PUBLISHER_ID_REGEX,
  type OpsSettings,
  type SetupManifestArtifact,
  type SetupManifestResponse,
} from '@agy/shared';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Download,
  Puzzle,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { getSetupManifest } from '../../api/client';
import { Link } from '../../router';
import { type RouteInput } from '../../routes';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { useToast } from '../ToastProvider';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { ManagedKitsCard } from './ManagedKitsCard';
import { Code, CopyButton, Field, SettingsCard } from './SettingsCard';
import { DEFAULT_PUBLISHER } from './installChannels';
import { Invalid, httpsAddress, useSettings, useSettingsCard } from './settingsStore';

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
  const zeroStaticKeys = settings.allowPhase1StaticKeys !== true;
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
        : 'Legacy static API keys are still enabled',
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

/** Card 1: Antigravity Connect Extension (.vsix) distribution, stamping, and minimum version policy. */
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
      title="Antigravity Connect Extension (.vsix)"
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
            hint="Older versions receive HTTP 426 and prompt developers to update inside the IDE."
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
          return {
            distIdeExtensionEnabled: true,
            primaryDistributionChannel: 'ide_extension',
            extensionPublisherId,
            extensionMarketplaceUrl: httpsAddress(card.value.listing),
            minClientVersion: card.value.minVersion.trim() || null,
          };
        }, 'Extension settings saved')
      }
    >
      <div className="space-y-3 rounded-xl border border-line bg-paper p-3.5">
        <div className="flex flex-wrap items-center gap-2">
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
          <Chip tone="good" icon={ShieldCheck}>
            <span data-testid="dist-extension-host-pinned-badge">Host-pinned &amp; verified</span>
          </Chip>
          <Chip tone={autoUpdatesOn ? 'good' : 'plain'} icon={RefreshCw}>
            <span data-testid="dist-extension-autoupdate-chip">
              In-IDE auto-updates: {autoUpdatesOn ? 'On' : 'Off'}
            </span>
          </Chip>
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
        <span className="text-caption text-mid">
          Verify what developers see when connecting their editor on Connect tools.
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

/** Card 2: 6-check Workstation Security Posture with 1-click hardening action. */
function SecurityPostureCard({ manifest }: { manifest: SetupManifestResponse | null }) {
  const { settings, canEdit, save } = useSettings();
  const { pushToast } = useToast();
  const [enforcing, setEnforcing] = useState(false);

  const { checks, passedCount, needsHardening } = evaluateWorkstationPosture(settings, manifest);
  const pct = Math.round((100 * passedCount) / checks.length);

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

  return (
    <Card
      span={5}
      wide
      icon={ShieldCheck}
      tone={needsHardening ? 'warn' : 'good'}
      testId="dist-card-security-posture"
      title="Workstation Security Posture"
      finding={`**${passedCount} of ${checks.length}** controls hardened`}
      info="Tracks extension-only onboarding, zero static keys, host pinning, verified auto-updates, blocked shell scripts, and short-lived device tokens."
      action={
        <Chip tone={needsHardening ? 'warn' : 'good'}>
          {needsHardening ? 'Review needed' : 'Hardened'}
        </Chip>
      }
    >
      <div className="flex flex-1 flex-col gap-3.5">
        <div aria-hidden="true" className="h-1.5 w-full overflow-hidden rounded-full bg-well">
          <div
            style={{ width: `${pct}%` }}
            className={cn(
              'h-full rounded-full transition-[width] duration-300',
              needsHardening ? 'bg-[var(--warn-fill)]' : 'bg-[var(--good-fill)]',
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
    </Card>
  );
}

export function SettingsDistributionView({
  initialManifest = null,
}: {
  /** Optional preloaded setup manifest (used by tests). */
  initialManifest?: SetupManifestResponse | null;
}) {
  const { settings } = useSettings();
  const [manifest, setManifest] = useState<SetupManifestResponse | null>(initialManifest);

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

  const ready = (manifest?.artifacts ?? []).filter((a) => a.available);
  const extension = ready.find((a) => a.kind === 'vsix');
  const preconfiguredHost = resolvePreconfiguredHost(manifest?.controlPlaneUrl);

  return (
    <div data-testid="gateway-distribution-channels-section">
      <Grid>
        <ExtensionPackageCard
          manifest={manifest}
          extension={extension}
          preconfiguredHost={preconfiguredHost}
        />
        <SecurityPostureCard manifest={manifest} />
        <ManagedKitsCard />
      </Grid>
    </div>
  );
}
