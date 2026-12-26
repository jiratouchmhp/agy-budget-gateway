import { useState } from 'react';
import {
  Clock3,
  KeyRound,
  Laptop,
  LaptopMinimal,
  Monitor,
  Radio,
  RefreshCw,
  Terminal,
  Unplug,
  type LucideIcon,
} from 'lucide-react';
import {
  formatClientSurfaceLabel,
  normalizeClientSurface,
  type EnrolledDevice,
  type PortalTelemetryHealth,
} from '@agy/shared';
import { getBrokerDevices, revokeBrokerDevice } from '../../api/client';
import { fill, type PortalCopy } from '../../i18n/portalCopy';
import { cn } from '../../utils/cn';
import { useToast } from '../ToastProvider';
import { Card, Marked } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError } from '../ui/Page';
import { osName } from './connect/connection';
import { getPortalDeepDiveCopy } from './deepDiveCopy';
import type { MyFormat } from './format';

const OS_ICON: Record<string, LucideIcon> = { windows: Monitor, linux: Terminal };
/** With more places than this, single tiles would say less than the sentence does. */
const MOST_SLOTS = 6;

/** Formats the compact live Client Telemetry pill label from `portalMe.telemetryHealth`. */
export function formatTelemetryPillText(
  health: PortalTelemetryHealth | null | undefined,
  locale: MyFormat['locale'],
): { active: boolean; text: string } {
  const tc = getPortalDeepDiveCopy(locale).telemetry;
  if (!health?.otlpActive) {
    return { active: false, text: tc.gatewayOnly };
  }
  const version = health.lastClientVersion
    ? `v${health.lastClientVersion.trim().replace(/^v/i, '')}`
    : null;
  const repo = health.lastRepoSlug?.trim() || null;
  const parts = [tc.active, version, repo].filter((p): p is string => Boolean(p));
  return { active: true, text: parts.join(' · ') };
}

/** The laptops that send requests in this person's name, and how many more can join. */
export function MyDevicesCard({
  userId,
  initial,
  max,
  canDisconnect,
  telemetryHealth,
  copy,
  format,
  onChanged,
}: {
  userId: string;
  initial: readonly EnrolledDevice[];
  max: number;
  canDisconnect: boolean;
  telemetryHealth?: PortalTelemetryHealth | null;
  copy: PortalCopy;
  format: MyFormat;
  /** Called after a laptop was disconnected, and with the list after a refresh. */
  onChanged: () => void;
}) {
  const td = copy.devices;
  const tp = copy.portal;
  const tc = getPortalDeepDiveCopy(format.locale).telemetry;
  const { pushToast } = useToast();
  const [fresh, setFresh] = useState<{ from: readonly EnrolledDevice[]; items: EnrolledDevice[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showOld, setShowOld] = useState(false);
  const [leaving, setLeaving] = useState<EnrolledDevice | null>(null);
  const [busy, setBusy] = useState(false);

  const devices = fresh?.from === initial ? fresh.items : initial;
  const active = devices.filter((d) => d.status === 'active');
  const old = devices.filter((d) => d.status !== 'active');
  const slots = Math.max(max, active.length);

  const telemetry = formatTelemetryPillText(telemetryHealth, format.locale);
  const surfaceText = telemetryHealth?.lastClientSurface
    ? (tp.surfaces[normalizeClientSurface(telemetryHealth.lastClientSurface)] ??
      formatClientSurfaceLabel(telemetryHealth.lastClientSurface))
    : null;

  async function reload() {
    setLoading(true);
    setError(null);
    try {
      const { items } = await getBrokerDevices({ status: 'all', userId, page: 1, pageSize: 25 });
      setFresh({ from: initial, items });
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.portal.toastTryAgain);
    } finally {
      setLoading(false);
    }
  }

  async function disconnect(device: EnrolledDevice) {
    setBusy(true);
    try {
      await revokeBrokerDevice(device.deviceId, 'user_revoked_from_portal');
      setLeaving(null);
      pushToast({ variant: 'success', title: `${td.toastRevokedTitle}: ${device.deviceName}`, description: td.toastRevokedDesc });
      await reload();
      onChanged();
    } catch (err) {
      pushToast({ variant: 'error', title: td.toastRevokeFailed, description: err instanceof Error ? err.message : copy.portal.toastTryAgain });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      span={12}
      wide
      icon={Laptop}
      title={td.title}
      info={copy.portal.connectedDevicesSectionHint}
      finding={fill(td.slots, { used: active.length, max })}
      testId="enrolled-devices-self-panel"
      action={
        <button type="button" id="btn-refresh-my-devices" onClick={() => void reload()} disabled={loading} className="ledger-btn-secondary ledger-btn-sm">
          <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} strokeWidth={1.75} aria-hidden="true" />
          {copy.common.refresh}
        </button>
      }
    >
      <div
        data-testid="portal-telemetry-health"
        className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-paper px-3 py-2"
      >
        <div className="min-w-0">
          <p className="text-caption font-medium text-mid">{tc.label}</p>
          {telemetry.active && (telemetryHealth?.lastOtlpAt || surfaceText) ? (
            <p className="truncate text-caption text-muted">
              {[
                telemetryHealth?.lastOtlpAt ? fill(tc.lastSignal, { ago: format.ago(telemetryHealth.lastOtlpAt) }) : null,
                surfaceText,
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          ) : !telemetry.active ? (
            <p className="text-caption text-muted">{tc.gatewayOnlyHint}</p>
          ) : null}
        </div>
        <Chip
          tone={telemetry.active ? 'good' : 'warn'}
          icon={Radio}
          title={telemetry.text}
          className="max-w-full"
        >
          <span data-testid="portal-telemetry-status-pill">{telemetry.text}</span>
        </Chip>
      </div>

      {error ? (
        <LoadError what={td.loadErrorWhat} detail={error} onRetry={() => void reload()} />
      ) : devices.length === 0 ? (
        <EmptyArt size="sm" scene="list" title={td.emptyTitle} />
      ) : (
        <>
          {slots <= MOST_SLOTS ? (
            <div data-testid="enrolled-devices-quota" aria-hidden="true" className="mb-1 grid gap-2" style={{ gridTemplateColumns: `repeat(${slots}, minmax(0, 1fr))` }}>
              {Array.from({ length: slots }, (_, i) => (
                <span
                  key={i}
                  className={cn(
                    'anim-fade grid h-11 place-items-center rounded-xl border text-caption',
                    i < active.length ? 'border-accent-border bg-accent-subtle text-plot' : 'border-dashed border-line-strong text-muted',
                  )}
                >
                  {i < active.length ? <LaptopMinimal className="size-5" strokeWidth={1.75} /> : td.slotFree}
                </span>
              ))}
            </div>
          ) : null}
          <ul className="divide-y divide-line">
            {(showOld ? [...active, ...old] : active).map((device) => {
              const isActive = device.status === 'active';
              const version = device.clientVersion && device.clientVersion !== 'unknown' ? ` · v${device.clientVersion}` : '';
              return (
                <li key={device.deviceId} data-testid={`self-device-row-${device.deviceId}`} className="flex flex-wrap items-center gap-3 py-3">
                  <IconTile icon={OS_ICON[device.os.toLowerCase()] ?? Laptop} tone={isActive ? 'blue' : 'plain'} />
                  <div className="min-w-0 flex-1 basis-40">
                    <p className="flex flex-wrap items-center gap-2 text-body font-medium text-ink">
                      {device.deviceName}
                      {isActive ? null : <Chip>{td.statusDisconnected}</Chip>}
                    </p>
                    <p className="text-small text-mid">
                      {osName(device.os)}
                      {device.arch ? ` (${device.arch})` : ''}
                      {version}
                    </p>
                    <p className="flex flex-wrap gap-x-3 text-caption text-muted">
                      <span className="inline-flex items-center gap-1">
                        <Clock3 className="size-3" aria-hidden="true" />
                        {isActive ? `${td.lastSeenPrefix} ${format.ago(device.lastSeenAt)}` : `${td.revokedPrefix} ${format.time(device.revokedAt)}`}
                      </span>
                      <span className="inline-flex items-center gap-1 font-mono-tabular" title={device.jwkThumbprint}>
                        <KeyRound className="size-3" aria-hidden="true" />
                        {td.keyPrefix} {device.jwkThumbprint.length > 14 ? `${device.jwkThumbprint.slice(0, 8)}…${device.jwkThumbprint.slice(-4)}` : device.jwkThumbprint}
                      </span>
                    </p>
                  </div>
                  {isActive && canDisconnect ? (
                    <button type="button" data-testid={`revoke-device-${device.deviceId}`} onClick={() => setLeaving(device)} className="ledger-btn-secondary ledger-btn-sm">
                      <Unplug className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                      {td.btnRevoke}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {old.length > 0 ? (
            <button
              type="button"
              data-testid="self-devices-show-old"
              aria-expanded={showOld}
              onClick={() => setShowOld((v) => !v)}
              className="mt-1 min-h-10 self-start rounded text-small font-medium text-plot hover:underline sm:min-h-0"
            >
              {showOld ? td.hideOld : fill(td.showOld, { n: old.length })}
            </button>
          ) : null}
        </>
      )}
      {leaving ? (
        <Dialog
          title={fill(td.confirmTitle, { name: leaving.deviceName })}
          icon={Unplug}
          tone="bad"
          busy={busy}
          onClose={() => setLeaving(null)}
          testId="revoke-device-dialog"
          footer={
            <>
              <button type="button" disabled={busy} onClick={() => setLeaving(null)} className="ledger-btn-secondary">
                {copy.common.cancel}
              </button>
              <button
                type="button"
                data-testid={`confirm-revoke-device-${leaving.deviceId}`}
                disabled={busy}
                onClick={() => void disconnect(leaving)}
                className="ledger-btn-danger"
              >
                {busy ? td.btnRevoking : td.btnRevoke}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            <Marked text={fill(td.confirmBody, { name: leaving.deviceName })} />
          </p>
        </Dialog>
      ) : null}
    </Card>
  );
}
