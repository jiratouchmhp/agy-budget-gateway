import { useEffect, useState, type ReactNode } from 'react';
import {
  EXTENSION_PUBLISHER_ID_REGEX,
  describeInstallChoices,
  type DeploymentProfile,
  type OpsSettings,
  type PrimaryDistributionChannel,
  type SetupManifestArtifact,
  type SetupManifestResponse,
} from '@agy/shared';
import {
  ArrowUpRight,
  Building2,
  Download,
  IdCard,
  ShieldCheck,
  SlidersHorizontal,
  SquareTerminal,
  Star,
  type LucideIcon,
} from 'lucide-react';
import { getSetupManifest } from '../../api/client';
import { Link } from '../../router';
import { type RouteInput } from '../../routes';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { ManagedKitsCard } from './ManagedKitsCard';
import { ChoiceTiles, Code, ConfirmDialog, CopyButton, Field, SettingsCard, SwitchRow, type Fact } from './SettingsCard';
import { CHANNELS, DEFAULT_PUBLISHER, channelById, firstChannel, firstWithout, isChannelOn } from './installChannels';
import { Invalid, httpsAddress, useSettings, useSettingsCard, type SettingsPatch } from './settingsStore';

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

/** The files this server can hand out itself. */
function Files({ files }: { files: readonly SetupManifestArtifact[] }) {
  return (
    <ul className="divide-y divide-line">
      {files.map((f) => {
        const external = isExternalDownloadUrl(f.downloadUrl);
        return (
          <li key={f.id} className="flex items-center gap-3 py-2 first:pt-0 last:pb-0">
            <a
              href={f.downloadUrl}
              {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : { download: true })}
              className="flex min-w-0 items-center gap-2 text-small font-medium text-plot hover:underline"
            >
              <Download className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="break-all">{f.filename}</span>
            </a>
            <span className="ml-auto shrink-0 font-mono-tabular text-caption text-muted">{formatSize(f.sizeBytes)}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** Which way people see first, as a choice between the ones that are on. */
function OpensFirstCard() {
  const { settings } = useSettings();
  const first = firstChannel(settings);
  const card = useSettingsCard('opens-first', { first: first as string });
  const on = CHANNELS.filter((c) => isChannelOn(settings, c.id)).length;
  return (
    <SettingsCard
      state={card}
      span={8}
      wide
      icon={Star}
      title="Default install channel"
      finding={describeInstallChoices(on)}
      info="The install method selected by default when users open Connect a device in My usage. Only enabled channels can be selected."
      facts={card.canEdit ? undefined : [{ label: 'Default channel', value: channelById(first).name }]}
      onSave={() =>
        void card.submit(() => {
          const id = card.value.first as PrimaryDistributionChannel;
          if (!isChannelOn(settings, id)) throw new Invalid(`${channelById(id).name} is disabled. Select an enabled channel.`);
          return { primaryDistributionChannel: id };
        }, `${channelById(card.value.first as PrimaryDistributionChannel).name} set as default install channel`)
      }
    >
      {card.canEdit ? (
        <ChoiceTiles
          label="Default install channel in My usage"
          testId="primary-distribution-channel-selector"
          className="sm:grid-cols-2 xl:grid-cols-4"
          value={card.value.first as PrimaryDistributionChannel}
          onChange={(id) => card.set({ first: id })}
          options={CHANNELS.map((c) => ({
            id: c.id,
            testId: `primary-channel-${c.id}`,
            icon: c.icon,
            label: c.name,
            hint: isChannelOn(settings, c.id) ? 'On' : 'Off',
            disabled: !isChannelOn(settings, c.id),
          }))}
        />
      ) : null}
      <div className="order-1 mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
        <span className="text-caption text-mid">
          Verify what developers see when connecting their editor from My usage.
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

const PRESETS: ReadonlyArray<{ id: DeploymentProfile; name: string; button: string; icon: LucideIcon; managed: boolean }> = [
  { id: 'enterprise', name: 'Enterprise', button: 'btn-preset-enterprise', icon: Building2, managed: true },
  { id: 'government_citizen', name: 'Citizen-safe', button: 'btn-preset-citizen-safe', icon: IdCard, managed: false },
];

/** Everything a preset sets, with the words for each change. */
function presetChanges(settings: OpsSettings, preset: (typeof PRESETS)[number]) {
  const profile = PRESETS.find((p) => p.id === (settings.deploymentProfile ?? 'enterprise')) ?? PRESETS[0];
  const onOff = (label: string, now: boolean, next: boolean) => ({ label, now: now ? 'On' : 'Off', next: next ? 'On' : 'Off' });
  return [
    { label: 'Profile', now: profile.name, next: preset.name },
    onOff('IDE extension', isChannelOn(settings, 'ide_extension'), true),
    onOff('Desktop installer', isChannelOn(settings, 'desktop_installer'), true),
    onOff('Managed devices', settings.distMdmKitsEnabled ?? true, preset.managed),
    onOff('Command line', isChannelOn(settings, 'pipe_to_shell'), false),
    { label: 'Default install channel', now: channelById(firstChannel(settings)).name, next: 'IDE extension' },
  ].filter((c) => c.now !== c.next);
}

/** Sets all installers at once, after listing what will change. */
function PresetCard() {
  const { settings } = useSettings();
  const card = useSettingsCard('preset', { preset: '' });
  const now = PRESETS.find((p) => p.id === (settings.deploymentProfile ?? 'enterprise')) ?? PRESETS[0];
  const chosen = PRESETS.find((p) => p.id === card.value.preset);
  const changes = chosen ? presetChanges(settings, chosen) : [];
  return (
    <SettingsCard
      state={card}
      icon={SlidersHorizontal}
      title="Distribution preset"
      finding={`Profile: **${now.name}**`}
      info="Updates all install channels at once. Enterprise enables managed device bundles; Citizen-safe disables them. Both disable the command-line installer while preserving browser workspace settings."
      saveLabel="Apply preset"
      onSave={() =>
        void card.submit(() => {
          if (!chosen) throw new Invalid('Choose a preset.');
          return {
            deploymentProfile: chosen.id,
            distIdeExtensionEnabled: true,
            distDesktopInstallerEnabled: true,
            distMdmKitsEnabled: chosen.managed,
            allowPipeToShellInstallers: false,
            primaryDistributionChannel: 'ide_extension',
          };
        }, `${chosen?.name ?? ''} preset applied`)
      }
    >
      <div className="grid grid-cols-2 gap-2.5">
        {PRESETS.map(({ icon: Icon, ...p }) => (
          <button
            key={p.id}
            type="button"
            id={p.button}
            data-testid={p.button}
            aria-pressed={chosen?.id === p.id}
            onClick={() => card.set({ preset: p.id })}
            className={cn(
              'flex min-h-10 items-center gap-2 rounded-xl border p-3 text-left text-small font-semibold text-ink transition-colors',
              chosen?.id === p.id ? 'border-plot bg-accent-subtle' : 'border-line hover:border-line-strong hover:bg-well',
            )}
          >
            <Icon className="size-4 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
            {p.name}
          </button>
        ))}
      </div>
      {chosen ? (
        changes.length === 0 ? (
          <p className="text-small text-mid">Current settings already match this preset.</p>
        ) : (
          <ul aria-label="What will change" className="anim-fade divide-y divide-line text-small">
            {changes.map((c) => (
              <li key={c.label} className="flex justify-between gap-3 py-1.5">
                <span className="text-mid">{c.label}</span>
                <span className="text-right text-muted">
                  {c.now} → <b className="font-semibold text-ink">{c.next}</b>
                </span>
              </li>
            ))}
          </ul>
        )
      ) : null}
    </SettingsCard>
  );
}

type TextFields = Record<string, string>;

/** One way to install: its switch, its settings, and its files. */
function ChannelCard({
  channel: id,
  testId,
  switchId,
  switchName,
  info,
  finding,
  texts,
  facts,
  form,
  patch,
  askFirst,
  children,
}: {
  channel: PrimaryDistributionChannel;
  testId: string;
  switchId: string;
  switchName: string;
  info: string;
  finding?: string;
  /** Saved text fields. */
  texts?: TextFields;
  facts?: readonly Fact[];
  form?: (value: TextFields, set: (patch: TextFields) => void) => ReactNode;
  patch?: (value: TextFields) => SettingsPatch;
  /** Called instead of turning it on at once. */
  askFirst?: (turnOn: () => void) => void;
  children?: ReactNode;
}) {
  const { settings } = useSettings();
  const channel = channelById(id);
  const saved = isChannelOn(settings, id);
  const card = useSettingsCard<{ on: boolean } & Record<string, string | boolean>>(id, { on: saved, ...texts });
  const { on, ...value } = card.value;
  const first = firstChannel(settings);
  const nextFirst = firstWithout(settings, id);
  const set = (fields: TextFields) => card.set(fields as Partial<typeof card.value>);
  return (
    <SettingsCard
      state={card}
      icon={channel.icon}
      tone={on ? 'blue' : 'plain'}
      testId={testId}
      title={channel.name}
      finding={finding}
      info={info}
      facts={on ? facts : undefined}
      form={on && form ? form(value as TextFields, set) : undefined}
      onSave={() =>
        void card.submit(
          () => ({
            [channel.setting]: on,
            ...(on ? patch?.(value as TextFields) : {}),
            ...(!on && first === id ? { primaryDistributionChannel: nextFirst } : {}),
          }),
          `${channel.name} saved`,
        )
      }
    >
      <SwitchRow
        id={switchId}
        label="Enabled"
        name={switchName}
        canEdit={card.canEdit}
        checked={on}
        onChange={(next) => (next && !saved && askFirst ? askFirst(() => card.set({ on: true })) : card.set({ on: next }))}
      />
      {saved && !on && first === id ? (
        <p className="rounded-lg bg-warn-soft px-3 py-2 text-small text-warn">
          {nextFirst === id ? 'No other install channels are enabled; users will have no install option.' : `${channelById(nextFirst).name} will become the default install channel instead.`}
        </p>
      ) : null}
      {on ? children : null}
    </SettingsCard>
  );
}

function UrlField({
  id,
  label,
  value,
  onChange,
  placeholder,
  hint,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  hint?: string;
}) {
  return (
    <Field label={label} htmlFor={id} hint={hint}>
      <input
        id={id}
        data-testid={id}
        type="url"
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="ledger-input font-code"
      />
    </Field>
  );
}

export function SettingsDistributionView() {
  const { settings, canEdit } = useSettings();
  const { capabilities } = useSession();
  const [manifest, setManifest] = useState<SetupManifestResponse | null>(null);
  const [turnOnShell, setTurnOnShell] = useState<(() => void) | null>(null);
  // The list of files depends on the saved settings.
  useEffect(() => {
    let active = true;
    getSetupManifest()
      .then((m) => active && setManifest(m))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [settings.updatedAt]);

  const ready = (manifest?.artifacts ?? []).filter((a) => a.available);
  const extension = ready.find((a) => a.kind === 'vsix');
  const installers = ready.filter((a) => a.kind === 'installer');
  const preconfiguredHost = resolvePreconfiguredHost(manifest?.controlPlaneUrl);
  const publisher =
    settings.extensionPublisherId && settings.extensionPublisherId !== DEFAULT_PUBLISHER
      ? settings.extensionPublisherId
      : (capabilities.extensionPublisherId ?? settings.extensionPublisherId ?? DEFAULT_PUBLISHER);

  return (
    <div data-testid="gateway-distribution-channels-section">
      <Grid>
        <OpensFirstCard />
        {canEdit ? <PresetCard /> : null}

        <ChannelCard
          channel="ide_extension"
          testId="dist-card-ide-extension"
          switchId="toggle-dist-ide-extension"
          switchName="Enable IDE extension"
          info="Installed inside Antigravity. Users install from Open VSX or directly from the package hosted on this server."
          texts={{ publisher, listing: settings.extensionMarketplaceUrl ?? '' }}
          facts={[
            { label: 'Publisher ID', value: <Code>{publisher}</Code> },
            { label: 'Open VSX listing URL', value: settings.extensionMarketplaceUrl ? <Code>{settings.extensionMarketplaceUrl}</Code> : 'Not configured' },
          ]}
          form={(v, set) => (
            <>
              <Field label="Publisher ID" htmlFor="ops-ext-publisher-id">
                <input
                  id="ops-ext-publisher-id"
                  data-testid="ops-ext-publisher-id"
                  type="text"
                  value={v.publisher}
                  onChange={(e) => set({ publisher: e.target.value })}
                  className="ledger-input font-code"
                />
              </Field>
              <UrlField
                id="ops-ext-marketplace-url"
                label="Open VSX listing URL (optional)"
                placeholder="https://open-vsx.org/extension/…"
                value={v.listing}
                onChange={(listing) => set({ listing })}
              />
            </>
          )}
          patch={(v) => {
            const extensionPublisherId = v.publisher.trim() || DEFAULT_PUBLISHER;
            if (!EXTENSION_PUBLISHER_ID_REGEX.test(extensionPublisherId))
              throw new Invalid(`Enter the publisher ID as publisher.extension (e.g., ${DEFAULT_PUBLISHER}).`);
            return { extensionPublisherId, extensionMarketplaceUrl: httpsAddress(v.listing) };
          }}
        >
          {extension ? (
            <div className="order-1 space-y-2.5 border-t border-line pt-3">
              {preconfiguredHost ? (
                <div data-testid="ide-extension-preconfigured-chip" className="space-y-1">
                  <Chip tone="good" icon={ShieldCheck} title={`Pre-configured for ${preconfiguredHost}`}>
                    Pre-configured for {preconfiguredHost}
                  </Chip>
                  <p className="text-caption text-mid">
                    Downloads automatically include this portal&apos;s URLs and trusted host allowlist.
                  </p>
                </div>
              ) : null}
              <Files files={[extension]} />
              {extension.sha256 ? <CopyButton text={extension.sha256} label="Copy SHA-256" copied="Checksum copied" /> : null}
            </div>
          ) : null}
        </ChannelCard>

        <ChannelCard
          channel="desktop_installer"
          testId="dist-card-desktop-installer"
          switchId="toggle-dist-desktop-installer"
          switchName="Enable desktop installer"
          finding={installers.length > 0 ? `**${installers.length}** ready` : 'No packages uploaded'}
          info="Installers for macOS, Windows, and Linux. No terminal setup required. Configure a custom download domain or release URL (such as GitHub Releases) if packages are hosted externally."
          texts={{ domain: settings.officialDownloadDomain ?? '' }}
          facts={[{ label: 'Download URL', value: settings.officialDownloadDomain ? <Code>{settings.officialDownloadDomain}</Code> : 'This server' }]}
          form={(v, set) => (
            <UrlField
              id="ops-official-download-domain"
              label="Download URL (optional)"
              placeholder="https://downloads.example.com or https://github.com/org/repo/releases/download/<version>"
              hint="Accepts a custom download domain or a static release URL (such as GitHub Releases)."
              value={v.domain}
              onChange={(domain) => set({ domain })}
            />
          )}
          patch={(v) => ({ officialDownloadDomain: httpsAddress(v.domain) })}
        >
          {installers.length > 0 ? (
            <div className="order-1 border-t border-line pt-3">
              <Files files={installers} />
            </div>
          ) : null}
        </ChannelCard>

        {/* Two short cards share a column on a wide page and a row on a medium one. */}
        <div data-span="4" data-wide="" className="grid gap-[18px] [--span:4] @min-[681px]:grid-cols-2 @min-[1041px]:grid-cols-1">
          <ChannelCard
            channel="browser_workspace"
            testId="dist-card-browser-workspace"
            switchId="toggle-dist-browser-workspace"
            switchName="Enable browser workspace"
            info="Zero local installation. Users open a hosted workspace directly in the browser. Enter the URL of your hosted workspace service."
            texts={{ address: settings.hostedCloudIdeUrl ?? '' }}
            facts={[{ label: 'Workspace URL', value: settings.hostedCloudIdeUrl ? <Code>{settings.hostedCloudIdeUrl}</Code> : 'Not configured' }]}
            form={(v, set) => (
              <UrlField
                id="ops-hosted-cloud-ide-url"
                label="Workspace URL"
                placeholder="https://workstations.example.com"
                value={v.address}
                onChange={(address) => set({ address })}
              />
            )}
            patch={(v) => ({ hostedCloudIdeUrl: httpsAddress(v.address) })}
          />

          <ChannelCard
            channel="pipe_to_shell"
            testId="dist-card-pipe-to-shell"
            switchId="toggle-dist-pipe-to-shell"
            switchName="Enable command-line install script"
            finding="Restricted (labs only)"
            info="Displays a shell command to paste into a terminal. Keep disabled for general staff to prevent copy-paste terminal social-engineering attacks."
            askFirst={(turnOn) => setTurnOnShell(() => turnOn)}
          >
            <ShellWarning />
          </ChannelCard>
        </div>

        <ManagedKitsCard />
      </Grid>

      {turnOnShell ? (
        <ConfirmDialog
          title="Enable command-line installer?"
          icon={SquareTerminal}
          danger
          testId="impact-confirmation-dialog"
          confirmId="btn-impact-confirm-proceed"
          confirm="Enable for labs"
          onConfirm={() => {
            turnOnShell();
            setTurnOnShell(null);
          }}
          onClose={() => setTurnOnShell(null)}
        >
          <p>My usage will display a shell command for terminal installation. Keep disabled for general staff and public users.</p>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

function ShellWarning() {
  return (
    <p data-testid="pipe-to-shell-clickfix-warning">
      <Chip tone="warn">Do not share with general staff</Chip>
    </p>
  );
}
