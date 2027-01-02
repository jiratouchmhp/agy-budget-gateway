import { useEffect, useMemo, useRef, useState } from 'react';
import { Gauge } from 'lucide-react';
import type { PrimaryDistributionChannel } from '@agy/shared';
import { ConnectLaptopCard } from '../components/me/connect/ConnectLaptopCard';
import { ConnectedToolsGrid } from '../components/me/connect/ConnectedToolsGrid';
import {
  normalizeEditorChoice,
  readLaptopConnection,
  writeStoredEditorChoice,
  type IdeEditorChoice,
} from '../components/me/connect/connection';
import { EnrollCard } from '../components/me/EnrollCard';
import { makeMyFormat } from '../components/me/format';
import { MyDevicesCard } from '../components/me/MyDevicesCard';
import { resolvePortalPeriod } from '../components/me/portalPeriod';
import { usePortalData } from '../components/me/usePortalData';
import { Card, Grid } from '../components/ui/Card';
import { EmptyArt } from '../components/ui/EmptyArt';
import { LoadError, Skeleton } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { UiWords } from '../components/ui/words';
import { PortalLocaleToggle, fill, usePortalLocale } from '../i18n/portalCopy';
import { Link, useRoute } from '../router';
import { useSession } from '../session';

export interface ConnectLaunchIntent {
  channel: PrimaryDistributionChannel;
  editor?: IdeEditorChoice;
  fromExtension: boolean;
}

const TRANSIENT_CONNECT_PARAMS = ['connect', 'editor', 'from'] as const;

/** Parses `?connect=ide|desktop`, `?editor=vscode|antigravity|vscode-insiders`, and `?from=extension`. */
export function parseConnectLaunchIntent(
  search: string,
  routeParams?: Record<string, string | undefined>,
): ConnectLaunchIntent | null {
  const qs = new URLSearchParams(search);
  const rawConnect = (qs.get('connect') ?? routeParams?.connect ?? '').trim().toLowerCase();
  const rawEditor = qs.get('editor') ?? routeParams?.editor ?? '';
  const rawFrom = (qs.get('from') ?? routeParams?.from ?? '').trim().toLowerCase();

  let channel: PrimaryDistributionChannel | null = null;
  if (rawConnect === 'ide' || rawConnect === 'ide_extension') channel = 'ide_extension';
  else if (rawConnect === 'desktop' || rawConnect === 'desktop_installer') channel = 'desktop_installer';
  else if (rawConnect === 'browser' || rawConnect === 'browser_workspace') channel = 'browser_workspace';
  else if (rawConnect === 'shell' || rawConnect === 'pipe_to_shell') channel = 'pipe_to_shell';

  const editor = normalizeEditorChoice(rawEditor) ?? undefined;
  const fromExtension = rawFrom === 'extension';

  if (!channel && !editor && !fromExtension) return null;
  return {
    channel: channel ?? 'ide_extension',
    editor,
    fromExtension,
  };
}

/** Strips transient connect query parameters while preserving period and other filters. */
export function stripTransientConnectSearch(search: string): string {
  const qs = new URLSearchParams(search);
  let changed = false;
  for (const key of TRANSIENT_CONNECT_PARAMS) {
    if (qs.has(key)) {
      qs.delete(key);
      changed = true;
    }
  }
  if (!changed) return search;
  const next = qs.toString();
  return next ? `?${next}` : '';
}

/** Dedicated IDE extension onboarding and enrolled devices (zero static API keys). */
export function ConnectToolsPage() {
  const { route, setParams } = useRoute();
  const { capabilities, whoAmI, refresh } = useSession();
  const { locale, setLocale, copy } = usePortalLocale();
  const tp = copy.portal;

  const period = useMemo(() => resolvePortalPeriod({}, locale), [locale]);
  const data = usePortalData(period);
  const { portalMe: me, manifest, load } = data;
  const routeParamsRecord = route.params as Record<string, string | undefined>;
  const [pendingConnect, setPendingConnect] = useState<ConnectLaunchIntent | null>(() =>
    typeof window !== 'undefined' ? parseConnectLaunchIntent(window.location.search, routeParamsRecord) : null,
  );
  const [appliedConnect, setAppliedConnect] = useState<(ConnectLaunchIntent & { nonce: number }) | null>(null);
  const connectNonceRef = useRef(1);

  const timeZone = me?.user.policy?.resetTimezone || 'UTC';
  const format = useMemo(() => makeMyFormat(locale, timeZone), [locale, timeZone]);
  const words = useMemo(
    () => ({
      ...copy.ui,
      about: (title: string) => fill(copy.ui.about, { title }),
      notLoaded: (what: string) => fill(copy.ui.notLoaded, { what }),
      tryAgain: copy.common.tryAgain,
      close: copy.common.close,
      money: format.money,
      percent: format.percent,
    }),
    [copy, format],
  );

  // Capture connect deep-link params arriving via SPA route transitions as well as direct page loads.
  const connectParam = routeParamsRecord.connect;
  const editorParam = routeParamsRecord.editor;
  const fromParam = routeParamsRecord.from;
  useEffect(() => {
    const intent = parseConnectLaunchIntent(
      typeof window !== 'undefined' ? window.location.search : '',
      { connect: connectParam, editor: editorParam, from: fromParam },
    );
    if (intent) setPendingConnect(intent);
  }, [connectParam, editorParam, fromParam]);

  // Apply `?connect=ide|desktop` & `?editor=...` once the page renders and strip transient params.
  useEffect(() => {
    if (!me || !pendingConnect) return;
    const nextNonce = ++connectNonceRef.current;
    if (pendingConnect.editor) writeStoredEditorChoice(pendingConnect.editor);
    setAppliedConnect({ ...pendingConnect, nonce: nextNonce });
    setPendingConnect(null);

    const paramPatch: Record<string, undefined> = {};
    for (const key of TRANSIENT_CONNECT_PARAMS) {
      if (routeParamsRecord[key] !== undefined) paramPatch[key] = undefined;
    }
    if (Object.keys(paramPatch).length > 0) {
      setParams(paramPatch as Parameters<typeof setParams>[0], { replace: true });
    }
    if (typeof window !== 'undefined') {
      const cleanedSearch = stripTransientConnectSearch(window.location.search);
      if (cleanedSearch !== window.location.search) {
        window.history.replaceState({}, '', `${window.location.pathname}${cleanedSearch}${window.location.hash}`);
      }
    }
  }, [me, pendingConnect, routeParamsRecord, setParams]);

  // Smoothly scroll to `#portal-zero-exposure-connect` when triggered by an explicit connect link.
  const appliedConnectNonce = appliedConnect?.nonce ?? 0;
  useEffect(() => {
    if (appliedConnectNonce <= 1 || typeof window === 'undefined') return;
    const raf = window.requestAnimationFrame?.(() => {
      document.getElementById('portal-zero-exposure-connect')?.scrollIntoView?.({
        behavior: 'smooth',
        block: 'start',
      });
    });
    return () => {
      if (typeof raf === 'number') window.cancelAnimationFrame?.(raf);
    };
  }, [appliedConnectNonce]);

  let body;
  if (me) {
    const { user } = me;
    const devices = me.enrolledDevices ?? [];
    const connected = devices.filter((d) => d.status === 'active');
    const activeDevices = connected.length;
    const connection = readLaptopConnection(me, manifest, capabilities);
    const canConnect = me.zeroExposureBrokerEnabled ?? capabilities.zeroExposureBrokerEnabled ?? true;
    const showCopilot = connection.channels.includes('ide_extension');
    const claudeCodeEnabled = me.claudeCodeEnabled ?? capabilities.claudeCodeEnabled ?? false;
    const codexEnabled = me.codexEnabled ?? capabilities.codexEnabled ?? false;
    const shared = { copy, format };

    const hasToolPreview = activeDevices === 0 && (claudeCodeEnabled || codexEnabled);
    const showToolsGrid =
      canConnect &&
      ((activeDevices > 0 && (showCopilot || claudeCodeEnabled || codexEnabled)) || hasToolPreview);

    body = (
      <div key={user.userId} className="space-y-[18px]">
        <Grid>
          {!canConnect ? (
            <Card
              span={12}
              label={
                locale === 'th' ? 'การเชื่อมต่ออุปกรณ์ปิดใช้งานอยู่' : 'Device connection unavailable'
              }
              testId="connect-broker-disabled"
            >
              <EmptyArt
                scene="list"
                title={
                  locale === 'th'
                    ? 'การเชื่อมต่ออุปกรณ์ปิดใช้งานอยู่'
                    : 'Device connection is turned off'
                }
                detail={
                  locale === 'th'
                    ? 'ผู้ดูแลระบบองค์กรของคุณปิดการเชื่อมต่ออุปกรณ์แบบอัตโนมัติไว้ โปรดติดต่อผู้ดูแลระบบเพื่อขอสิทธิ์เชื่อมต่อเครื่องมือ'
                    : 'Your organization administrator has turned off automated device sign-in. Contact your administrator if you need access to connect coding tools.'
                }
              />
            </Card>
          ) : null}
          {canConnect ? (
            <ConnectLaptopCard
              key="connect"
              {...shared}
              connection={connection}
              activeDevices={activeDevices}
              devices={devices}
              allowed={user.userStatus === 'active'}
              onRefreshDevices={() => load(true, user.userId)}
              requestedChannel={appliedConnect?.channel ?? null}
              requestedEditor={appliedConnect?.editor ?? null}
              expandNonce={appliedConnect?.nonce ?? 1}
              fromExtension={appliedConnect?.fromExtension ?? false}
            />
          ) : null}
          {showToolsGrid ? (
            <ConnectedToolsGrid
              showCopilot={activeDevices > 0 && showCopilot}
              copilotEnabled={capabilities.copilotEnabled ?? true}
              copilotHeading={manifest?.copilotModelHeading}
              claudeCodeEnabled={claudeCodeEnabled}
              codexEnabled={codexEnabled}
              extensionVersions={connected.map((d) => d.clientVersion)}
              preview={hasToolPreview}
              locale={locale}
              copy={copy}
            />
          ) : null}
          {canConnect ? (
            <MyDevicesCard
              {...shared}
              userId={user.userId}
              initial={devices}
              max={me.maxDevicesPerUser ?? capabilities.maxDevicesPerUser ?? 2}
              canDisconnect={
                (whoAmI.authenticated || capabilities.authMode === 'dev_open') &&
                user.userStatus === 'active'
              }
              telemetryHealth={me.telemetryHealth}
              onChanged={() => void load(true, user.userId)}
            />
          ) : null}
        </Grid>
      </div>
    );
  } else if (data.needsEnrollment) {
    body = (
      <EnrollCard
        teams={data.teams}
        keysAllowed={false}
        copy={copy}
        format={format}
        onEnrolled={async (userId) => {
          await refresh();
          await load(true, userId);
        }}
      />
    );
  } else if (data.loading) {
    body = <Loading />;
  } else if (data.error) {
    body = <LoadError what={tp.loadErrorWhat} detail={data.error} onRetry={() => void load()} />;
  } else {
    body = (
      <div data-testid="connect-empty-state">
        <EmptyArt scene="list" title={tp.noProfileTitle} detail={data.isAdmin ? tp.noProfileAdminDesc : tp.noProfileDesc} />
      </div>
    );
  }

  return (
    <UiWords.Provider value={words}>
      <div className="space-y-[18px]" data-testid="connect-tools-page" lang={locale}>
        <PageBar
          title={tp.connectPageTitle}
          actions={
            <>
              <PortalLocaleToggle locale={locale} onChange={setLocale} />
              <Link
                to={{ page: 'me' }}
                data-testid="btn-connect-to-my-usage"
                className="ledger-btn-secondary"
              >
                <Gauge className="size-4" strokeWidth={1.75} aria-hidden="true" />
                {tp.viewMyUsageBtn}
              </Link>
            </>
          }
        />
        {body}
      </div>
    </UiWords.Provider>
  );
}

function Loading() {
  return (
    <div className="space-y-[18px]" aria-busy="true">
      <Skeleton className="h-[360px] w-full rounded-2xl" />
      <Skeleton className="h-[220px] w-full rounded-2xl" />
    </div>
  );
}
