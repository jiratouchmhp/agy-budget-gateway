import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DisplayCurrency,
  IssueKeyResponse,
  IssuedKey,
  OpsCapabilities,
  PaginatedUsersResponse,
  PortalWhoAmIResponse,
  PrimaryDistributionChannel,
  PublicTeamOption,
  SelfBootstrapResponse,
  SetupManifestArtifact,
  SetupManifestResponse,
  TokenExchangeResponse,
  TokenUsageAnalyticsResponse,
  UserNode,
} from '@agy/shared';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  Laptop,
  Loader2,
  PlusCircle,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  TrendingUp,
  UserPlus,
  X,
  Zap,
} from 'lucide-react';
import {
  ApiError,
  createSelfBootstrap,
  exchangeOidcToken,
  getAuthTeams,
  getIssuedKeys,
  getMdmConfig,
  getPaginatedUsers,
  getPortalMe,
  getPortalWhoAmI,
  getSetupManifest,
  getUsageAnalytics,
  issuePersonalKey,
  revokePersonalKey,
  selfEnrollDeveloper,
  type PortalMeResponse,
  type PortalScopeSummary,
} from '../api/client';
import { BudgetBar } from '../components/BudgetBar';
import { EnrolledDevicesPanel } from '../components/EnrolledDevicesPanel';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import {
  BarOverlayLeaderboard,
  PrelineEmptyState,
  SegmentedMicroMeter,
} from '../components/preline/PrelinePrimitives';
import { BudgetStatusTag, StatusTag, TopUpStatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import {
  TopUpDrawer,
  type TopUpDrawerTarget,
  type TopUpScopeOption,
} from '../components/TopUpDrawer';
import {
  PortalLocaleToggle,
  formatNextMonthlyResetDate,
  usePortalLocale,
} from '../i18n/portalCopy';
import {
  formatDateTime,
  formatDisplayCurrency,
  formatIdpProviderLabel,
  formatLatency,
  formatPercent,
  formatRoleLabel,
  formatShortDate,
  formatTokens,
  formatUsdSubtitle,
} from '../utils/format';

type SetupOsTab = 'unix' | 'windows' | 'jetbrains';
type DesktopOsTab = 'macos' | 'windows' | 'linux' | 'jetbrains';
type ShellScriptOsTab = 'unix' | 'windows';

function detectClientOs(): 'macos' | 'windows' | 'linux' {
  if (typeof navigator === 'undefined') return 'macos';
  const navWithUaData = navigator as Navigator & {
    userAgentData?: { platform?: string };
  };
  const rawPlatform = (
    navWithUaData.userAgentData?.platform ||
    navigator.userAgent ||
    ''
  ).toLowerCase();
  if (rawPlatform.includes('win')) return 'windows';
  if (rawPlatform.includes('mac') || rawPlatform.includes('darwin')) return 'macos';
  return 'linux';
}

function formatArtifactBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

function formatDesktopArtifactLabel(artifact: SetupManifestArtifact): string {
  switch (artifact.id) {
    case 'macos-pkg':
      return 'macOS Universal Installer (.pkg)';
    case 'windows-msi':
      return 'Windows x64 Installer (.msi)';
    case 'windows-arm64-msi':
      return 'Windows ARM64 Installer (.msi)';
    case 'linux-deb':
      return 'Debian / Ubuntu x64 (.deb)';
    case 'linux-arm64-deb':
      return 'Debian / Ubuntu ARM64 (.deb)';
    case 'linux-rpm':
      return 'RHEL / Fedora x64 (.rpm)';
    case 'linux-arm64-rpm':
      return 'RHEL / Fedora ARM64 (.rpm)';
    case 'binary-darwin-arm64':
      return 'macOS Apple Silicon (arm64)';
    case 'binary-darwin-amd64':
      return 'macOS Intel (amd64)';
    case 'binary-windows-amd64':
      return 'Windows x64 (.exe)';
    case 'binary-windows-arm64':
      return 'Windows ARM64 (.exe)';
    case 'binary-linux-amd64':
      return 'Linux x64 (amd64)';
    case 'binary-linux-arm64':
      return 'Linux ARM64 (arm64)';
    default:
      return artifact.filename;
  }
}

function launchCustomProtocolUrl(url: string) {
  if (typeof document === 'undefined') return;
  const link = document.createElement('a');
  link.href = url;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

type MonitorCmdKey = 'usage' | 'once' | 'shellInit';

interface UsageMonitorLocaleCopy {
  title: string;
  subtitle: string;
  zeroExtraLoginTag: string;
  ideTitle: string;
  statusBarPreviewLabel: string;
  ideStatusBarLead: string;
  ideStatusBarBody: string;
  ideSidebarLead: string;
  ideSidebarBody: string;
  ideAlertsLead: string;
  ideAlertsBody: string;
  ideSharedProxyNote: string;
  cliTitle: string;
  cliCommands: Array<{ id: MonitorCmdKey; label: string; cmd: string }>;
  cliFootnote: string;
}

const USAGE_MONITOR_COPY: Record<'en' | 'th', UsageMonitorLocaleCopy> = {
  en: {
    title: 'Monitor Usage in IDE & Terminal',
    subtitle:
      'Track live spend, token breakdown, and remaining budget headroom right where you code — reusing your existing workstation sign-in.',
    zeroExtraLoginTag: 'ZERO EXTRA LOGIN',
    ideTitle: 'Antigravity IDE / VS Code',
    statusBarPreviewLabel: 'Live Status Bar',
    ideStatusBarLead: 'Live bottom Status Bar meter',
    ideStatusBarBody:
      'Shows spend, cap, and active burst speed with hover quota bars and detailed, compact, or minimal density.',
    ideSidebarLead: 'Antigravity Usage sidebar panel',
    ideSidebarBody:
      'Built-in Activity Bar view with Today / Month / 14d totals, token anatomy, limits & reset countdown, and recent calls.',
    ideAlertsLead: '70 / 85 / 90 / 100% threshold alerts',
    ideAlertsBody:
      'One-time notifications per billing cycle before 90% auto-downgrade or 100% hard stop.',
    ideSharedProxyNote:
      'Shares the local 127.0.0.1:8787 proxy with the standalone agy-connect daemon with zero duplicate polling.',
    cliTitle: 'Terminal & AGY CLI',
    cliCommands: [
      {
        id: 'usage',
        label: 'Interactive terminal dashboard (Today / Month / 14d)',
        cmd: 'agy-connect usage',
      },
      {
        id: 'once',
        label: 'Quick non-interactive snapshot',
        cmd: 'agy-connect usage --once',
      },
      {
        id: 'shellInit',
        label: 'Optional agy CLI wrapper with post-command usage footer',
        cmd: 'eval "$(agy-connect shell-init zsh)"',
      },
    ],
    cliFootnote:
      'Also supports --json, --prompt (for shell prompts), bash / powershell shell-init, and AGY_USAGE_FOOTER=0 to mute the footer.',
  },
  th: {
    title: 'ติดตามการใช้งานใน IDE และเทอร์มินัล',
    subtitle:
      'ดูยอดค่าใช้จ่าย สัดส่วนโทเค็น และวงเงินคงเหลือแบบเรียลไทม์จาก IDE หรือเทอร์มินัล โดยใช้การเชื่อมต่อเดิมของเครื่องโดยไม่ต้องเข้าสู่ระบบซ้ำ',
    zeroExtraLoginTag: 'ไม่ต้องเข้าสู่ระบบซ้ำ',
    ideTitle: 'Antigravity IDE / VS Code',
    statusBarPreviewLabel: 'แถบสถานะแบบเรียลไทม์',
    ideStatusBarLead: 'มาตรวัดที่แถบสถานะด้านล่าง',
    ideStatusBarBody:
      'แสดงยอดใช้จ่าย วงเงิน และความเร็วโทเค็น พร้อมแถบโควต้าเมื่อชี้เมาส์ และเลือกรูปแบบ detailed, compact หรือ minimal ได้',
    ideSidebarLead: 'แถบข้าง Antigravity Usage ในตัว',
    ideSidebarBody:
      'เปิดจาก Activity Bar เพื่อดูสรุป Today / Month / 14d สัดส่วนโทเค็น วงเงินพร้อมเวลานับถอยหลังรีเซ็ต และรายการคำขอล่าสุด',
    ideAlertsLead: 'แจ้งเตือนระดับ 70 / 85 / 90 / 100%',
    ideAlertsBody:
      'แจ้งเตือนครั้งเดียวต่อรอบบิลก่อนถึงระดับลดรุ่นโมเดลอัตโนมัติ (90%) หรือหยุดคำขอเมื่อเต็มวงเงิน (100%)',
    ideSharedProxyNote:
      'แชร์พร็อกซีเครื่อง 127.0.0.1:8787 ร่วมกับ agy-connect CLI โดยไม่ดึงข้อมูลซ้ำซ้อน',
    cliTitle: 'เทอร์มินัลและ AGY CLI',
    cliCommands: [
      {
        id: 'usage',
        label: 'แดชบอร์ดติดตามการใช้งานแบบโต้ตอบ (Today / Month / 14d)',
        cmd: 'agy-connect usage',
      },
      {
        id: 'once',
        label: 'สรุปยอดใช้งานแบบรวดเร็วในบรรทัดคำสั่ง',
        cmd: 'agy-connect usage --once',
      },
      {
        id: 'shellInit',
        label: 'ตัวครอบคำสั่ง agy แบบสมัครใจ พร้อมสรุปยอดท้ายคำสั่ง',
        cmd: 'eval "$(agy-connect shell-init zsh)"',
      },
    ],
    cliFootnote:
      'รองรับ --json, --prompt (สำหรับแสดงในพรอมต์เชลล์), shell-init สำหรับ bash / powershell และตั้ง AGY_USAGE_FOOTER=0 เพื่อปิดสรุปท้ายคำสั่งได้',
  },
};

const RECENT_REQUESTS_COPY: Record<
  'en' | 'th',
  {
    title: string;
    subtitle: string;
    emptyTitle: string;
    emptyDescription: string;
    colTime: string;
    colModel: string;
    colTokens: string;
    colCost: string;
    colLatency: string;
    colTrace: string;
    downgradedPill: string;
    blockedPill: string;
  }
> = {
  en: {
    title: 'Recent Requests & Model Activity',
    subtitle: 'Latest inference calls routed through your workspace gateway with live token, cost, and speed telemetry.',
    emptyTitle: 'No recent requests recorded yet',
    emptyDescription:
      'Once you send prompts from Antigravity IDE, CLI, or JetBrains, your recent model calls, token counts, costs, and trace IDs will appear here.',
    colTime: 'Time',
    colModel: 'Requested → Served Model',
    colTokens: 'Tokens (In / Out / Cached)',
    colCost: 'Cost',
    colLatency: 'Latency / Speed',
    colTrace: 'Trace ID',
    downgradedPill: 'Downgraded',
    blockedPill: 'Blocked',
  },
  th: {
    title: 'คำขอล่าสุดและกิจกรรมโมเดล',
    subtitle: 'ประวัติการเรียกใช้งานโมเดลล่าสุดผ่านเกตเวย์ พร้อมโทเค็น ค่าใช้จ่าย ความเร็ว และ Trace ID',
    emptyTitle: 'ยังไม่มีคำขอล่าสุดในระบบ',
    emptyDescription:
      'เมื่อเริ่มใช้งานผ่าน Antigravity IDE, CLI หรือ JetBrains รายการคำขอ โทเค็น ค่าใช้จ่าย และรหัส Trace จะปรากฏที่นี่โดยอัตโนมัติ',
    colTime: 'เวลา',
    colModel: 'โมเดลที่ร้องขอ → ที่ให้บริการ',
    colTokens: 'โทเค็น (In / Out / Cached)',
    colCost: 'ค่าใช้จ่าย',
    colLatency: 'เวลาตอบสนอง / ความเร็ว',
    colTrace: 'Trace ID',
    downgradedPill: 'ลดรุ่นอัตโนมัติ',
    blockedPill: 'ถูกบล็อก',
  },
};

interface FlattenedUser {
  user: UserNode;
  team: PortalScopeSummary & { teamId: string; managerEmail?: string; expiresAt?: string | null };
  bu: PortalScopeSummary & { buId: string };
  org: PortalScopeSummary & { orgId: string };
}

interface AdminPreviewUserPickerProps {
  selectedUserId: string;
  selectedDisplayName: string;
  selectedEmail: string;
  excludeOrgAdmins: boolean;
  initialUsers: PaginatedUsersResponse['items'];
  onSelect: (user: PaginatedUsersResponse['items'][number]) => void;
}

/**
 * Calm, scalable async combobox for 1,000+ user orgs in Admin Preview mode.
 * Queries GET /api/v1/users?q=...&userStatus=active&page=1&pageSize=20 with 250ms debounce.
 */
function AdminPreviewUserPicker({
  selectedUserId,
  selectedDisplayName,
  selectedEmail,
  excludeOrgAdmins,
  initialUsers,
  onSelect,
}: AdminPreviewUserPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PaginatedUsersResponse['items']>(initialUsers);
  const [total, setTotal] = useState<number>(initialUsers.length);
  const [searching, setSearching] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open && !query) {
      setResults(initialUsers);
    }
  }, [initialUsers, open, query]);

  useEffect(() => {
    if (!open) return;
    const focusTimer = window.setTimeout(() => inputRef.current?.focus(), 20);
    const onMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setSearching(true);
    const timer = window.setTimeout(() => {
      getPaginatedUsers(
        {
          q: query.trim() || undefined,
          userStatus: 'active',
          page: 1,
          pageSize: 20,
          sortBy: 'spend_desc',
        },
        { signal: controller.signal },
      )
        .then((res) => {
          if (controller.signal.aborted) return;
          const items = excludeOrgAdmins
            ? res.items.filter((item) => item.role !== 'org_admin')
            : res.items;
          setResults(items);
          setTotal(excludeOrgAdmins ? items.length : res.total);
        })
        .catch(() => {
          if (!controller.signal.aborted) setResults([]);
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, 250);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, query, excludeOrgAdmins]);

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        id="admin-portal-preview-select"
        data-testid="admin-portal-preview-select"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="Preview portal as developer"
        onClick={() => setOpen((v) => !v)}
        className="flex h-8 w-80 max-w-[82vw] items-center justify-between gap-2 rounded-lg border border-line bg-card px-2.5 text-left text-xs text-ink shadow-2xs transition-colors hover:border-line-strong focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 sm:w-[340px]"
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
          <span className="max-w-[140px] shrink-0 truncate font-medium text-ink">
            {selectedDisplayName}
          </span>
          <span className="hidden min-w-0 flex-1 truncate font-mono-tabular text-[11px] text-muted sm:inline">
            ({selectedEmail})
          </span>
        </span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="Search engineers to preview"
          data-testid="admin-portal-preview-popover"
          className="absolute right-0 top-full z-40 mt-1.5 w-[340px] max-w-[92vw] rounded-xl border border-line bg-card p-2.5 shadow-[var(--shadow-popover)]"
        >
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-muted"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <input
              ref={inputRef}
              type="text"
              data-testid="admin-portal-preview-search"
              aria-label="Search engineers by name or email"
              placeholder="Search engineers by name or email…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="w-full rounded-lg border border-line bg-paper py-1.5 pr-7 pl-8 text-xs text-ink placeholder:text-muted focus:border-plot focus:bg-card focus:outline-none"
            />
            {query ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setQuery('')}
                className="absolute top-2 right-2 text-muted hover:text-ink"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <div role="listbox" aria-label="Active engineers" className="mt-2 max-h-64 overflow-y-auto">
            {searching ? (
              <div className="flex items-center justify-center gap-2 py-6 text-xs text-muted">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-plot" aria-hidden="true" />
                <span>Searching engineers…</span>
              </div>
            ) : results.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted">No matching active engineers</p>
            ) : (
              <ul className="space-y-0.5">
                {results.map((item) => {
                  const isSelected = item.userId === selectedUserId;
                  return (
                    <li key={item.userId}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-testid={`admin-preview-option-${item.userId}`}
                        onClick={() => {
                          onSelect(item);
                          setOpen(false);
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                          isSelected ? 'bg-accent-subtle text-ink' : 'hover:bg-well/70'
                        }`}
                      >
                        <div className="min-w-0">
                          <p className="truncate text-xs font-medium text-ink">
                            {item.displayName}
                          </p>
                          <p className="truncate font-mono-tabular text-[11px] text-muted">
                            {item.email} · {item.teamName}
                          </p>
                        </div>
                        {isSelected ? (
                          <Check className="h-3.5 w-3.5 shrink-0 text-plot" strokeWidth={2} />
                        ) : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {!searching && total > results.length ? (
            <p className="mt-1.5 border-t border-line px-2 pt-1.5 text-[11px] text-muted">
              Showing {results.length} of {total.toLocaleString('en-US')} active engineers — type to
              narrow
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

interface DeveloperPortalPageProps {
  capabilities?: OpsCapabilities | null;
  initialWhoAmI?: PortalWhoAmIResponse | null;
  onEnrolled?: () => Promise<void> | void;
}

export function DeveloperPortalPage({
  capabilities,
  initialWhoAmI,
  onEnrolled,
}: DeveloperPortalPageProps) {
  const { pushToast } = useToast();
  const { locale, setLocale, copy } = usePortalLocale();
  const tp = copy.portal;

  const [demoUsers, setDemoUsers] = useState<PaginatedUsersResponse['items']>([]);
  const [adminPreviewUsers, setAdminPreviewUsers] = useState<PaginatedUsersResponse['items']>([]);
  const [isAdminPreview, setIsAdminPreview] = useState(false);
  const [portalMe, setPortalMe] = useState<PortalMeResponse | null>(null);
  const [setupManifest, setSetupManifest] = useState<SetupManifestResponse | null>(null);
  const [whoami, setWhoami] = useState<PortalWhoAmIResponse | null>(initialWhoAmI ?? null);
  const [publicTeams, setPublicTeams] = useState<PublicTeamOption[]>([]);
  const [enrollTeamId, setEnrollTeamId] = useState(initialWhoAmI?.defaultTeamId ?? '');
  const [enrolling, setEnrolling] = useState(false);
  const [downloadingMdm, setDownloadingMdm] = useState(false);
  const [downloadingPhase2Mdm, setDownloadingPhase2Mdm] = useState(false);
  const [userKeys, setUserKeys] = useState<IssuedKey[]>([]);
  const [myUsage, setMyUsage] = useState<TokenUsageAnalyticsResponse | null>(null);
  const [selectedUserId, setSelectedUserId] = useState(
    initialWhoAmI?.user?.userId && !initialWhoAmI.user.userId.startsWith('sa:')
      ? initialWhoAmI.user.userId
      : '',
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Returning-user Connect Card collapse state (null = auto: collapsed if >=1 active device)
  const [connectExpandedOverride, setConnectExpandedOverride] = useState<boolean | null>(null);

  // Zero-Terminal Citizen & Developer Connect state
  const [activeConnectChannel, setActiveConnectChannel] = useState<PrimaryDistributionChannel>(
    capabilities?.primaryDistributionChannel ?? 'ide_extension',
  );
  const [userSelectedChannel, setUserSelectedChannel] = useState(false);
  const [desktopOs, setDesktopOs] = useState<DesktopOsTab>(() => detectClientOs());
  const [shellOs, setShellOs] = useState<ShellScriptOsTab>(() =>
    detectClientOs() === 'windows' ? 'windows' : 'unix',
  );
  const [bootstrappingTarget, setBootstrappingTarget] = useState<'ide' | 'desktop' | null>(null);
  const [selfBootstrap, setSelfBootstrap] = useState<{
    target: 'ide' | 'desktop';
    data: SelfBootstrapResponse;
  } | null>(null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [copiedBootstrapCode, setCopiedBootstrapCode] = useState(false);
  const [copiedDeepLink, setCopiedDeepLink] = useState(false);
  const [copiedDesktopCli, setCopiedDesktopCli] = useState(false);
  const [copiedBinarySteps, setCopiedBinarySteps] = useState(false);
  const [copiedShaId, setCopiedShaId] = useState<string | null>(null);
  const [copiedJetBrainsCmd, setCopiedJetBrainsCmd] = useState(false);
  const [copiedShellCmd, setCopiedShellCmd] = useState<'install' | 'uninstall' | null>(null);
  const [revertOpen, setRevertOpen] = useState(false);
  const [copiedRevertKey, setCopiedRevertKey] = useState<string | null>(null);
  const [copiedMonitorCmd, setCopiedMonitorCmd] = useState<MonitorCmdKey | null>(null);

  // Advanced / Legacy Access (single collapsed disclosure — hidden if gov citizen or Phase 1 closed)
  const [advancedLegacyOpen, setAdvancedLegacyOpen] = useState(false);
  const [keyAlias, setKeyAlias] = useState('macbook-pro-antigravity');
  const [durationDays, setDurationDays] = useState('30');
  const [issuingKey, setIssuingKey] = useState(false);
  const [issuedResult, setIssuedResult] = useState<IssueKeyResponse | null>(null);
  const [setupOs, setSetupOs] = useState<SetupOsTab>('unix');
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [exchanging, setExchanging] = useState(false);
  const [brokerResult, setBrokerResult] = useState<TokenExchangeResponse | null>(null);
  const [copiedBroker, setCopiedBroker] = useState(false);
  const [copiedHelperCmd, setCopiedHelperCmd] = useState(false);

  // Request Top-Up Drawer
  const [topUpTarget, setTopUpTarget] = useState<TopUpDrawerTarget | null>(null);

  const isDemoSeed = capabilities?.seedMode === 'demo';

  const loadHierarchy = useCallback(
    async (silent = false, forceSelectUserId?: string) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const [who, teamsList, manifest] = await Promise.all([
          getPortalWhoAmI().catch(() => null),
          getAuthTeams().catch(() => []),
          getSetupManifest().catch(() => null),
        ]);
        if (manifest) {
          setSetupManifest(manifest);
        }
        if (who) {
          setWhoami(who);
          if (who.defaultTeamId) {
            setEnrollTeamId((prev) => prev || who.defaultTeamId || '');
          }
        }
        if (teamsList.length > 0) {
          setPublicTeams(teamsList);
          setEnrollTeamId((prev) => prev || teamsList[0].teamId);
        }

        const isUnenrolledIap = Boolean(who?.authenticated && who.authSource === 'iap' && !who.user);
        if (isUnenrolledIap) {
          setDemoUsers([]);
          setAdminPreviewUsers([]);
          setIsAdminPreview(false);
          setPortalMe(null);
          return;
        }

        const isAdminPrincipal = Boolean(
          who?.authenticated &&
            (who.user?.role === 'org_admin' || who.user?.role === 'bu_admin'),
        );
        const isBuAdmin = who?.user?.role === 'bu_admin';
        const isSyntheticSaPrincipal = Boolean(who?.user?.userId?.startsWith('sa:'));
        const targetUserId = forceSelectUserId || who?.user?.userId;
        const isSyntheticSaTarget = Boolean(targetUserId && targetUserId.startsWith('sa:'));

        const loadAdminPreviewFallback = async (preferredUserId?: string) => {
          const usersPage = await getPaginatedUsers({
            userStatus: 'active',
            page: 1,
            pageSize: 20,
            sortBy: 'spend_desc',
          }).catch(() => null);
          const rawItems = usersPage?.items ?? [];
          const candidates = isBuAdmin
            ? rawItems.filter((item) => item.role !== 'org_admin')
            : rawItems;
          setDemoUsers([]);
          setAdminPreviewUsers(candidates);
          setIsAdminPreview(true);
          if (candidates.length === 0) {
            setPortalMe(null);
            setUserKeys([]);
            setSelectedUserId('');
            return;
          }
          const chosen =
            (preferredUserId && !preferredUserId.startsWith('sa:')
              ? candidates.find((c) => c.userId === preferredUserId)
              : undefined) ?? candidates[0];
          const previewMe = await getPortalMe(chosen.userId);
          setPortalMe(previewMe);
          setUserKeys(previewMe.keys ?? []);
          setSelectedUserId(previewMe.user.userId);
        };

        // Never fire a failing GET /api/v1/portal/me?userId=sa:... for synthetic IAP service accounts
        if (isAdminPrincipal && (isSyntheticSaPrincipal || isSyntheticSaTarget)) {
          await loadAdminPreviewFallback(forceSelectUserId);
          return;
        }

        const canLoadDemoList = isDemoSeed && who?.user?.role !== 'developer';
        if (canLoadDemoList) {
          const [usersPage, me] = await Promise.all([
            getPaginatedUsers({ page: 1, pageSize: 25, sortBy: 'spend_desc' }).catch(() => null),
            getPortalMe(isSyntheticSaTarget ? undefined : targetUserId).catch(() => null),
          ]);
          const items = usersPage?.items ?? [];
          if (!me && isAdminPrincipal) {
            await loadAdminPreviewFallback(forceSelectUserId);
            return;
          }
          if (isAdminPrincipal) {
            const candidates = isBuAdmin
              ? items.filter((item) => item.role !== 'org_admin')
              : items;
            setDemoUsers([]);
            setAdminPreviewUsers(candidates);
            setIsAdminPreview(true);
          } else {
            setAdminPreviewUsers([]);
            setIsAdminPreview(false);
            setDemoUsers(items);
          }
          setPortalMe(me);
          if (me) setUserKeys(me.keys ?? []);
          setSelectedUserId((prev) => {
            if (forceSelectUserId) return forceSelectUserId;
            if (who?.authenticated && who.user && !who.user.userId.startsWith('sa:') && !prev) {
              return who.user.userId;
            }
            if (prev && !prev.startsWith('sa:')) return prev;
            return me?.user.userId ?? items[0]?.userId ?? '';
          });
        } else {
          try {
            const [me, previewPage] = await Promise.all([
              getPortalMe(targetUserId),
              isAdminPrincipal
                ? getPaginatedUsers({
                    userStatus: 'active',
                    page: 1,
                    pageSize: 20,
                    sortBy: 'spend_desc',
                  }).catch(() => null)
                : Promise.resolve(null),
            ]);
            const previewItems = (previewPage?.items ?? []).filter(
              (item) => !isBuAdmin || item.role !== 'org_admin',
            );
            setDemoUsers([]);
            setAdminPreviewUsers(previewItems);
            setIsAdminPreview(isAdminPrincipal);
            setPortalMe(me);
            setUserKeys(me.keys ?? []);
            setSelectedUserId(me.user.userId);
          } catch (meErr) {
            const isProfileMissing =
              meErr instanceof ApiError &&
              (meErr.status === 404 ||
                meErr.code === 'NOT_FOUND' ||
                meErr.code === 'USER_NOT_FOUND' ||
                meErr.code === 'USER_NOT_ENROLLED');
            if (isAdminPrincipal && isProfileMissing) {
              await loadAdminPreviewFallback(forceSelectUserId);
            } else {
              throw meErr;
            }
          }
        }
      } catch (err) {
        if (
          err instanceof ApiError &&
          (err.code === 'USER_NOT_ENROLLED' ||
            err.code === 'USER_NOT_FOUND' ||
            err.code === 'NOT_FOUND' ||
            err.status === 404)
        ) {
          setDemoUsers([]);
          setPortalMe(null);
        } else {
          setError(err instanceof Error ? err.message : 'Failed to load Workspace');
        }
      } finally {
        setLoading(false);
      }
    },
    [isDemoSeed],
  );

  useEffect(() => {
    void loadHierarchy(false);
  }, [loadHierarchy]);

  const loadUserKeys = useCallback(async (uid: string) => {
    if (!uid || uid.startsWith('sa:')) return;
    try {
      const k = await getIssuedKeys(uid);
      setUserKeys(k);
    } catch {
      setUserKeys([]);
    }
  }, []);

  useEffect(() => {
    if (!selectedUserId || selectedUserId.startsWith('sa:')) return;
    if (portalMe && portalMe.user.userId === selectedUserId) return;
    let cancelled = false;
    setIssuedResult(null);
    setBrokerResult(null);
    if (portalMe && portalMe.user.userId !== selectedUserId) {
      void getPortalMe(selectedUserId)
        .then((me) => {
          if (cancelled) return;
          setPortalMe(me);
          setUserKeys(me.keys ?? []);
        })
        .catch(() => {
          if (!cancelled) void loadUserKeys(selectedUserId);
        });
    } else {
      void loadUserKeys(selectedUserId);
    }
    return () => {
      cancelled = true;
    };
  }, [selectedUserId, loadUserKeys, portalMe]);

  const availableTeams = useMemo<Array<{ teamId: string; teamName: string; buName: string }>>(
    () => publicTeams.map((t) => ({ teamId: t.teamId, teamName: t.name, buName: t.buName })),
    [publicTeams],
  );

  const currentCtx = useMemo<FlattenedUser | null>(() => {
    if (!portalMe) return null;
    return {
      user: portalMe.user,
      team: portalMe.team,
      bu: portalMe.bu,
      org: portalMe.org,
    };
  }, [portalMe]);

  const resolvedHostedCloudIdeUrl = (
    setupManifest?.hostedCloudIdeUrl ??
    portalMe?.hostedCloudIdeUrl ??
    capabilities?.hostedCloudIdeUrl ??
    ''
  ).trim();

  const resolvedChannelFlags = useMemo(
    () => ({
      ideExtension:
        setupManifest?.channels.ideExtension ??
        portalMe?.distIdeExtensionEnabled ??
        capabilities?.distIdeExtensionEnabled ??
        true,
      desktopInstaller:
        setupManifest?.channels.desktopInstaller ??
        portalMe?.distDesktopInstallerEnabled ??
        capabilities?.distDesktopInstallerEnabled ??
        true,
      browserWorkspace:
        (setupManifest?.channels.browserWorkspace ??
          portalMe?.distBrowserWorkspaceEnabled ??
          capabilities?.distBrowserWorkspaceEnabled ??
          false) && Boolean(resolvedHostedCloudIdeUrl),
      pipeToShell:
        setupManifest?.channels.pipeToShell ??
        portalMe?.allowPipeToShellInstallers ??
        capabilities?.allowPipeToShellInstallers ??
        false,
    }),
    [setupManifest, portalMe, capabilities, resolvedHostedCloudIdeUrl],
  );

  const resolvedPrimaryChannel: PrimaryDistributionChannel =
    setupManifest?.primaryDistributionChannel ??
    portalMe?.primaryDistributionChannel ??
    capabilities?.primaryDistributionChannel ??
    'ide_extension';

  const enabledConnectChannels = useMemo<PrimaryDistributionChannel[]>(() => {
    const out: PrimaryDistributionChannel[] = [];
    if (resolvedChannelFlags.ideExtension) out.push('ide_extension');
    if (resolvedChannelFlags.desktopInstaller) out.push('desktop_installer');
    if (resolvedChannelFlags.browserWorkspace) out.push('browser_workspace');
    if (resolvedChannelFlags.pipeToShell) out.push('pipe_to_shell');
    return out;
  }, [resolvedChannelFlags]);

  useEffect(() => {
    if (enabledConnectChannels.length === 0) return;
    const preferred = enabledConnectChannels.includes(resolvedPrimaryChannel)
      ? resolvedPrimaryChannel
      : enabledConnectChannels[0];
    if (!userSelectedChannel || !enabledConnectChannels.includes(activeConnectChannel)) {
      setActiveConnectChannel(preferred);
    }
  }, [
    enabledConnectChannels,
    resolvedPrimaryChannel,
    activeConnectChannel,
    userSelectedChannel,
  ]);

  const currentUserId = currentCtx?.user.userId ?? '';

  // EUX-10: Scope-aware deep-link from HTTP 429 error messages & broker topUpUrl:
  // Supports both `/?mode=portal&action=topup&scope=...` AND legacy `#topup` URL hash.
  useEffect(() => {
    if (!currentCtx) return;

    const openTopUpFromUrl = () => {
      const params = new URLSearchParams(window.location.search);
      const rawHash = (window.location.hash || '').replace(/^#\/?/, '').trim();
      const [hashPath, hashQuery] = rawHash.split('?');
      const hashParams = new URLSearchParams(hashQuery ?? '');
      const hasActionParam = params.get('action')?.toLowerCase() === 'topup';
      const hasTopupHash = hashPath.toLowerCase() === 'topup';
      if (!hasActionParam && !hasTopupHash) return;

      const rawScope = (params.get('scope') || hashParams.get('scope') || '')
        .trim()
        .toLowerCase();
      const scopes: TopUpScopeOption[] = [
        {
          scopeType: 'user',
          scopeId: currentCtx.user.userId,
          scopeName: currentCtx.user.displayName || currentCtx.user.email,
          monthlySpendUsd: currentCtx.user.monthlySpendUsd,
          effectiveLimitUsd: currentCtx.user.effectiveLimitUsd,
          monthlyUncapped: Boolean(
            currentCtx.user.monthlyUncapped ?? currentCtx.user.policy?.monthlyUncapped,
          ),
          activeTopupUsd: currentCtx.user.activeTopupUsd ?? 0,
          status: currentCtx.user.effectiveStatus ?? currentCtx.user.status,
        },
        {
          scopeType: 'team',
          scopeId: currentCtx.team.teamId,
          scopeName: currentCtx.team.name,
          monthlySpendUsd: currentCtx.team.monthlySpendUsd,
          effectiveLimitUsd: currentCtx.team.effectiveLimitUsd,
          monthlyUncapped: Boolean(currentCtx.team.monthlyUncapped),
          status: currentCtx.team.status,
        },
        {
          scopeType: 'bu',
          scopeId: currentCtx.bu.buId,
          scopeName: currentCtx.bu.name,
          monthlySpendUsd: currentCtx.bu.monthlySpendUsd,
          effectiveLimitUsd: currentCtx.bu.effectiveLimitUsd,
          monthlyUncapped: Boolean(currentCtx.bu.monthlyUncapped),
          status: currentCtx.bu.status,
        },
      ];
      if (rawScope === 'team' || rawScope === 'team_monthly') {
        setTopUpTarget({
          mode: 'request',
          scopeType: 'team',
          scopeId: currentCtx.team.teamId,
          scopeName: currentCtx.team.name,
          requesterUserId: currentCtx.user.userId,
          availableScopes: scopes,
        });
      } else if (
        rawScope === 'bu' ||
        rawScope === 'bu_monthly' ||
        rawScope === 'org' ||
        rawScope === 'org_monthly'
      ) {
        setTopUpTarget({
          mode: 'request',
          scopeType: 'bu',
          scopeId: currentCtx.bu.buId,
          scopeName: currentCtx.bu.name,
          requesterUserId: currentCtx.user.userId,
          availableScopes: scopes,
        });
      } else {
        setTopUpTarget({
          mode: 'request',
          scopeType: 'user',
          scopeId: currentCtx.user.userId,
          scopeName: currentCtx.user.displayName,
          requesterUserId: currentCtx.user.userId,
          availableScopes: scopes,
        });
      }
      if (hasActionParam) {
        params.delete('action');
        params.delete('scope');
      }
      const nextHash = hasTopupHash ? '' : window.location.hash;
      const nextUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}${nextHash}`;
      window.history.replaceState({}, '', nextUrl);
    };

    openTopUpFromUrl();
    window.addEventListener('hashchange', openTopUpFromUrl);
    return () => window.removeEventListener('hashchange', openTopUpFromUrl);
  }, [currentCtx]);

  useEffect(() => {
    if (!currentUserId) {
      setMyUsage(null);
      return;
    }
    let cancelled = false;
    void getUsageAnalytics({ scopeType: 'user', scopeId: currentUserId, range: 'mtd' })
      .then((res) => {
        if (!cancelled) setMyUsage(res);
      })
      .catch(() => {
        if (!cancelled) setMyUsage(null);
      });
    return () => {
      cancelled = true;
    };
  }, [currentUserId]);

  const portalDisplayCurrency: DisplayCurrency =
    portalMe?.displayCurrency ?? capabilities?.displayCurrency ?? 'USD';
  const portalExchangeRate: number =
    typeof portalMe?.exchangeRateToUsd === 'number' &&
    Number.isFinite(portalMe.exchangeRateToUsd) &&
    portalMe.exchangeRateToUsd > 0
      ? portalMe.exchangeRateToUsd
      : typeof capabilities?.exchangeRateToUsd === 'number' &&
          Number.isFinite(capabilities.exchangeRateToUsd) &&
          capabilities.exchangeRateToUsd > 0
        ? capabilities.exchangeRateToUsd
        : 1;
  const isPortalUsd = portalDisplayCurrency === 'USD';
  const fmtPortalMoney = (usd: number | null | undefined, decimals?: number) =>
    formatDisplayCurrency(usd, {
      currency: portalDisplayCurrency,
      rate: portalExchangeRate,
      decimals,
    });

  const deploymentProfile =
    setupManifest?.deploymentProfile ??
    portalMe?.deploymentProfile ??
    capabilities?.deploymentProfile ??
    'enterprise';
  const isGovCitizenProfile = deploymentProfile === 'government_citizen';
  const allowPhase1KeyMinting =
    (portalMe?.allowPhase1StaticKeys ?? capabilities?.allowPhase1StaticKeys ?? true) &&
    !isGovCitizenProfile;

  async function handleSelfEnroll() {
    setEnrolling(true);
    try {
      const targetTeamId = enrollTeamId || whoami?.defaultTeamId || availableTeams[0]?.teamId;
      const res = await selfEnrollDeveloper({
        ...(targetTeamId ? { teamId: targetTeamId } : {}),
      });
      await onEnrolled?.();
      await loadHierarchy(true, res.user.userId);
      await loadUserKeys(res.user.userId);

      // Build accurate quota summary directly from returned policy (never hardcode $100/$25 or key minting)
      const quotaParts: string[] = [];
      if (res.policy) {
        if (res.policy.monthlyUncapped) {
          quotaParts.push(copy.common.uncapped);
        } else {
          quotaParts.push(`${fmtPortalMoney(res.policy.monthlyUsdLimit, 0)}/mo`);
        }
        if (res.policy.dailyUsdLimit !== null && res.policy.dailyUsdLimit !== undefined) {
          quotaParts.push(`${fmtPortalMoney(res.policy.dailyUsdLimit, 0)}/day`);
        }
      }
      const quotaDetail = quotaParts.length > 0 ? ` (${quotaParts.join(' · ')})` : '';
      const nextStepCopy = allowPhase1KeyMinting
        ? tp.toastEnrolledKeysSuffix
        : tp.toastEnrolledConnectSuffix;

      pushToast({
        variant: 'success',
        title: res.created ? tp.toastEnrolledTitle : tp.toastAlreadyEnrolledTitle,
        description: res.created
          ? `${res.user.email}${quotaDetail}. ${nextStepCopy}`
          : res.user.email,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Self-enrollment failed',
        description: err instanceof Error ? err.message : 'Unable to enroll account',
      });
    } finally {
      setEnrolling(false);
    }
  }

  async function handleDownloadMdmConfig(phase: 'phase1' | 'phase2' = 'phase1') {
    if (phase === 'phase1') setDownloadingMdm(true);
    else setDownloadingPhase2Mdm(true);
    try {
      const cfg = await getMdmConfig(phase);
      const blob = new Blob([`${JSON.stringify(cfg, null, 2)}\n`], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = phase === 'phase1' ? 'admin_settings.json' : 'admin_settings.phase2.json';
      a.click();
      URL.revokeObjectURL(url);
      pushToast({
        variant: 'success',
        title: `Downloaded ${a.download}`,
        description: 'Configuration fetched live from Control Plane.',
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Download failed',
        description:
          err instanceof Error ? err.message : `Unable to fetch /api/v1/ops/mdm-config/${phase}`,
      });
    } finally {
      if (phase === 'phase1') setDownloadingMdm(false);
      else setDownloadingPhase2Mdm(false);
    }
  }

  async function handleGeneratePhase1Key(e: React.FormEvent) {
    e.preventDefault();
    if (!currentCtx) return;
    setIssuingKey(true);
    try {
      const res = await issuePersonalKey({
        userId: currentCtx.user.userId,
        alias: keyAlias.trim() || 'antigravity-dev-key',
        durationDays: Math.max(1, Math.min(90, Math.round(Number(durationDays) || 30))),
      });
      setIssuedResult(res);
      pushToast({
        variant: 'success',
        title: `Issued ${durationDays}-day virtual key`,
        description: `Bound to ${res.hierarchy.buId} / ${res.hierarchy.teamId}. Copy now — shown once.`,
      });
      await loadUserKeys(currentCtx.user.userId);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Key issuance failed',
        description: err instanceof Error ? err.message : 'Unable to generate virtual key',
      });
    } finally {
      setIssuingKey(false);
    }
  }

  async function handleTestPhase2Exchange() {
    if (!currentCtx) return;
    setExchanging(true);
    try {
      const demoPrefix =
        currentCtx.user.idpProvider === 'gcp_cloud_identity' ? 'gcp-demo' : 'entra-demo';
      const res = await exchangeOidcToken({
        userId: currentCtx.user.userId,
        email: currentCtx.user.email,
        idpProvider: currentCtx.user.idpProvider,
        oidcToken: `${demoPrefix}:${currentCtx.user.email}`,
      });
      setBrokerResult(res);
      pushToast({
        variant: 'success',
        title: 'Minted 4-hour memory-only ephemeral key',
        description: `TTL: ${Math.round(res.ttlSeconds / 3600)}h · Zero static key persisted to disk.`,
      });
      await loadUserKeys(currentCtx.user.userId);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'OIDC token exchange failed',
        description: err instanceof Error ? err.message : 'Unable to reach /api/v1/auth/exchange',
      });
    } finally {
      setExchanging(false);
    }
  }

  async function handleOneClickConnect(target: 'ide' | 'desktop', launchProtocol = true) {
    setBootstrappingTarget(target);
    setBootstrapError(null);
    try {
      const res = await createSelfBootstrap();
      setSelfBootstrap({ target, data: res });
      if (launchProtocol) {
        const deepLinkUrl =
          target === 'ide' ? res.deepLinks.antigravityIde : res.deepLinks.desktopApp;
        launchCustomProtocolUrl(deepLinkUrl);
      }
      pushToast({
        variant: 'success',
        title:
          target === 'ide'
            ? tp.btnConnectIde
            : launchProtocol
              ? tp.btnConnectDesktop
              : tp.btnGenerateCliLogin,
        description:
          locale === 'th'
            ? 'สร้างรหัสเชื่อมต่อใช้ครั้งเดียว (อายุ 5 นาที) เรียบร้อยแล้ว'
            : 'Minted a 5-minute single-use connection code. Fallback details are shown below.',
      });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Unable to generate one-click enrollment code';
      setBootstrapError(msg);
      pushToast({
        variant: 'error',
        title: 'Connection failed',
        description: msg,
      });
    } finally {
      setBootstrappingTarget(null);
    }
  }

  async function handleRevokeSingleKey(keyId: string) {
    if (!currentCtx) return;
    try {
      await revokePersonalKey(keyId);
      pushToast({
        variant: 'info',
        title: 'Personal virtual key revoked',
        description: 'Key invalidated immediately across gateway workers.',
      });
      await loadUserKeys(currentCtx.user.userId);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Revocation failed',
        description: err instanceof Error ? err.message : 'Unable to revoke key',
      });
    }
  }

  const showIapEnrollBanner = Boolean(
    whoami?.authenticated && whoami.authSource === 'iap' && !whoami.user && whoami.email,
  );

  if (loading && !portalMe && !showIapEnrollBanner) return <LoadingLedger rows={5} />;
  if (error && !portalMe && !showIapEnrollBanner) {
    return <ErrorBanner message={error} onRetry={() => void loadHierarchy(false)} />;
  }

  const iapEnrollBanner = showIapEnrollBanner ? (
    <section
      data-testid="iap-self-enroll-banner"
      className="ledger-surface flex flex-wrap items-center justify-between gap-4 border-accent-border bg-accent-subtle/60 p-4"
    >
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-accent-border bg-surface text-accent">
          <UserPlus className="h-4 w-4" />
        </span>
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <StatusTag label="Google IAP" tone="cobalt" />
            <span className="text-xs font-semibold tracking-wide text-ink-secondary uppercase">
              {tp.iapEnrollBadge}
            </span>
          </div>
          <p className="mt-1 text-sm font-medium text-ink-primary">
            {tp.iapEnrollTitlePrefix}{' '}
            <code className="font-mono-tabular font-semibold text-accent">{whoami?.email}</code> —{' '}
            {allowPhase1KeyMinting ? tp.iapEnrollDescWithKeys : tp.iapEnrollDescNoKeys}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        {availableTeams.length > 0 ? (
          <select
            id="portal-enroll-team-select"
            data-testid="portal-enroll-team-select"
            aria-label="Select team for self-enrollment"
            value={enrollTeamId || availableTeams[0].teamId}
            onChange={(e) => setEnrollTeamId(e.target.value)}
            className="ledger-input w-56 py-1.5 text-xs"
          >
            {availableTeams.map((t) => (
              <option key={t.teamId} value={t.teamId}>
                {t.teamName} ({t.buName})
              </option>
            ))}
          </select>
        ) : null}
        <button
          type="button"
          id="btn-self-enroll"
          data-testid="btn-self-enroll"
          disabled={enrolling}
          onClick={() => void handleSelfEnroll()}
          className="ledger-btn-primary py-2 text-xs"
        >
          <UserPlus className="h-3.5 w-3.5" />
          {enrolling ? tp.btnEnrolling : tp.btnEnrollAccount}
        </button>
      </div>
    </section>
  ) : null;

  if (!currentCtx) {
    return showIapEnrollBanner ? (
      <div className="space-y-6" data-testid="developer-portal-page">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-[22px] leading-8 font-semibold tracking-[-0.02em] text-ink">
            {tp.pageTitle}
          </h1>
          <PortalLocaleToggle locale={locale} onChange={setLocale} />
        </div>
        {iapEnrollBanner}
      </div>
    ) : (
      <div className="space-y-4" data-testid="developer-portal-page">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-[22px] leading-8 font-semibold tracking-[-0.02em] text-ink">
            {tp.pageTitle}
          </h1>
          <PortalLocaleToggle locale={locale} onChange={setLocale} />
        </div>
        <div className="preline-card" data-testid="portal-empty-state">
          <PrelineEmptyState
            title={isAdminPreview ? 'No developer profiles enrolled yet' : tp.noProfileTitle}
            description={
              isAdminPreview
                ? 'Run IdP Directory Sync or create a user in Budgets → People to preview the Developer Portal.'
                : tp.noProfileDesc
            }
          />
        </div>
      </div>
    );
  }

  const showDemoPersonaSelector = isDemoSeed && whoami?.user?.role !== 'developer';
  const gatewayUrl =
    setupManifest?.gatewayUrl ??
    portalMe?.gatewayPublicHost ??
    'https://agy-gateway.corp.internal';
  const controlPlaneUrl =
    setupManifest?.controlPlaneUrl ??
    portalMe?.controlPlaneHost ??
    (typeof window !== 'undefined' ? window.location.origin : 'https://ai-portal.corp.internal');
  const brokerPublicUrl =
    setupManifest?.brokerUrl ??
    portalMe?.brokerPublicUrl ??
    capabilities?.brokerPublicUrl ??
    `${controlPlaneUrl.replace(/\/+$/, '')}/api/v1/broker`;
  const normalizedControlPlaneUrl = controlPlaneUrl.replace(/\/+$/, '');
  const setupBaseUrl = (
    portalMe?.setupBaseUrl ??
    capabilities?.setupBaseUrl ??
    `${normalizedControlPlaneUrl}/api/v1/setup`
  ).replace(/\/+$/, '');
  const checksumsUrl = setupManifest?.checksumsUrl ?? `${setupBaseUrl}/checksums.txt`;
  const zeroExposureEnabled =
    portalMe?.zeroExposureBrokerEnabled ?? capabilities?.zeroExposureBrokerEnabled ?? true;
  const maxDevicesPerUser =
    portalMe?.maxDevicesPerUser ?? capabilities?.maxDevicesPerUser ?? 2;

  const enrolledDevices = portalMe?.enrolledDevices ?? [];
  const activeEnrolledDevices = enrolledDevices.filter((d) => d.status === 'active');
  const hasActiveDevices = activeEnrolledDevices.length > 0;
  const isConnectCardExpanded =
    connectExpandedOverride !== null ? connectExpandedOverride : !hasActiveDevices;

  // Quota & grant metadata (R12 uncapped handling + reset timezone + active top-up expiry)
  const userMonthlyUncapped = Boolean(
    currentCtx.user.monthlyUncapped ?? currentCtx.user.policy?.monthlyUncapped,
  );
  const teamMonthlyUncapped = Boolean(currentCtx.team.monthlyUncapped);
  const buMonthlyUncapped = Boolean(currentCtx.bu.monthlyUncapped);
  const resetInfo = formatNextMonthlyResetDate(
    // Budgets reset in the organization's time zone, whatever an older personal policy says.
    myUsage?.timezone || currentCtx.user.policy?.resetTimezone || 'UTC',
    locale,
    capabilities?.billingCycleStartDay,
  );
  const activeTopupUsd = currentCtx.user.activeTopupUsd ?? 0;
  const topupExpiresAt =
    currentCtx.user.topupExpiresAt ??
    currentCtx.user.policy?.tempTopupExpiresAt ??
    currentCtx.user.policy?.activeTopupGrants?.[0]?.expiresAt ??
    null;

  const availableTopUpScopes: TopUpScopeOption[] = [
    {
      scopeType: 'user',
      scopeId: currentCtx.user.userId,
      scopeName: currentCtx.user.displayName || currentCtx.user.email,
      monthlySpendUsd: currentCtx.user.monthlySpendUsd,
      effectiveLimitUsd: currentCtx.user.effectiveLimitUsd,
      monthlyUncapped: userMonthlyUncapped,
      activeTopupUsd,
      status: currentCtx.user.effectiveStatus ?? currentCtx.user.status,
    },
    {
      scopeType: 'team',
      scopeId: currentCtx.team.teamId,
      scopeName: currentCtx.team.name,
      monthlySpendUsd: currentCtx.team.monthlySpendUsd,
      effectiveLimitUsd: currentCtx.team.effectiveLimitUsd,
      monthlyUncapped: teamMonthlyUncapped,
      status: currentCtx.team.status,
    },
    {
      scopeType: 'bu',
      scopeId: currentCtx.bu.buId,
      scopeName: currentCtx.bu.name,
      monthlySpendUsd: currentCtx.bu.monthlySpendUsd,
      effectiveLimitUsd: currentCtx.bu.effectiveLimitUsd,
      monthlyUncapped: buMonthlyUncapped,
      status: currentCtx.bu.status,
    },
  ];

  // Scope-aware default top-up button target (EUX-10)
  const defaultTopUpTarget: TopUpDrawerTarget = (() => {
    const lim = currentCtx.user.limitingScope;
    if (
      lim === 'team_monthly' ||
      ((currentCtx.team.status === 'blocked' || currentCtx.team.status === 'downgraded') &&
        currentCtx.user.status === 'healthy')
    ) {
      return {
        mode: 'request',
        scopeType: 'team',
        scopeId: currentCtx.team.teamId,
        scopeName: currentCtx.team.name,
        requesterUserId: currentCtx.user.userId,
        availableScopes: availableTopUpScopes,
      };
    }
    if (
      lim === 'bu_monthly' ||
      lim === 'org_monthly' ||
      ((currentCtx.bu.status === 'blocked' || currentCtx.bu.status === 'downgraded') &&
        currentCtx.user.status === 'healthy' &&
        currentCtx.team.status === 'healthy')
    ) {
      return {
        mode: 'request',
        scopeType: 'bu',
        scopeId: currentCtx.bu.buId,
        scopeName: currentCtx.bu.name,
        requesterUserId: currentCtx.user.userId,
        availableScopes: availableTopUpScopes,
      };
    }
    return {
      mode: 'request',
      scopeType: 'user',
      scopeId: currentCtx.user.userId,
      scopeName: currentCtx.user.displayName,
      requesterUserId: currentCtx.user.userId,
      availableScopes: availableTopUpScopes,
    };
  })();

  const primaryTopUpBtnLabel =
    defaultTopUpTarget.scopeType === 'team'
      ? tp.requestTeamTopupBtn
      : defaultTopUpTarget.scopeType === 'bu'
        ? tp.requestBuTopupBtn
        : tp.requestTopupBtn;

  const extensionMarketplaceUrl = (
    setupManifest?.extensionMarketplaceUrl ??
    portalMe?.extensionMarketplaceUrl ??
    capabilities?.extensionMarketplaceUrl ??
    ''
  ).trim();
  const vsixArtifact =
    setupManifest?.artifacts.find((a) => a.kind === 'vsix' || a.id === 'extension-vsix') ?? null;
  const vsixDownloadUrl = vsixArtifact?.downloadUrl ?? `${setupBaseUrl}/extension.vsix`;
  const manifestArtifacts = setupManifest?.artifacts ?? [];
  const desktopInstallersForOs =
    desktopOs === 'jetbrains'
      ? []
      : manifestArtifacts.filter(
          (a) => a.kind === 'installer' && a.os === desktopOs && a.available,
        );
  const desktopBinariesForOs =
    desktopOs === 'jetbrains'
      ? []
      : manifestArtifacts.filter(
          (a) => a.kind === 'binary' && a.os === desktopOs && a.available,
        );
  const hasNativeDesktopInstaller = desktopInstallersForOs.length > 0;
  const primaryBinaryForOs = desktopBinariesForOs[0] ?? null;

  const binaryTwoLineSetup = primaryBinaryForOs
    ? desktopOs === 'windows'
      ? `.\\${primaryBinaryForOs.filename} login --broker-url "${brokerPublicUrl}" --gateway-url "${gatewayUrl}"`
      : `chmod +x ./${primaryBinaryForOs.filename}\n./${primaryBinaryForOs.filename} login --broker-url "${brokerPublicUrl}" --gateway-url "${gatewayUrl}"`
    : desktopOs === 'windows'
      ? `.\\agy-connect.exe login --broker-url "${brokerPublicUrl}" --gateway-url "${gatewayUrl}"`
      : `chmod +x ./agy-connect\n./agy-connect login --broker-url "${brokerPublicUrl}" --gateway-url "${gatewayUrl}"`;

  const jetBrainsEnvCommand = 'agy-connect env --format jetbrains';

  const shellInstallCmd =
    shellOs === 'windows'
      ? `irm "${setupBaseUrl}/install.ps1" | iex`
      : `curl -fsSL "${setupBaseUrl}/install.sh" | bash`;
  const shellUninstallCmd =
    shellOs === 'windows'
      ? `irm "${setupBaseUrl}/uninstall.ps1" | iex`
      : `curl -fsSL "${setupBaseUrl}/uninstall.sh" | bash`;
  const revertCliCmd = 'agy-connect revert --yes';
  const revertUnixCmd = `curl -fsSL "${setupBaseUrl}/uninstall.sh" | bash`;
  const revertWindowsCmd = `irm "${setupBaseUrl}/uninstall.ps1" | iex`;

  // Legacy / Advanced Access (hidden when isGovCitizenProfile || !allowPhase1KeyMinting)
  const showAdvancedLegacyAccess = !isGovCitizenProfile && allowPhase1KeyMinting;
  const activeKeyToken = issuedResult?.apiKey ?? 'sk-agy-xxxxxxxxxxxxxxxxxxxxxxxx';
  const phase2LaunchCommand = [
    `AGY_CONTROL_PLANE_URL="${controlPlaneUrl}" \\`,
    `AGY_REMOTE_GATEWAY_URL="${gatewayUrl}" \\`,
    `python3 client/loopback_helper/agy_auth_helper.py`,
  ].join('\n');

  const effectiveModels =
    portalMe?.effectiveAllowedModels && portalMe.effectiveAllowedModels.length > 0
      ? portalMe.effectiveAllowedModels
      : [];
  const effectiveModelIds = effectiveModels.map((m) => m.modelId);
  const flashLiteModelIds = effectiveModels
    .filter((m) => m.tier === 'flash_lite')
    .map((m) => m.modelId);
  const flashModelIds = effectiveModels
    .filter((m) => m.tier === 'flash')
    .map((m) => m.modelId);
  const proFrontierModelIds = effectiveModels
    .filter((m) => m.tier === 'pro' || m.tier === 'frontier')
    .map((m) => m.modelId);
  const defaultFlashModelId =
    flashModelIds[0] ?? flashLiteModelIds[0] ?? effectiveModelIds[0] ?? 'gemini-4-hydrogen';
  const defaultFlashLiteModelId = flashLiteModelIds[0] ?? defaultFlashModelId;
  const defaultProModelId =
    proFrontierModelIds[0] ??
    effectiveModelIds[effectiveModelIds.length - 1] ??
    defaultFlashModelId;
  const tierFlashLiteIds =
    flashLiteModelIds.length > 0 ? flashLiteModelIds : [defaultFlashLiteModelId];
  const tierFlashIds = flashModelIds.length > 0 ? flashModelIds : [defaultFlashModelId];
  const tierProIds = proFrontierModelIds.length > 0 ? proFrontierModelIds : [defaultProModelId];
  const jetBrainsModelsEnv =
    effectiveModelIds.length > 0 ? effectiveModelIds.join(',') : defaultFlashModelId;

  const setupCommands: Record<SetupOsTab, { label: string; note: string; code: string }> = {
    unix: {
      label: 'macOS / Linux (App + CLI)',
      note: 'Merges gateway + models into ~/.gemini/config/config.json (chmod 600) AND saves ~/.config/antigravity/gateway.env.',
      code: `# 1-command unified setup (App + CLI + VS Code — zero sudo required):
bash client/setup/setup_laptop_unix.sh \\
  --gateway-url "${gatewayUrl}" \\
  --api-key "${activeKeyToken}" \\
  --profile ~/.zshrc

# Or shell env vars:
export AGY_LLM_GATEWAY_URL="${gatewayUrl}"
export AGY_LLM_GATEWAY_API_KEY="${activeKeyToken}"
export AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai"
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT="${gatewayUrl}/agy-otel"
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL="http/json"
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer ${activeKeyToken}"
agy models && agy --model ${defaultFlashModelId} -p "What is 2 + 2? Answer with only the digit 4."`,
    },
    windows: {
      label: 'Windows (App + CLI)',
      note: 'Merges gateway + models into %USERPROFILE%\\.gemini\\config\\config.json AND sets User env vars.',
      code: `# 1-command unified setup (App + CLI + VS Code — zero admin elevation required):
.\\client\\setup\\setup_laptop_windows.ps1 \`
  -GatewayUrl "${gatewayUrl}" \`
  -ApiKey "${activeKeyToken}"

agy models
agy --model ${defaultFlashModelId} -p "What is 2 + 2? Answer with only the digit 4."`,
    },
    jetbrains: {
      label: 'JetBrains / Zed (ACP)',
      note: 'Set these in IDE Agent Server Environment Variables:',
      code: `# JetBrains Settings → Tools → AI / ACP Agents → Antigravity → Environment Variables:
AGY_LLM_GATEWAY_URL=${gatewayUrl}
AGY_LLM_GATEWAY_API_KEY=${activeKeyToken}
AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai
AGY_LLM_GATEWAY_MODELS=${jetBrainsModelsEnv}
AGY_LLM_GATEWAY_TIER_FLASH_LITE=${defaultFlashLiteModelId}
AGY_LLM_GATEWAY_TIER_FLASH=${defaultFlashModelId}
AGY_LLM_GATEWAY_TIER_PRO=${defaultProModelId}
ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=${gatewayUrl}/agy-otel
ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/json
ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer ${activeKeyToken}`,
    },
  };

  function handleDownloadUserConfigJson() {
    const configModelList =
      effectiveModels.length > 0
        ? effectiveModels.map((m) => ({
            modelId: m.modelId,
            displayName: m.displayName,
            provider: m.provider,
            supportsThinking: m.tier !== 'flash_lite',
          }))
        : [
            {
              modelId: defaultFlashModelId,
              displayName: defaultFlashModelId,
              provider: 'google' as const,
              supportsThinking: true,
            },
          ];

    const userCfg = {
      gateway: {
        enabled: true,
        url: gatewayUrl,
        apiKey: activeKeyToken,
        wireProtocol: 'genai',
        routeWebFetch: false,
      },
      models: {
        defaultModelId: defaultFlashModelId,
        list: configModelList,
        tiers: {
          flashLite: tierFlashLiteIds,
          flash: tierFlashIds,
          pro: tierProIds,
        },
      },
    };
    const blob = new Blob([`${JSON.stringify(userCfg, null, 2)}\n`], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'config.json';
    a.click();
    URL.revokeObjectURL(url);
    pushToast({
      variant: 'success',
      title: 'Downloaded config.json',
      description:
        'Save to ~/.gemini/config/config.json (chmod 600) or %USERPROFILE%\\.gemini\\config\\config.json.',
    });
  }

  const ideVsCodeDeepLink = selfBootstrap
    ? selfBootstrap.data.deepLinks.vscode ||
      selfBootstrap.data.deepLinks.antigravityIde.replace(/^antigravity:\/\//i, 'vscode://')
    : '';

  const desktopFallbackCliCmd = selfBootstrap
    ? `agy-connect login --broker-url "${selfBootstrap.data.brokerUrl}" --gateway-url "${selfBootstrap.data.gatewayUrl}" --code "${selfBootstrap.data.bootstrapCode}"`
    : '';

  return (
    <div className="space-y-5" data-testid="developer-portal-page">
      {/* ================================================================= */}
      {/* 0) CALM ADMIN PORTAL PREVIEW BAR (1,000+ USER ASYNC PICKER)       */}
      {/* ================================================================= */}
      {isAdminPreview && (adminPreviewUsers.length > 0 || Boolean(portalMe)) ? (
        <div
          data-testid="admin-portal-preview-bar"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent-border bg-accent-subtle/60 px-4 py-2.5 text-xs shadow-2xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            <StatusTag label="Admin Preview" tone="cobalt" />
            <span className="text-mid">Viewing Developer Portal as</span>
          </div>
          <AdminPreviewUserPicker
            selectedUserId={selectedUserId || currentCtx.user.userId}
            selectedDisplayName={currentCtx.user.displayName}
            selectedEmail={currentCtx.user.email}
            excludeOrgAdmins={whoami?.user?.role === 'bu_admin'}
            initialUsers={adminPreviewUsers}
            onSelect={(picked) => setSelectedUserId(picked.userId)}
          />
        </div>
      ) : null}

      {/* ================================================================= */}
      {/* 1) PRELINE USER-PROFILE HEADER BAR + EN | ไทย SWITCHER            */}
      {/* ================================================================= */}
      <section className="preline-card flex flex-wrap items-center justify-between gap-4 px-5 py-4">
        <div className="flex min-w-0 flex-wrap items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-accent-border bg-accent-subtle text-sm font-semibold text-plot">
            {currentCtx.user.displayName
              .split(' ')
              .map((p) => p[0])
              .slice(0, 2)
              .join('')}
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[18px] leading-6 font-semibold tracking-[-0.02em] text-ink">
                {currentCtx.user.displayName}
              </h1>
              <BudgetStatusTag status={currentCtx.user.effectiveStatus ?? currentCtx.user.status} />
              <StatusTag
                label={formatIdpProviderLabel(currentCtx.user.idpProvider)}
                tone={
                  currentCtx.user.idpProvider === 'standalone_local' ||
                  currentCtx.user.idpProvider === 'self_serve'
                    ? 'neutral'
                    : currentCtx.user.idpProvider === 'gcp_cloud_identity'
                      ? 'healthy'
                      : 'cobalt'
                }
              />
            </div>
            <p className="mt-0.5 truncate font-mono-tabular text-[11.5px] text-muted">
              {currentCtx.user.email} · {currentCtx.bu.name} / {currentCtx.team.name} ·{' '}
              {formatRoleLabel(currentCtx.user.role)}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {!isAdminPreview && showDemoPersonaSelector && demoUsers.length > 0 ? (
            <select
              id="portal-persona-select"
              data-testid="portal-persona-select"
              aria-label="Preview persona"
              value={selectedUserId}
              onChange={(e) => setSelectedUserId(e.target.value)}
              className="ledger-input h-8 w-52 py-1 text-xs"
            >
              {demoUsers.map((item) => (
                <option key={item.userId} value={item.userId}>
                  {item.displayName} ({item.teamName})
                </option>
              ))}
            </select>
          ) : null}
          <PortalLocaleToggle locale={locale} onChange={setLocale} />
        </div>
      </section>

      {iapEnrollBanner}

      {/* ================================================================= */}
      {/* 2) PRELINE BILLING QUOTA STRIP WITH SEGMENTED MICRO-METER         */}
      {/* ================================================================= */}
      <section
        aria-label={tp.quotaSectionTitle}
        data-testid="portal-quota-strip"
        className="preline-card overflow-hidden"
      >
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-line bg-paper/70 px-5 py-4">
          <div className="min-w-0 flex-1 space-y-1">
            <h2 className="text-[14.5px] font-semibold text-ink">{tp.quotaSectionTitle}</h2>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-mid">
              <span
                data-testid="portal-reset-date"
                className="inline-flex items-center gap-1 font-mono-tabular"
              >
                <CalendarClock className="h-3.5 w-3.5 text-muted" strokeWidth={1.75} aria-hidden="true" />
                {tp.resetsLabel} {resetInfo.dateLabel} ({resetInfo.timeZone})
              </span>
              {activeTopupUsd > 0 ? (
                <span
                  data-testid="portal-active-topup-badge"
                  title={formatUsdSubtitle(activeTopupUsd, 2) ?? undefined}
                  className="inline-flex items-center gap-1 rounded-full bg-positive-soft px-2 py-0.5 font-mono-tabular text-[11px] font-semibold text-positive"
                >
                  {tp.tempTopupPrefix} +{fmtPortalMoney(activeTopupUsd)}
                  {topupExpiresAt
                    ? ` · ${tp.topupExpiresPrefix} ${formatDateTime(topupExpiresAt)}`
                    : ''}
                </span>
              ) : null}
              {currentCtx.team.expiresAt ? (
                <span
                  data-testid="portal-grant-expiry"
                  className="inline-flex items-center gap-1 rounded-full bg-accent-subtle px-2 py-0.5 font-mono-tabular text-[11px] font-medium text-plot"
                >
                  {tp.grantEndsLabel} {formatDateTime(currentCtx.team.expiresAt)}
                </span>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <div className="w-44 shrink-0" data-testid="portal-quota-micro-meter">
              <SegmentedMicroMeter
                valuePct={userMonthlyUncapped ? 0 : currentCtx.user.utilizationPct}
                segments={10}
                tone={
                  userMonthlyUncapped
                    ? 'primary'
                    : currentCtx.user.status === 'blocked'
                      ? 'blocked'
                      : currentCtx.user.status === 'downgraded' ||
                          currentCtx.user.status === 'alert'
                        ? 'alert'
                        : 'primary'
                }
                label={tp.myMonthlyQuota}
                valueText={
                  userMonthlyUncapped
                    ? copy.common.uncapped
                    : formatPercent(currentCtx.user.utilizationPct)
                }
              />
            </div>

            <button
              type="button"
              id="portal-request-topup-btn"
              data-testid="portal-request-topup-btn"
              onClick={() => setTopUpTarget(defaultTopUpTarget)}
              className="ledger-btn-secondary h-9 text-[12.5px]"
            >
              <PlusCircle className="size-3.5 text-plot" strokeWidth={1.75} aria-hidden="true" />
              {primaryTopUpBtnLabel}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4">
          {/* My Daily Quota */}
          <div className="border-b border-border p-4 md:border-r xl:border-b-0">
            <div className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
              <span>{tp.myDailyQuota}</span>
              <span className="font-mono-tabular text-ink-secondary">
                {currentCtx.user.dailyLimitUsd === null
                  ? copy.common.uncapped
                  : currentCtx.user.dailyUtilizationPct !== null
                    ? formatPercent(currentCtx.user.dailyUtilizationPct)
                    : '—'}
              </span>
            </div>
            <p
              title={formatUsdSubtitle(currentCtx.user.dailySpendUsd, 2) ?? undefined}
              className="mt-1.5 font-mono-tabular text-lg font-semibold text-ink-primary"
            >
              {fmtPortalMoney(currentCtx.user.dailySpendUsd)}{' '}
              <span className="text-xs font-normal text-ink-muted">
                /{' '}
                {currentCtx.user.dailyLimitUsd !== null
                  ? fmtPortalMoney(currentCtx.user.dailyLimitUsd, 0)
                  : copy.common.uncapped}
              </span>
            </p>
            <div className="mt-2.5">
              {currentCtx.user.dailyLimitUsd === null ? (
                <div className="h-2 w-full rounded-full bg-well" />
              ) : (
                <BudgetBar utilizationPct={currentCtx.user.dailyUtilizationPct ?? 0} compact />
              )}
            </div>
          </div>

          {/* My Monthly Quota */}
          <div className="border-b border-border p-4 xl:border-r xl:border-b-0">
            <div className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
              <span>{tp.myMonthlyQuota}</span>
              <span className="font-mono-tabular text-ink-secondary">
                {userMonthlyUncapped
                  ? copy.common.uncapped
                  : formatPercent(currentCtx.user.utilizationPct)}
              </span>
            </div>
            <p
              title={formatUsdSubtitle(currentCtx.user.monthlySpendUsd, 2) ?? undefined}
              className="mt-1.5 font-mono-tabular text-lg font-semibold text-ink-primary"
            >
              {fmtPortalMoney(currentCtx.user.monthlySpendUsd)}{' '}
              <span className="text-xs font-normal text-ink-muted">
                /{' '}
                {userMonthlyUncapped
                  ? copy.common.uncapped
                  : fmtPortalMoney(currentCtx.user.effectiveLimitUsd, 0)}
              </span>
            </p>
            <div className="mt-2.5">
              {userMonthlyUncapped ? (
                <div className="h-2 w-full rounded-full bg-well" />
              ) : (
                <BudgetBar
                  utilizationPct={currentCtx.user.utilizationPct}
                  status={currentCtx.user.status}
                  compact
                />
              )}
            </div>
          </div>

          {/* Team Pool */}
          <div className="border-b border-border p-4 md:border-r md:border-b-0">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <span className="block text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
                  {tp.teamPool}
                </span>
                <span
                  title={currentCtx.team.name}
                  className="mt-0.5 block truncate text-[11.5px] font-medium text-mid"
                >
                  {currentCtx.team.name}
                </span>
              </div>
              <span className="shrink-0 font-mono-tabular text-[11px] font-semibold text-ink-secondary">
                {teamMonthlyUncapped
                  ? copy.common.uncapped
                  : formatPercent(currentCtx.team.utilizationPct)}
              </span>
            </div>
            <p
              title={formatUsdSubtitle(currentCtx.team.monthlySpendUsd, 2) ?? undefined}
              className="mt-1.5 font-mono-tabular text-lg font-semibold text-ink-primary"
            >
              {fmtPortalMoney(currentCtx.team.monthlySpendUsd)}{' '}
              <span className="text-xs font-normal text-ink-muted">
                /{' '}
                {teamMonthlyUncapped
                  ? copy.common.uncapped
                  : fmtPortalMoney(currentCtx.team.effectiveLimitUsd, 0)}
              </span>
            </p>
            <div className="mt-2.5">
              {teamMonthlyUncapped ? (
                <div className="h-2 w-full rounded-full bg-well" />
              ) : (
                <BudgetBar
                  utilizationPct={currentCtx.team.utilizationPct}
                  status={currentCtx.team.status}
                  compact
                />
              )}
            </div>
          </div>

          {/* BU Pool */}
          <div className="p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <span className="block text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
                  {tp.buPool}
                </span>
                <span
                  title={currentCtx.bu.name}
                  className="mt-0.5 block truncate text-[11.5px] font-medium text-mid"
                >
                  {currentCtx.bu.name}
                </span>
              </div>
              <span className="shrink-0 font-mono-tabular text-[11px] font-semibold text-ink-secondary">
                {buMonthlyUncapped
                  ? copy.common.uncapped
                  : formatPercent(currentCtx.bu.utilizationPct)}
              </span>
            </div>
            <p
              title={formatUsdSubtitle(currentCtx.bu.monthlySpendUsd, 2) ?? undefined}
              className="mt-1.5 font-mono-tabular text-lg font-semibold text-ink-primary"
            >
              {fmtPortalMoney(currentCtx.bu.monthlySpendUsd)}{' '}
              <span className="text-xs font-normal text-ink-muted">
                /{' '}
                {buMonthlyUncapped
                  ? copy.common.uncapped
                  : fmtPortalMoney(currentCtx.bu.effectiveLimitUsd, 0)}
              </span>
            </p>
            <div className="mt-2.5">
              {buMonthlyUncapped ? (
                <div className="h-2 w-full rounded-full bg-well" />
              ) : (
                <BudgetBar
                  utilizationPct={currentCtx.bu.utilizationPct}
                  status={currentCtx.bu.status}
                  compact
                />
              )}
            </div>
          </div>
        </div>
      </section>

      {/* ================================================================= */}
      {/* 3) SINGLE PRIMARY CONNECT CARD (COLLAPSIBLE FOR RETURNING USERS)  */}
      {/* ================================================================= */}
      {zeroExposureEnabled ? (
        <section
          data-testid="portal-zero-exposure-connect"
          className="ledger-surface overflow-hidden"
        >
          {/* Returning-user calm 1-line summary bar when >= 1 active device is connected */}
          {hasActiveDevices && !isConnectCardExpanded ? (
            <button
              type="button"
              id="portal-connect-summary-toggle"
              data-testid="portal-connect-summary-bar"
              aria-expanded={false}
              onClick={() => setConnectExpandedOverride(true)}
              className="flex w-full flex-wrap items-center justify-between gap-3 px-5 py-3.5 text-left transition-colors hover:bg-surface-hover"
            >
              <div className="flex flex-wrap items-center gap-2.5 text-xs">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-status-healthy" strokeWidth={1.75} />
                <span className="font-semibold text-ink">
                  {tp.connectedSummaryPrefix} {activeEnrolledDevices.length}{' '}
                  {activeEnrolledDevices.length === 1
                    ? tp.connectedDeviceSingular
                    : tp.connectedDevicePlural}
                </span>
                <span className="text-muted">·</span>
                <span className="font-medium text-plot">{tp.addAnotherDevice}</span>
              </div>
              <ChevronRight className="h-4 w-4 shrink-0 text-muted" strokeWidth={1.75} />
            </button>
          ) : (
            <div className="space-y-5 p-5">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-3.5">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Laptop className="h-4 w-4 text-plot" strokeWidth={1.75} />
                    <h2 className="text-[15px] font-semibold text-ink">{tp.connectCardTitle}</h2>
                  </div>
                  <p className="mt-0.5 text-xs text-mid">{tp.connectCardSubtitle}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <StatusTag label={tp.connectZeroKeyTag} tone="healthy" mono />
                  {isGovCitizenProfile ? (
                    <StatusTag label={tp.connectCitizenTag} tone="cobalt" mono />
                  ) : null}
                  {hasActiveDevices ? (
                    <button
                      type="button"
                      data-testid="portal-connect-collapse-btn"
                      onClick={() => setConnectExpandedOverride(false)}
                      className="ledger-btn-secondary h-7 px-2.5 text-[11px]"
                    >
                      {tp.hideSetup}
                    </button>
                  ) : null}
                </div>
              </div>

              {enabledConnectChannels.length === 0 ? (
                <div
                  data-testid="portal-no-distribution-channels"
                  className="rounded-lg border border-line bg-paper px-4 py-5 text-center text-xs text-mid"
                >
                  {tp.noChannelsEnabled}
                </div>
              ) : (
                <div className="space-y-4">
                  {/* Admin-Enabled Distribution Channel Tabs (Preline Underline Single-Line Scrollable) */}
                  <div className="border-b border-line">
                    <div
                      role="tablist"
                      aria-label={tp.connectCardTitle}
                      data-testid="portal-connect-channel-tabs"
                      className="-mb-px flex max-w-full items-center gap-4 overflow-x-auto whitespace-nowrap no-scrollbar"
                    >
                      {enabledConnectChannels.map((channel) => {
                        const isActive = activeConnectChannel === channel;
                        const isPrimary = resolvedPrimaryChannel === channel;
                        const meta =
                          channel === 'ide_extension'
                            ? {
                                label: tp.channelIdeExtension,
                                badge: isPrimary ? tp.badgeRecommended : null,
                                icon: Puzzle,
                              }
                            : channel === 'desktop_installer'
                              ? {
                                  label: tp.channelDesktopInstaller,
                                  badge: isPrimary ? tp.badgePrimary : null,
                                  icon: Download,
                                }
                              : channel === 'browser_workspace'
                                ? {
                                    label: tp.channelBrowserWorkspace,
                                    badge: isPrimary ? tp.badgePrimary : tp.badgeZeroInstall,
                                    icon: Cloud,
                                  }
                                : {
                                    label: tp.channelShellScript,
                                    badge: tp.badgeInternalOnly,
                                    icon: Terminal,
                                  };
                        const Icon = meta.icon;
                        return (
                          <button
                            key={channel}
                            type="button"
                            id={`portal-channel-tab-${channel}`}
                            data-testid={`portal-channel-tab-${channel}`}
                            role="tab"
                            aria-selected={isActive}
                            onClick={() => {
                              setActiveConnectChannel(channel);
                              setUserSelectedChannel(true);
                            }}
                            className={`inline-flex shrink-0 items-center gap-1.5 border-b-2 pb-2.5 pt-1 text-xs font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
                              isActive
                                ? 'border-plot font-semibold text-plot'
                                : 'border-transparent text-mid hover:border-line-strong hover:text-ink'
                            }`}
                          >
                            <Icon
                              className={`h-3.5 w-3.5 shrink-0 ${
                                channel === 'pipe_to_shell'
                                  ? 'text-status-alert'
                                  : isActive
                                    ? 'text-plot'
                                    : 'text-muted'
                              }`}
                              strokeWidth={1.75}
                              aria-hidden="true"
                            />
                            <span>{meta.label}</span>
                            {meta.badge ? (
                              <span
                                className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                                  channel === 'pipe_to_shell'
                                    ? 'bg-status-alert-bg text-status-alert'
                                    : 'bg-accent-subtle text-plot'
                                }`}
                              >
                                {meta.badge}
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {bootstrapError ? (
                    <div className="rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 px-3.5 py-2.5 text-xs text-status-blocked">
                      {bootstrapError}
                    </div>
                  ) : null}

                  {/* TAB 1: Antigravity IDE Extension (Zero-Terminal, Recommended) */}
                  {activeConnectChannel === 'ide_extension' ? (
                    <div
                      data-testid="portal-channel-panel-ide_extension"
                      className="space-y-4 rounded-xl border border-line bg-paper p-4"
                    >
                      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                        {/* Step 1: Install Extension (Preline Welcome Step Card) */}
                        <div className="flex flex-col justify-between space-y-3 rounded-xl border border-line bg-card p-5 shadow-2xs">
                          <div className="space-y-2.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-2 font-mono-tabular text-[11px] font-semibold tracking-wider text-plot uppercase">
                                <span className="flex h-5 w-5 items-center justify-center rounded-full bg-accent-subtle text-[11px] font-bold text-plot">
                                  1
                                </span>
                                {tp.step1InstallExtension}
                              </span>
                              {vsixArtifact?.available ? (
                                <StatusTag
                                  label={`${tp.vsixReadyTag} · ${formatArtifactBytes(vsixArtifact.sizeBytes)}`}
                                  tone="healthy"
                                  mono
                                />
                              ) : null}
                            </div>
                            <p className="text-xs leading-relaxed text-mid">
                              {extensionMarketplaceUrl ? tp.ideMarketplaceDesc : tp.ideOfflineDesc}
                            </p>

                            <div className="flex flex-wrap items-center gap-2 pt-0.5">
                              {extensionMarketplaceUrl ? (
                                <>
                                  <a
                                    href={extensionMarketplaceUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    data-testid="btn-open-vsx-marketplace"
                                    className="ledger-btn-primary text-xs"
                                  >
                                    <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                                    {tp.btnInstallOpenVsx}
                                  </a>
                                  <a
                                    href={vsixDownloadUrl}
                                    download="agy-connect.vsix"
                                    data-testid="btn-download-vsix"
                                    className="ledger-btn-secondary text-xs"
                                  >
                                    <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
                                    {tp.btnDownloadVsix}
                                  </a>
                                </>
                              ) : (
                                <a
                                  href={vsixDownloadUrl}
                                  download="agy-connect.vsix"
                                  data-testid="btn-download-vsix"
                                  className="ledger-btn-primary text-xs"
                                >
                                  <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
                                  {tp.btnDownloadFullVsix}
                                </a>
                              )}
                            </div>

                            {!extensionMarketplaceUrl ? (
                              <ol className="list-decimal space-y-1 pl-4 text-[11.5px] leading-relaxed text-mid">
                                <li>
                                  {tp.vsixStep1} (
                                  <code className="font-mono-tabular text-ink">Cmd+Shift+X</code> /{' '}
                                  <code className="font-mono-tabular text-ink">Ctrl+Shift+X</code>).
                                </li>
                                <li>
                                  {tp.vsixStep2Prefix}{' '}
                                  <code className="font-mono-tabular text-ink">...</code>{' '}
                                  {tp.vsixStep2Middle}{' '}
                                  <code className="font-mono-tabular text-ink">
                                    agy-connect.vsix
                                  </code>
                                  .
                                </li>
                              </ol>
                            ) : null}
                          </div>

                          {vsixArtifact?.sha256 ? (
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-paper px-2.5 py-2 text-[11px]">
                              <span
                                className="truncate font-mono-tabular text-muted"
                                title={vsixArtifact.sha256}
                              >
                                SHA-256:{' '}
                                <strong className="text-ink">
                                  {vsixArtifact.sha256.slice(0, 16)}…
                                </strong>
                              </span>
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => {
                                    const sha = vsixArtifact?.sha256;
                                    if (!sha) return;
                                    void navigator.clipboard.writeText(sha);
                                    setCopiedShaId('vsix');
                                    window.setTimeout(() => setCopiedShaId(null), 1600);
                                  }}
                                  className="inline-flex items-center gap-1 rounded border border-line bg-card px-1.5 py-0.5 font-medium text-mid hover:text-ink"
                                >
                                  {copiedShaId === 'vsix' ? (
                                    <Check className="h-3 w-3 text-positive" strokeWidth={1.75} />
                                  ) : (
                                    <Copy className="h-3 w-3" strokeWidth={1.75} />
                                  )}
                                  {copiedShaId === 'vsix' ? copy.common.copied : tp.copySha256}
                                </button>
                                <a
                                  href={checksumsUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="font-mono-tabular text-[10.5px] text-plot hover:underline"
                                >
                                  checksums.txt
                                </a>
                              </div>
                            </div>
                          ) : null}
                        </div>

                        {/* Step 2: 1-Click Connect Antigravity IDE (Preline Welcome Step Card) */}
                        <div className="flex flex-col justify-between space-y-3 rounded-xl border border-line bg-card p-5 shadow-2xs">
                          <div className="space-y-2.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-2 font-mono-tabular text-[11px] font-semibold tracking-wider text-plot uppercase">
                                <span className="flex h-5 w-5 items-center justify-center rounded-full bg-accent-subtle text-[11px] font-bold text-plot">
                                  2
                                </span>
                                {tp.step2OneClickConnect}
                              </span>
                              <StatusTag label={tp.singleUseCodeTag} tone="cobalt" mono />
                            </div>
                            <p className="text-xs leading-relaxed text-mid">{tp.ideConnectDesc}</p>

                            <button
                              type="button"
                              id="btn-connect-ide-1click"
                              data-testid="btn-connect-ide-1click"
                              disabled={
                                bootstrappingTarget !== null ||
                                currentCtx.user.userStatus !== 'active'
                              }
                              onClick={() => void handleOneClickConnect('ide', true)}
                              className="ledger-btn-primary w-full py-2.5 text-xs"
                            >
                              <Zap className="h-3.5 w-3.5" strokeWidth={1.75} />
                              {bootstrappingTarget === 'ide' ? tp.btnMintingLink : tp.btnConnectIde}
                            </button>

                            {/* EUX-02: Complete IDE Extension Manual Fallback */}
                            {selfBootstrap && selfBootstrap.target === 'ide' ? (
                              <div
                                data-testid="portal-bootstrap-fallback-ide"
                                className="space-y-2.5 rounded-lg border border-accent-border bg-accent-subtle/45 p-3 text-[11.5px]"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-1.5">
                                  <span className="font-semibold text-ink">
                                    {tp.fallbackHeading}
                                  </span>
                                  <span className="font-mono-tabular text-[10.5px] text-mid">
                                    {copy.common.expires}{' '}
                                    {formatDateTime(selfBootstrap.data.expiresAt)}
                                  </span>
                                </div>
                                <p className="text-mid">{tp.ideFallbackDesc}</p>
                                <div className="rounded border border-line bg-card px-2.5 py-1.5 font-mono-tabular text-[11px] font-semibold text-ink">
                                  {tp.ideFallbackCommandName}
                                </div>
                                <div className="flex items-center gap-1.5">
                                  <code
                                    data-testid="portal-ide-fallback-deeplink"
                                    className="flex-1 truncate rounded border border-line bg-card px-2 py-1 font-mono-tabular text-[11px] text-ink"
                                  >
                                    {selfBootstrap.data.deepLinks.antigravityIde}
                                  </code>
                                  <button
                                    type="button"
                                    data-testid="btn-copy-ide-deeplink"
                                    onClick={() => {
                                      const link = selfBootstrap?.data.deepLinks.antigravityIde;
                                      if (!link) return;
                                      void navigator.clipboard.writeText(link);
                                      setCopiedDeepLink(true);
                                      window.setTimeout(() => setCopiedDeepLink(false), 1800);
                                    }}
                                    className="ledger-btn-secondary shrink-0 px-2 py-1 text-[11px]"
                                  >
                                    {copiedDeepLink ? (
                                      <Check
                                        className="h-3 w-3 text-positive"
                                        strokeWidth={1.75}
                                      />
                                    ) : (
                                      <Copy className="h-3 w-3" strokeWidth={1.75} />
                                    )}
                                    {copiedDeepLink ? tp.deepLinkCopied : tp.btnCopyDeepLink}
                                  </button>
                                </div>

                                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                                  <a
                                    href={selfBootstrap.data.deepLinks.antigravityIde}
                                    className="ledger-btn-secondary px-2.5 py-1 text-[11px]"
                                  >
                                    <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                                    {tp.btnLaunchAntigravityAgain}
                                  </a>
                                  <a
                                    href={ideVsCodeDeepLink}
                                    data-testid="btn-open-vscode-deeplink"
                                    className="ledger-btn-secondary px-2.5 py-1 text-[11px]"
                                  >
                                    <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                                    {tp.btnLaunchVsCode}
                                  </a>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const code = selfBootstrap?.data.bootstrapCode;
                                      if (!code) return;
                                      void navigator.clipboard.writeText(code);
                                      setCopiedBootstrapCode(true);
                                      window.setTimeout(() => setCopiedBootstrapCode(false), 1800);
                                    }}
                                    className="text-[11px] font-medium text-mid hover:text-ink"
                                  >
                                    {copiedBootstrapCode ? copy.common.copied : tp.btnCopyCode}
                                  </button>
                                </div>
                              </div>
                            ) : null}
                          </div>

                          <p className="border-t border-line pt-2.5 text-[11.5px] text-mid">
                            <strong className="font-semibold text-ink">
                              {tp.revertToggleTitle}:
                            </strong>{' '}
                            {tp.revertIdeDesc}
                          </p>
                        </div>
                      </div>
                    </div>
                  ) : null}

                  {/* TAB 2: Desktop Installer / Local Security Helper (OS-Aware) */}
                  {activeConnectChannel === 'desktop_installer' ? (
                    <div
                      data-testid="portal-channel-panel-desktop_installer"
                      className="space-y-4 rounded-xl border border-line bg-paper p-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div
                          role="tablist"
                          aria-label="Desktop operating system"
                          className="inline-flex max-w-full overflow-x-auto whitespace-nowrap no-scrollbar rounded-lg border border-line bg-card p-0.5"
                        >
                          {(
                            [
                              { id: 'macos' as DesktopOsTab, label: 'macOS' },
                              { id: 'windows' as DesktopOsTab, label: 'Windows' },
                              { id: 'linux' as DesktopOsTab, label: 'Linux' },
                              { id: 'jetbrains' as DesktopOsTab, label: 'JetBrains / Zed' },
                            ] as const
                          ).map((tab) => (
                            <button
                              key={tab.id}
                              type="button"
                              id={`portal-desktop-os-${tab.id}`}
                              data-testid={`portal-desktop-os-${tab.id}`}
                              role="tab"
                              aria-selected={desktopOs === tab.id}
                              onClick={() => setDesktopOs(tab.id)}
                              className={`rounded px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                                desktopOs === tab.id
                                  ? 'bg-well text-ink'
                                  : 'text-mid hover:text-ink'
                              }`}
                            >
                              {tab.label}
                            </button>
                          ))}
                        </div>

                        <a
                          href={checksumsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-mono-tabular text-[11px] text-plot hover:underline"
                        >
                          checksums.txt
                        </a>
                      </div>

                      {/* EUX-02: JetBrains / Zed uses `agy-connect env --format jetbrains` */}
                      {desktopOs === 'jetbrains' ? (
                        <div className="space-y-3 rounded-lg border border-line bg-card p-4">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <h3 className="text-xs font-semibold text-ink">
                                {tp.jetbrainsTitle}
                              </h3>
                              <p className="mt-0.5 text-[11.5px] text-mid">{tp.jetbrainsDesc}</p>
                            </div>
                            <button
                              type="button"
                              id="btn-copy-jetbrains-env"
                              data-testid="btn-copy-jetbrains-env"
                              onClick={() => {
                                void navigator.clipboard.writeText(jetBrainsEnvCommand);
                                setCopiedJetBrainsCmd(true);
                                window.setTimeout(() => setCopiedJetBrainsCmd(false), 1800);
                              }}
                              className="ledger-btn-secondary px-2.5 py-1 text-xs"
                            >
                              {copiedJetBrainsCmd ? (
                                <Check className="h-3.5 w-3.5 text-positive" strokeWidth={1.75} />
                              ) : (
                                <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />
                              )}
                              {copiedJetBrainsCmd ? copy.common.copied : tp.btnCopyEnvCmd}
                            </button>
                          </div>

                          <pre
                            data-testid="portal-jetbrains-snippet"
                            className="overflow-x-auto rounded-lg border border-line bg-paper px-3.5 py-3 font-mono-tabular text-[12px] font-semibold text-ink"
                          >
                            {jetBrainsEnvCommand}
                          </pre>

                          <p className="text-[11.5px] leading-relaxed text-mid">
                            {tp.jetbrainsHint}
                          </p>
                        </div>
                      ) : (
                        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                          {/* Step 1: Signed Package OR Raw Binary + 2-Line Setup (EUX-01) */}
                          <div className="flex flex-col justify-between space-y-3 rounded-xl border border-line bg-card p-5 shadow-2xs">
                            <div className="space-y-3">
                              <div className="flex items-center justify-between gap-2">
                                <span className="inline-flex items-center gap-2 font-mono-tabular text-[11px] font-semibold tracking-wider text-plot uppercase">
                                  <span className="flex h-5 w-5 items-center justify-center rounded-full bg-accent-subtle text-[11px] font-bold text-plot">
                                    1
                                  </span>
                                  {tp.step1InstallHelper}
                                </span>
                                <StatusTag
                                  label={
                                    hasNativeDesktopInstaller
                                      ? tp.signedPackageReady
                                      : tp.verifiedBinaryTag
                                  }
                                  tone={hasNativeDesktopInstaller ? 'healthy' : 'cobalt'}
                                  mono
                                />
                              </div>

                              {hasNativeDesktopInstaller ? (
                                <div className="space-y-2.5">
                                  <p className="text-xs leading-relaxed text-mid">
                                    {tp.desktopInstallerDesc}
                                  </p>
                                  <div className="space-y-2">
                                    {desktopInstallersForOs.map((art) => (
                                      <div
                                        key={art.id}
                                        className="space-y-1.5 rounded-lg border border-line bg-paper p-2.5"
                                      >
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                          <a
                                            href={art.downloadUrl}
                                            download={art.filename}
                                            data-testid={`btn-download-pkg-${art.id}`}
                                            className="ledger-btn-primary py-1.5 text-xs"
                                          >
                                            <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
                                            {formatDesktopArtifactLabel(art)}
                                            {art.sizeBytes ? (
                                              <span className="font-mono-tabular text-[10.5px] opacity-85">
                                                ({formatArtifactBytes(art.sizeBytes)})
                                              </span>
                                            ) : null}
                                          </a>
                                          {art.sha256 ? (
                                            <button
                                              type="button"
                                              onClick={() => {
                                                if (!art.sha256) return;
                                                void navigator.clipboard.writeText(art.sha256);
                                                setCopiedShaId(art.id);
                                                window.setTimeout(() => setCopiedShaId(null), 1600);
                                              }}
                                              className="inline-flex items-center gap-1 rounded border border-line bg-card px-2 py-1 text-[10.5px] font-medium text-mid hover:text-ink"
                                            >
                                              {copiedShaId === art.id ? (
                                                <Check
                                                  className="h-3 w-3 text-positive"
                                                  strokeWidth={1.75}
                                                />
                                              ) : (
                                                <Copy className="h-3 w-3" strokeWidth={1.75} />
                                              )}
                                              {copiedShaId === art.id
                                                ? copy.common.copied
                                                : tp.copySha256}
                                            </button>
                                          ) : null}
                                        </div>
                                        {art.sha256 ? (
                                          <p className="truncate font-mono-tabular text-[10.5px] text-muted">
                                            SHA-256: {art.sha256}
                                          </p>
                                        ) : null}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              ) : (
                                <div className="space-y-3">
                                  <p className="text-xs leading-relaxed text-mid">
                                    {tp.desktopBinaryOnlyDesc}
                                  </p>

                                  {desktopBinariesForOs.length > 0 ? (
                                    <>
                                      <div className="space-y-2">
                                        {desktopBinariesForOs.map((bin) => (
                                          <div
                                            key={bin.id}
                                            className="space-y-1.5 rounded-lg border border-line bg-paper p-2.5"
                                          >
                                            <div className="flex flex-wrap items-center justify-between gap-2">
                                              <a
                                                href={bin.downloadUrl}
                                                download={bin.filename}
                                                data-testid={`btn-download-bin-${bin.id}`}
                                                className="ledger-btn-secondary py-1.5 text-xs"
                                              >
                                                <Download
                                                  className="h-3.5 w-3.5 text-plot"
                                                  strokeWidth={1.75}
                                                />
                                                {formatDesktopArtifactLabel(bin)}
                                                {bin.sizeBytes ? (
                                                  <span className="font-mono-tabular text-[10.5px] text-muted">
                                                    · {formatArtifactBytes(bin.sizeBytes)}
                                                  </span>
                                                ) : null}
                                              </a>
                                              {bin.sha256 ? (
                                                <button
                                                  type="button"
                                                  onClick={() => {
                                                    if (!bin.sha256) return;
                                                    void navigator.clipboard.writeText(bin.sha256);
                                                    setCopiedShaId(bin.id);
                                                    window.setTimeout(
                                                      () => setCopiedShaId(null),
                                                      1600,
                                                    );
                                                  }}
                                                  className="inline-flex items-center gap-1 rounded border border-line bg-card px-2 py-1 text-[10.5px] font-medium text-mid hover:text-ink"
                                                >
                                                  {copiedShaId === bin.id ? (
                                                    <Check
                                                      className="h-3 w-3 text-positive"
                                                      strokeWidth={1.75}
                                                    />
                                                  ) : (
                                                    <Copy className="h-3 w-3" strokeWidth={1.75} />
                                                  )}
                                                  {copiedShaId === bin.id
                                                    ? copy.common.copied
                                                    : tp.copySha256}
                                                </button>
                                              ) : null}
                                            </div>
                                            {bin.sha256 ? (
                                              <p className="truncate font-mono-tabular text-[10.5px] text-muted">
                                                SHA-256: {bin.sha256}
                                              </p>
                                            ) : null}
                                          </div>
                                        ))}
                                      </div>

                                      {/* EUX-01: Concise 2-line setup command for raw binaries */}
                                      <div
                                        data-testid="portal-binary-2line-instructions"
                                        className="rounded-lg border border-line bg-paper p-3"
                                      >
                                        <div className="mb-1.5 flex items-center justify-between gap-2">
                                          <span className="text-[11px] font-semibold text-ink">
                                            {tp.desktopQuickStepsTitle}
                                          </span>
                                          <button
                                            type="button"
                                            onClick={() => {
                                              void navigator.clipboard.writeText(
                                                binaryTwoLineSetup,
                                              );
                                              setCopiedBinarySteps(true);
                                              window.setTimeout(
                                                () => setCopiedBinarySteps(false),
                                                1800,
                                              );
                                            }}
                                            className="inline-flex items-center gap-1 rounded border border-line bg-card px-2 py-0.5 text-[10.5px] font-medium text-mid hover:text-ink"
                                          >
                                            {copiedBinarySteps ? (
                                              <Check
                                                className="h-3 w-3 text-positive"
                                                strokeWidth={1.75}
                                              />
                                            ) : (
                                              <Copy className="h-3 w-3" strokeWidth={1.75} />
                                            )}
                                            {copiedBinarySteps
                                              ? copy.common.copied
                                              : copy.common.copy}
                                          </button>
                                        </div>
                                        <pre className="overflow-x-auto font-mono-tabular text-[11px] leading-relaxed text-ink">
                                          {binaryTwoLineSetup}
                                        </pre>
                                      </div>
                                    </>
                                  ) : (
                                    <p className="rounded-lg border border-line bg-paper px-3 py-2.5 text-[11.5px] text-mid">
                                      {tp.desktopNoArtifacts}
                                    </p>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>

                          {/* Step 2: Connect Desktop App (1-Click if installer exists; 1-line code command if raw binary) */}
                          <div className="flex flex-col justify-between space-y-3 rounded-xl border border-line bg-card p-5 shadow-2xs">
                            <div className="space-y-2.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="inline-flex items-center gap-2 font-mono-tabular text-[11px] font-semibold tracking-wider text-plot uppercase">
                                  <span className="flex h-5 w-5 items-center justify-center rounded-full bg-accent-subtle text-[11px] font-bold text-plot">
                                    2
                                  </span>
                                  {tp.desktopConnectStep2Title}
                                </span>
                                <StatusTag
                                  label={
                                    hasNativeDesktopInstaller
                                      ? 'agy-connect://'
                                      : tp.singleUseCodeTag
                                  }
                                  tone="cobalt"
                                  mono
                                />
                              </div>
                              <p className="text-xs leading-relaxed text-mid">
                                {hasNativeDesktopInstaller
                                  ? tp.desktopOneClickDesc
                                  : tp.desktopBinaryConnectDesc}
                              </p>

                              <button
                                type="button"
                                id="btn-connect-desktop-1click"
                                data-testid="btn-connect-desktop-1click"
                                disabled={
                                  bootstrappingTarget !== null ||
                                  currentCtx.user.userStatus !== 'active'
                                }
                                onClick={() =>
                                  void handleOneClickConnect('desktop', hasNativeDesktopInstaller)
                                }
                                className="ledger-btn-primary w-full py-2.5 text-xs"
                              >
                                <Zap className="h-3.5 w-3.5" strokeWidth={1.75} />
                                {bootstrappingTarget === 'desktop'
                                  ? tp.btnMintingLink
                                  : hasNativeDesktopInstaller
                                    ? tp.btnConnectDesktop
                                    : tp.btnGenerateCliLogin}
                              </button>

                              {/* EUX-02: Complete Desktop CLI fallback command from self-bootstrap response */}
                              {selfBootstrap && selfBootstrap.target === 'desktop' ? (
                                <div
                                  data-testid="portal-bootstrap-fallback-desktop"
                                  className="space-y-2 rounded-lg border border-accent-border bg-accent-subtle/45 p-3 text-[11.5px]"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                                    <span className="font-semibold text-ink">
                                      {hasNativeDesktopInstaller
                                        ? tp.fallbackHeading
                                        : tp.desktopQuickStepsTitle}
                                    </span>
                                    <span className="font-mono-tabular text-[10.5px] text-mid">
                                      {copy.common.expires}{' '}
                                      {formatDateTime(selfBootstrap.data.expiresAt)}
                                    </span>
                                  </div>
                                  <p className="text-mid">{tp.desktopFallbackDesc}</p>
                                  <div className="space-y-1.5">
                                    <pre
                                      data-testid="portal-desktop-fallback-cli"
                                      className="overflow-x-auto rounded border border-line bg-card px-2.5 py-2 font-mono-tabular text-[11px] leading-relaxed text-ink"
                                    >
                                      {desktopFallbackCliCmd}
                                    </pre>
                                    <div className="flex flex-wrap items-center gap-2">
                                      <button
                                        type="button"
                                        data-testid="btn-copy-desktop-cli"
                                        onClick={() => {
                                          void navigator.clipboard.writeText(desktopFallbackCliCmd);
                                          setCopiedDesktopCli(true);
                                          window.setTimeout(() => setCopiedDesktopCli(false), 1800);
                                        }}
                                        className="ledger-btn-secondary px-2.5 py-1 text-[11px]"
                                      >
                                        {copiedDesktopCli ? (
                                          <Check
                                            className="h-3 w-3 text-positive"
                                            strokeWidth={1.75}
                                          />
                                        ) : (
                                          <Copy className="h-3 w-3" strokeWidth={1.75} />
                                        )}
                                        {copiedDesktopCli ? copy.common.copied : tp.btnCopyCliCommand}
                                      </button>
                                      {hasNativeDesktopInstaller ? (
                                        <a
                                          href={selfBootstrap.data.deepLinks.desktopApp}
                                          className="inline-flex items-center gap-1 font-medium text-plot hover:underline"
                                        >
                                          <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                                          {tp.btnLaunchDesktopAgain}
                                        </a>
                                      ) : null}
                                    </div>
                                  </div>
                                </div>
                              ) : null}
                            </div>

                            <p className="border-t border-line pt-2.5 text-[11.5px] text-mid">
                              <strong className="font-semibold text-ink">
                                {tp.revertToggleTitle}:
                              </strong>{' '}
                              {tp.revertDesktopDesc}{' '}
                              <code className="font-mono-tabular text-ink">{revertCliCmd}</code>
                            </p>
                          </div>
                        </div>
                      )}
                    </div>
                  ) : null}

                  {/* TAB 3: Browser Cloud Workspace */}
                  {activeConnectChannel === 'browser_workspace' && resolvedHostedCloudIdeUrl ? (
                    <div
                      data-testid="portal-channel-panel-browser_workspace"
                      className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-line bg-paper p-5"
                    >
                      <div className="max-w-2xl space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <Cloud className="h-4 w-4 text-plot" strokeWidth={1.75} />
                          <h3 className="text-sm font-semibold text-ink">
                            {tp.browserWorkspaceTitle}
                          </h3>
                          <StatusTag label={tp.badgeZeroInstall.toUpperCase()} tone="healthy" mono />
                        </div>
                        <p className="text-xs leading-relaxed text-mid">
                          {tp.browserWorkspaceDesc}
                        </p>
                        <p className="font-mono-tabular text-[11px] text-muted">
                          {tp.browserWorkspaceEndpoint} {resolvedHostedCloudIdeUrl}
                        </p>
                      </div>

                      <a
                        href={resolvedHostedCloudIdeUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        id="btn-launch-browser-workspace"
                        data-testid="btn-launch-browser-workspace"
                        className="ledger-btn-primary py-2.5 text-xs"
                      >
                        <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                        {tp.btnLaunchBrowserWorkspace}
                      </a>
                    </div>
                  ) : null}

                  {/* TAB 4: Shell Script (Dev Lab Only — when explicitly enabled by admin) */}
                  {activeConnectChannel === 'pipe_to_shell' && resolvedChannelFlags.pipeToShell ? (
                    <div
                      data-testid="portal-channel-panel-pipe_to_shell"
                      className="space-y-3 rounded-xl border border-status-alert-border bg-status-alert-bg/25 p-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <StatusTag label={tp.shellDevOnlyTag} tone="alert" mono />
                          <span className="text-xs text-mid">{tp.shellDevOnlyNote}</span>
                        </div>

                        <div
                          role="tablist"
                          aria-label="Shell script platform"
                          className="inline-flex max-w-full overflow-x-auto whitespace-nowrap no-scrollbar rounded-lg border border-line bg-card p-0.5"
                        >
                          {(
                            [
                              { id: 'unix' as ShellScriptOsTab, label: 'macOS / Linux' },
                              { id: 'windows' as ShellScriptOsTab, label: 'Windows PowerShell' },
                            ] as const
                          ).map((tab) => (
                            <button
                              key={tab.id}
                              type="button"
                              role="tab"
                              aria-selected={shellOs === tab.id}
                              onClick={() => setShellOs(tab.id)}
                              className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors ${
                                shellOs === tab.id ? 'bg-well text-ink' : 'text-mid hover:text-ink'
                              }`}
                            >
                              {tab.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                        <div className="space-y-1.5 rounded-lg border border-line bg-card p-3">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-semibold text-ink">
                              Install &amp; Connect ({shellOs === 'windows' ? 'PowerShell' : 'Bash'})
                            </span>
                            <button
                              type="button"
                              id="btn-copy-connect-cmd"
                              data-testid="btn-copy-connect-cmd"
                              onClick={() => {
                                void navigator.clipboard.writeText(shellInstallCmd);
                                setCopiedShellCmd('install');
                                window.setTimeout(() => setCopiedShellCmd(null), 1800);
                              }}
                              className="ledger-btn-secondary px-2 py-0.5 text-[11px]"
                            >
                              {copiedShellCmd === 'install' ? (
                                <Check className="h-3 w-3 text-positive" strokeWidth={1.75} />
                              ) : (
                                <Copy className="h-3 w-3" strokeWidth={1.75} />
                              )}
                              {copiedShellCmd === 'install' ? copy.common.copied : copy.common.copy}
                            </button>
                          </div>
                          <pre
                            data-testid="portal-connect-command"
                            className="overflow-x-auto rounded border border-line bg-paper px-3 py-2.5 font-mono-tabular text-[11.5px] text-ink"
                          >
                            {shellInstallCmd}
                          </pre>
                        </div>

                        <div className="space-y-1.5 rounded-lg border border-line bg-card p-3">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-semibold text-ink">
                              {tp.revertToggleTitle} ({shellOs === 'windows' ? 'PowerShell' : 'Bash'})
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                void navigator.clipboard.writeText(shellUninstallCmd);
                                setCopiedShellCmd('uninstall');
                                window.setTimeout(() => setCopiedShellCmd(null), 1800);
                              }}
                              className="ledger-btn-secondary px-2 py-0.5 text-[11px]"
                            >
                              {copiedShellCmd === 'uninstall' ? (
                                <Check className="h-3 w-3 text-positive" strokeWidth={1.75} />
                              ) : (
                                <Copy className="h-3 w-3" strokeWidth={1.75} />
                              )}
                              {copiedShellCmd === 'uninstall'
                                ? copy.common.copied
                                : copy.common.copy}
                            </button>
                          </div>
                          <pre className="overflow-x-auto rounded border border-line bg-paper px-3 py-2.5 font-mono-tabular text-[11.5px] text-ink">
                            {shellUninstallCmd}
                          </pre>
                        </div>
                      </div>
                    </div>
                  ) : null}
                </div>
              )}

              {/* Inline Clean Revert Disclosure */}
              <div className="rounded-lg border border-line bg-paper/75">
                <button
                  type="button"
                  id="portal-revert-toggle"
                  data-testid="portal-revert-toggle"
                  aria-expanded={revertOpen}
                  onClick={() => setRevertOpen((v) => !v)}
                  className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-mid transition-colors hover:text-ink"
                >
                  <span className="inline-flex items-center gap-2">
                    <RotateCcw className="h-3.5 w-3.5 text-muted" strokeWidth={1.75} />
                    <span>{tp.revertToggleTitle}</span>
                  </span>
                  {revertOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" strokeWidth={1.75} />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted" strokeWidth={1.75} />
                  )}
                </button>

                {revertOpen ? (
                  <div
                    data-testid="portal-revert-panel"
                    className="space-y-3 border-t border-line bg-card px-4 py-3.5 text-xs"
                  >
                    <p className="leading-relaxed text-mid">{tp.revertBody}</p>

                    <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
                      <div className="rounded-lg border border-line bg-paper p-3">
                        <span className="block text-[11px] font-semibold text-ink">
                          {tp.revertIdeTitle}
                        </span>
                        <p className="mt-1 text-[11.5px] leading-relaxed text-mid">
                          {tp.revertIdeDesc}
                        </p>
                      </div>

                      <div className="rounded-lg border border-line bg-paper p-3">
                        <div className="mb-1 flex items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-ink">
                            {tp.revertDesktopTitle}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard.writeText(revertCliCmd);
                              setCopiedRevertKey('cli');
                              window.setTimeout(() => setCopiedRevertKey(null), 1800);
                            }}
                            className="inline-flex items-center gap-1 rounded border border-line bg-card px-1.5 py-0.5 text-[10.5px] font-medium text-mid hover:text-ink"
                          >
                            {copiedRevertKey === 'cli' ? (
                              <Check className="h-3 w-3 text-positive" strokeWidth={1.75} />
                            ) : (
                              <Copy className="h-3 w-3" strokeWidth={1.75} />
                            )}
                            {copiedRevertKey === 'cli' ? copy.common.copied : copy.common.copy}
                          </button>
                        </div>
                        <p className="mb-1.5 text-[11.5px] text-mid">{tp.revertDesktopDesc}</p>
                        <code className="block overflow-x-auto font-mono-tabular text-[11px] text-ink">
                          {revertCliCmd}
                        </code>
                      </div>
                    </div>

                    {resolvedChannelFlags.pipeToShell ? (
                      <div className="grid grid-cols-1 gap-2.5 border-t border-line pt-3 lg:grid-cols-2">
                        {[
                          { key: 'unix', label: 'macOS / Linux Revert', cmd: revertUnixCmd },
                          {
                            key: 'win',
                            label: 'Windows PowerShell Revert',
                            cmd: revertWindowsCmd,
                          },
                        ].map((item) => (
                          <div
                            key={item.key}
                            className="rounded-lg border border-line bg-paper p-2.5"
                          >
                            <div className="mb-1.5 flex items-center justify-between gap-2">
                              <span className="text-[11px] font-semibold text-mid">
                                {item.label}
                              </span>
                              <button
                                type="button"
                                onClick={() => {
                                  void navigator.clipboard.writeText(item.cmd);
                                  setCopiedRevertKey(item.key);
                                  window.setTimeout(() => setCopiedRevertKey(null), 1800);
                                }}
                                className="inline-flex items-center gap-1 rounded border border-line bg-card px-1.5 py-0.5 text-[10.5px] font-medium text-mid hover:text-ink"
                              >
                                {copiedRevertKey === item.key ? (
                                  <Check className="h-3 w-3 text-positive" strokeWidth={1.75} />
                                ) : (
                                  <Copy className="h-3 w-3" strokeWidth={1.75} />
                                )}
                                {copiedRevertKey === item.key
                                  ? copy.common.copied
                                  : copy.common.copy}
                              </button>
                            </div>
                            <code className="block overflow-x-auto font-mono-tabular text-[11px] text-ink">
                              {item.cmd}
                            </code>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {/* Embedded Connected Devices Panel */}
              <div className="border-t border-line pt-4">
                <EnrolledDevicesPanel
                  mode="self"
                  userId={currentCtx.user.userId}
                  userRole={currentCtx.user.role}
                  maxDevicesPerUser={maxDevicesPerUser}
                  initialDevices={portalMe?.enrolledDevices}
                  onDeviceRevoked={() => void loadHierarchy(true, selectedUserId || undefined)}
                />
              </div>
            </div>
          )}
        </section>
      ) : null}

      {/* ================================================================= */}
      {/* 3B) MONITOR USAGE IN IDE & TERMINAL (v1.1.0 DISCOVERY CARD)       */}
      {/* ================================================================= */}
      {zeroExposureEnabled
        ? (() => {
            const um = USAGE_MONITOR_COPY[locale];
            return (
              <section
                aria-label={um.title}
                data-testid="portal-usage-monitor-discovery"
                className="preline-card space-y-4 p-5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-3.5">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Activity className="h-4 w-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
                      <h2 className="text-[15px] font-semibold text-ink">{um.title}</h2>
                    </div>
                    <p className="mt-0.5 text-xs text-mid">{um.subtitle}</p>
                  </div>
                  <StatusTag label={um.zeroExtraLoginTag} tone="healthy" mono />
                </div>

                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  {/* Antigravity IDE / VS Code Extension (v1.1.0) */}
                  <div className="flex flex-col justify-between space-y-3 rounded-xl border border-line bg-paper p-4">
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Puzzle
                            className="h-4 w-4 shrink-0 text-plot"
                            strokeWidth={1.75}
                            aria-hidden="true"
                          />
                          <h3 className="text-[13.5px] font-semibold text-ink">{um.ideTitle}</h3>
                        </div>
                        <StatusTag label="agy-connect.vsix v1.1.0" tone="cobalt" mono />
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-card px-3 py-2 text-[11.5px]">
                        <span className="text-muted">{um.statusBarPreviewLabel}</span>
                        <code className="rounded bg-well px-2 py-0.5 font-mono-tabular text-[11px] font-medium text-ink">
                          AGY $spend/$cap · tok/s
                        </code>
                      </div>

                      <ul className="space-y-2 text-xs leading-relaxed text-mid">
                        <li className="flex items-start gap-2">
                          <span
                            className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-plot"
                            aria-hidden="true"
                          />
                          <span>
                            <strong className="font-semibold text-ink">{um.ideStatusBarLead}:</strong>{' '}
                            {um.ideStatusBarBody}
                          </span>
                        </li>
                        <li className="flex items-start gap-2">
                          <span
                            className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-plot"
                            aria-hidden="true"
                          />
                          <span>
                            <strong className="font-semibold text-ink">{um.ideSidebarLead}:</strong>{' '}
                            {um.ideSidebarBody}
                          </span>
                        </li>
                        <li className="flex items-start gap-2">
                          <span
                            className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-plot"
                            aria-hidden="true"
                          />
                          <span>
                            <strong className="font-semibold text-ink">{um.ideAlertsLead}:</strong>{' '}
                            {um.ideAlertsBody}
                          </span>
                        </li>
                      </ul>
                    </div>

                    <p className="border-t border-line pt-2.5 text-[11px] leading-relaxed text-muted">
                      {um.ideSharedProxyNote}
                    </p>
                  </div>

                  {/* Terminal & AGY CLI (v1.1.0) */}
                  <div className="flex flex-col justify-between space-y-3 rounded-xl border border-line bg-paper p-4">
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Terminal
                            className="h-4 w-4 shrink-0 text-plot"
                            strokeWidth={1.75}
                            aria-hidden="true"
                          />
                          <h3 className="text-[13.5px] font-semibold text-ink">{um.cliTitle}</h3>
                        </div>
                        <StatusTag label="agy-connect v1.1.0" tone="neutral" mono />
                      </div>

                      <div className="space-y-2">
                        {um.cliCommands.map((item) => {
                          const isCopied = copiedMonitorCmd === item.id;
                          return (
                            <div
                              key={item.id}
                              className="rounded-lg border border-line bg-card px-3 py-2"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[11px] font-medium text-mid">
                                  {item.label}
                                </span>
                                <button
                                  type="button"
                                  data-testid={`btn-copy-usage-cmd-${item.id}`}
                                  aria-label={`${copy.common.copy}: ${item.cmd}`}
                                  onClick={() => {
                                    void navigator.clipboard.writeText(item.cmd);
                                    setCopiedMonitorCmd(item.id);
                                    window.setTimeout(() => {
                                      setCopiedMonitorCmd((prev) =>
                                        prev === item.id ? null : prev,
                                      );
                                    }, 1800);
                                  }}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-well px-2 py-0.5 text-[10.5px] font-medium text-mid transition-colors hover:border-line-strong hover:text-ink"
                                >
                                  {isCopied ? (
                                    <Check
                                      className="h-3 w-3 text-positive"
                                      strokeWidth={1.75}
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <Copy className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                                  )}
                                  <span>{isCopied ? copy.common.copied : copy.common.copy}</span>
                                </button>
                              </div>
                              <code
                                data-testid={`portal-usage-cmd-${item.id}`}
                                className="mt-1 block overflow-x-auto font-mono-tabular text-[11.5px] font-medium text-ink"
                              >
                                {item.cmd}
                              </code>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    <p className="border-t border-line pt-2.5 text-[11px] leading-relaxed text-muted">
                      {um.cliFootnote}
                    </p>
                  </div>
                </div>
              </section>
            );
          })()
        : null}

      {/* ================================================================= */}
      {/* 4) PERSONAL USAGE BREAKDOWN, COACHING & TOP-UP HISTORY            */}
      {/* ================================================================= */}
      {(() => {
        const s = myUsage?.summary;
        const totalTokens = s?.totalTokens ?? 0;
        const totalUsd = s?.totalUsd ?? 0;
        const denom = totalUsd > 0 ? totalUsd : totalTokens > 0 ? totalTokens : 1;
        const pct = (usdVal: number, tokVal: number) =>
          totalUsd > 0
            ? (usdVal / denom) * 100
            : totalTokens > 0
              ? (tokVal / denom) * 100
              : 0;
        const uncachedPct = pct(s?.inputCostUsd ?? 0, s?.uncachedInputTokens ?? 0);
        const cachedPct = pct(s?.cachedInputCostUsd ?? 0, s?.cachedInputTokens ?? 0);
        const outputPct = pct(s?.outputCostUsd ?? 0, s?.outputTokens ?? 0);
        const thinkingPct = pct(s?.thinkingCostUsd ?? 0, s?.thinkingTokens ?? 0);
        const tpmLimit = myUsage?.scope.tpmLimit ?? currentCtx.user.policy?.tpmLimit ?? null;
        const rpmLimit = myUsage?.scope.rpmLimit ?? currentCtx.user.policy?.rpmLimit ?? null;
        const maxParallel =
          myUsage?.scope.maxParallelRequests ??
          currentCtx.user.policy?.maxParallelRequests ??
          null;
        const hasVelocityLimits =
          tpmLimit !== null || rpmLimit !== null || maxParallel !== null;

        return (
          <section
            aria-label={tp.tokenBreakdownTitle}
            data-testid="portal-token-breakdown"
            className="ledger-surface space-y-3 p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-[13.5px] font-semibold text-ink-primary">
                  {tp.tokenBreakdownTitle}
                </h2>
                <p className="text-[11.5px] text-ink-muted">{tp.tokenBreakdownSubtitle}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2 font-mono-tabular text-[11px]">
                <StatusTag
                  label={`${formatTokens(totalTokens)} tok · ${s?.requestCount ?? 0} req`}
                  tone="neutral"
                  mono
                />
                {(s?.cacheSavingsUsd ?? 0) > 0 ? (
                  <StatusTag
                    label={`Cache saved ${fmtPortalMoney(s?.cacheSavingsUsd ?? 0)}`}
                    tone="healthy"
                    mono
                  />
                ) : null}
                {hasVelocityLimits ? (
                  <StatusTag
                    label={[
                      tpmLimit !== null ? `${formatTokens(tpmLimit)} TPM` : null,
                      rpmLimit !== null ? `${rpmLimit} RPM` : null,
                      maxParallel !== null ? `${maxParallel} parallel` : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    tone="cobalt"
                    mono
                  />
                ) : null}
              </div>
            </div>

            <div className="flex h-5 w-full gap-1">
              {totalTokens === 0 ? (
                <div className="h-full w-full rounded-md bg-well" />
              ) : (
                <>
                  {uncachedPct > 0 ? (
                    <div
                      style={{ flexGrow: Math.max(2, uncachedPct) }}
                      className="h-full rounded-md bg-blue-5 hatch"
                      title={`Uncached Input: ${fmtPortalMoney(s?.inputCostUsd ?? 0, isPortalUsd ? 4 : undefined)}`}
                    />
                  ) : null}
                  {outputPct > 0 ? (
                    <div
                      style={{ flexGrow: Math.max(2, outputPct) }}
                      className="h-full rounded-md bg-blue-4 hatch"
                      title={`Output: ${fmtPortalMoney(s?.outputCostUsd ?? 0, isPortalUsd ? 4 : undefined)}`}
                    />
                  ) : null}
                  {thinkingPct > 0 ? (
                    <div
                      style={{ flexGrow: Math.max(2, thinkingPct) }}
                      className="h-full rounded-md bg-blue-3 hatch"
                      title={`Thinking: ${fmtPortalMoney(s?.thinkingCostUsd ?? 0, isPortalUsd ? 4 : undefined)}`}
                    />
                  ) : null}
                  {cachedPct > 0 ? (
                    <div
                      style={{ flexGrow: Math.max(2, cachedPct) }}
                      className="h-full rounded-md bg-blue-2 hatch"
                      title={`Cached Input: ${fmtPortalMoney(s?.cachedInputCostUsd ?? 0, isPortalUsd ? 4 : undefined)}`}
                    />
                  ) : null}
                </>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <div className="rounded-lg border border-line bg-paper p-3">
                <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-mid">
                  <span className="size-2.5 rounded-[3px] bg-blue-5" />
                  <span>Uncached Input</span>
                </div>
                <p
                  title={formatUsdSubtitle(s?.inputCostUsd ?? 0, 4) ?? undefined}
                  className="mt-1 font-mono-tabular text-sm font-semibold text-ink"
                >
                  {fmtPortalMoney(s?.inputCostUsd ?? 0, isPortalUsd ? 4 : undefined)}
                </p>
                <p className="font-mono-tabular text-[11px] text-muted">
                  {formatTokens(s?.uncachedInputTokens ?? 0)} tokens
                </p>
              </div>

              <div className="rounded-lg border border-line bg-paper p-3">
                <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-mid">
                  <span className="size-2.5 rounded-[3px] bg-blue-4" />
                  <span>Output</span>
                </div>
                <p
                  title={formatUsdSubtitle(s?.outputCostUsd ?? 0, 4) ?? undefined}
                  className="mt-1 font-mono-tabular text-sm font-semibold text-ink"
                >
                  {fmtPortalMoney(s?.outputCostUsd ?? 0, isPortalUsd ? 4 : undefined)}
                </p>
                <p className="font-mono-tabular text-[11px] text-muted">
                  {formatTokens(s?.outputTokens ?? 0)} tokens
                </p>
              </div>

              <div className="rounded-lg border border-line bg-paper p-3">
                <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-mid">
                  <span className="size-2.5 rounded-[3px] bg-blue-3" />
                  <span>Thinking / Reasoning</span>
                </div>
                <p
                  title={formatUsdSubtitle(s?.thinkingCostUsd ?? 0, 4) ?? undefined}
                  className="mt-1 font-mono-tabular text-sm font-semibold text-ink"
                >
                  {fmtPortalMoney(s?.thinkingCostUsd ?? 0, isPortalUsd ? 4 : undefined)}
                </p>
                <p className="font-mono-tabular text-[11px] text-muted">
                  {formatTokens(s?.thinkingTokens ?? 0)} tokens
                </p>
              </div>

              <div className="rounded-lg border border-line bg-paper p-3">
                <div className="flex items-center justify-between gap-1 text-[11.5px] font-medium text-mid">
                  <span className="flex items-center gap-1.5">
                    <span className="size-2.5 rounded-[3px] bg-blue-2" />
                    <span>Cached Input</span>
                  </span>
                  <span className="rounded bg-positive-soft px-1 py-0.5 font-mono-tabular text-[10px] font-semibold text-positive">
                    {formatPercent(s?.cacheHitRatePct ?? 0)} hit
                  </span>
                </div>
                <p
                  title={formatUsdSubtitle(s?.cachedInputCostUsd ?? 0, 4) ?? undefined}
                  className="mt-1 font-mono-tabular text-sm font-semibold text-ink"
                >
                  {fmtPortalMoney(s?.cachedInputCostUsd ?? 0, isPortalUsd ? 4 : undefined)}
                </p>
                <p className="font-mono-tabular text-[11px] text-muted">
                  {formatTokens(s?.cachedInputTokens ?? 0)} tok · saved{' '}
                  {fmtPortalMoney(s?.cacheSavingsUsd ?? 0, isPortalUsd ? 3 : undefined)}
                </p>
              </div>
            </div>
          </section>
        );
      })()}

      {/* Spend Pace & Cost Coaching */}
      {portalMe?.coaching ? (
        <section
          aria-label={tp.coachingTitle}
          data-testid="portal-cost-coaching"
          className="ledger-surface space-y-4 p-5"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="flex items-center gap-1.5 text-[14px] font-semibold text-ink">
                <TrendingUp className="size-4 text-plot" strokeWidth={1.75} />
                {tp.coachingTitle}
              </h2>
              <p className="mt-0.5 text-[12px] text-muted">{tp.coachingSubtitle}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2 font-mono-tabular text-[12px]">
              <span
                title={formatUsdSubtitle(portalMe.coaching.projectedEomUsd, 2) ?? undefined}
                className="rounded-md bg-well px-2 py-0.5 text-ink"
              >
                Month-end forecast{' '}
                <strong>{fmtPortalMoney(portalMe.coaching.projectedEomUsd)}</strong>
              </span>
              {portalMe.coaching.projectedCrossingDate ? (
                <span className="rounded-md bg-status-alert-bg px-2 py-0.5 font-semibold text-status-alert">
                  {portalMe.coaching.projectedCrossingKind === 'hard_stop'
                    ? `Reaches the cap around ${formatShortDate(portalMe.coaching.projectedCrossingDate)}`
                    : `Lower-cost models start around ${formatShortDate(portalMe.coaching.projectedCrossingDate)}`}
                </span>
              ) : null}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <div className="rounded-xl border border-line bg-paper p-4 lg:col-span-5">
              <div className="flex items-center justify-between text-[11.5px] text-mid">
                <span className="font-medium text-ink">14-day daily spend</span>
                <span className="font-mono-tabular text-muted">
                  Cache {formatPercent(portalMe.coaching.personalCacheHitRatePct)}
                  {portalMe.coaching.teamAvgCacheHitPct !== null
                    ? ` (Team ${formatPercent(portalMe.coaching.teamAvgCacheHitPct)})`
                    : ''}
                </span>
              </div>
              {(() => {
                const bars = portalMe.coaching.dailyBurn14d;
                const maxUsd = Math.max(0.01, ...bars.map((b) => b.spendUsd));
                return (
                  <div className="mt-3 flex h-16 items-end gap-1">
                    {bars.map((b) => {
                      const barPct =
                        b.spendUsd > 0 ? Math.max(8, Math.round((b.spendUsd / maxUsd) * 100)) : 4;
                      return (
                        <div
                          key={b.date}
                          title={`${b.date}: ${fmtPortalMoney(b.spendUsd, isPortalUsd ? 3 : undefined)} (${b.requests} req)`}
                          className="flex h-full flex-1 items-end rounded-sm bg-well/60"
                        >
                          <span
                            style={{ height: `${barPct}%` }}
                            className={`w-full rounded-sm ${b.spendUsd > 0 ? 'bg-blue-4' : 'bg-line'}`}
                          />
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
              <div className="mt-1.5 flex justify-between font-mono-tabular text-[10.5px] text-muted">
                <span>{portalMe.coaching.dailyBurn14d[0]?.date.slice(5) ?? ''}</span>
                <span>Today</span>
              </div>
            </div>

            <div className="space-y-4 lg:col-span-7">
              <BarOverlayLeaderboard
                title="My top cost-driving models (MTD)"
                subtitle="Proportional share of your monthly spend across models"
                columns={['Model', 'Spend', 'Share']}
                emptyText="No personal inference requests recorded this billing cycle yet."
                rows={portalMe.coaching.topModels.map((m) => ({
                  id: m.modelId,
                  label: m.displayName,
                  sublabel: `${m.requestSharePct.toFixed(0)}% reqs`,
                  sharePct: m.spendSharePct,
                  primaryValue: fmtPortalMoney(m.spendUsd, isPortalUsd ? 3 : undefined),
                  secondaryValue: `${m.spendSharePct.toFixed(0)}%`,
                }))}
              />

              {(portalMe.effectiveAllowedModels && portalMe.effectiveAllowedModels.length > 0) ||
              (portalMe.coaching.topTools && portalMe.coaching.topTools.length > 0) ? (
                <div className="space-y-3 rounded-xl border border-line bg-paper p-4">
                  {portalMe.effectiveAllowedModels && portalMe.effectiveAllowedModels.length > 0 ? (
                    <div>
                      <h3 className="text-[11.5px] font-semibold tracking-wide text-muted uppercase">
                        Allowed models ({portalMe.effectiveAllowedModels.length})
                      </h3>
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {portalMe.effectiveAllowedModels.map((m) => (
                          <span
                            key={m.modelId}
                            className="rounded-md border border-line bg-card px-2 py-0.5 font-mono-tabular text-[11px] text-ink"
                          >
                            {m.modelId}
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {portalMe.coaching.topTools && portalMe.coaching.topTools.length > 0 ? (
                    <div
                      className={
                        portalMe.effectiveAllowedModels &&
                        portalMe.effectiveAllowedModels.length > 0
                          ? 'border-t border-line pt-2.5'
                          : ''
                      }
                    >
                      <h3 className="text-[11.5px] font-semibold tracking-wide text-muted uppercase">
                        Top tools used (30D)
                      </h3>
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {portalMe.coaching.topTools.map((t) => (
                          <span
                            key={t.toolName}
                            className="inline-flex items-center gap-1.5 rounded-md border border-line bg-card px-2 py-0.5 font-mono-tabular text-[11px] text-ink"
                          >
                            <span>{t.toolName}</span>
                            <span className="text-muted">{t.invocations}×</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          {portalMe.coaching.tips.length > 0 ? (
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
              {portalMe.coaching.tips.map((tip) => (
                <div
                  key={tip.id}
                  className={`rounded-lg border px-3.5 py-2.5 text-[12px] ${
                    tip.severity === 'warning'
                      ? 'border-status-alert-border bg-status-alert-bg/45 text-ink'
                      : 'border-line bg-paper text-ink'
                  }`}
                >
                  <p className="flex items-center gap-1.5 font-semibold text-ink">
                    {tip.severity === 'warning' ? (
                      <AlertTriangle className="size-3.5 shrink-0 text-status-alert" />
                    ) : null}
                    <span>{tip.title}</span>
                  </p>
                  <p className="mt-0.5 text-[11.5px] leading-relaxed text-mid">{tip.detail}</p>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Recent Requests & Model Activity */}
      {(() => {
        const rr = RECENT_REQUESTS_COPY[locale];
        const recentRequests = portalMe?.recentRequests ?? [];
        return (
          <section
            aria-label={rr.title}
            data-testid="portal-recent-requests"
            className="preline-card overflow-hidden"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3.5">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-[14.5px] font-semibold text-ink">{rr.title}</h2>
                  {recentRequests.length > 0 ? (
                    <span className="rounded-full border border-line bg-well px-2 py-0.5 font-mono-tabular text-[11px] font-medium text-mid">
                      {recentRequests.length}
                    </span>
                  ) : null}
                </div>
                <p className="mt-0.5 text-xs text-mid">{rr.subtitle}</p>
              </div>
              {portalDisplayCurrency !== 'USD' ? (
                <span className="rounded-full border border-line bg-paper px-2.5 py-0.5 font-mono-tabular text-[11px] text-muted">
                  {portalDisplayCurrency}
                </span>
              ) : null}
            </div>

            {recentRequests.length === 0 ? (
              <PrelineEmptyState
                title={rr.emptyTitle}
                description={rr.emptyDescription}
                className="py-8"
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[760px] border-collapse text-left text-xs xl:min-w-0">
                  <thead>
                    <tr>
                      <th className="ledger-th">{rr.colTime}</th>
                      <th className="ledger-th">{rr.colModel}</th>
                      <th className="ledger-th text-right">{rr.colTokens}</th>
                      <th className="ledger-th text-right">{rr.colCost}</th>
                      <th className="ledger-th text-right">{rr.colLatency}</th>
                      <th className="ledger-th text-right">{rr.colTrace}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {recentRequests.slice(0, 20).map((req, idx) => {
                      const isDowngraded =
                        req.budgetAction === 'downgraded' ||
                        (Boolean(req.servedModel) &&
                          Boolean(req.requestedModel) &&
                          req.servedModel !== req.requestedModel);
                      const isBlocked = req.budgetAction === 'blocked';
                      const shortTrace = req.traceId ? req.traceId.slice(0, 8) : '—';
                      return (
                        <tr
                          key={req.traceId ? `${req.traceId}-${idx}` : `${req.timestamp}-${idx}`}
                          data-testid="portal-recent-request-row"
                          className="transition-colors hover:bg-surface-hover"
                        >
                          <td className="whitespace-nowrap px-4 py-2.5 font-mono-tabular text-[11.5px] text-mid">
                            {formatDateTime(req.timestamp)}
                          </td>
                          <td className="px-4 py-2.5">
                            <div className="flex flex-wrap items-center gap-1.5 font-mono-tabular text-[11.5px]">
                              {isDowngraded ? (
                                <>
                                  <span className="text-muted line-through">
                                    {req.requestedModel}
                                  </span>
                                  <ArrowRight
                                    className="size-3 shrink-0 text-muted"
                                    strokeWidth={1.75}
                                    aria-hidden="true"
                                  />
                                  <span className="font-medium text-ink">{req.servedModel}</span>
                                  <span className="rounded-full border border-status-downgraded-border bg-status-downgraded-bg px-1.5 py-0.25 font-sans text-[10px] font-medium text-status-downgraded">
                                    {rr.downgradedPill}
                                  </span>
                                </>
                              ) : (
                                <>
                                  <span className="font-medium text-ink">
                                    {req.servedModel || req.requestedModel}
                                  </span>
                                  {isBlocked ? (
                                    <span className="rounded-full border border-status-blocked-border bg-status-blocked-bg px-1.5 py-0.25 font-sans text-[10px] font-medium text-status-blocked">
                                      {rr.blockedPill}
                                    </span>
                                  ) : null}
                                </>
                              )}
                            </div>
                            {req.clientSurface ? (
                              <span className="mt-0.5 block text-[10.5px] text-muted">
                                {req.clientSurface}
                              </span>
                            ) : null}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono-tabular text-[11.5px] text-mid">
                            <span className="text-ink">{formatTokens(req.inputTokens)}</span>
                            <span className="mx-1 text-muted">/</span>
                            <span className="text-ink">{formatTokens(req.outputTokens)}</span>
                            <span className="mx-1 text-muted">/</span>
                            <span className={req.cachedInputTokens > 0 ? 'text-positive' : 'text-muted'}>
                              {formatTokens(req.cachedInputTokens)}
                            </span>
                          </td>
                          <td
                            title={formatUsdSubtitle(req.costUsd, 4) ?? undefined}
                            className="whitespace-nowrap px-4 py-2.5 text-right font-mono-tabular font-semibold text-ink"
                          >
                            {fmtPortalMoney(req.costUsd, isPortalUsd ? 4 : undefined)}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono-tabular text-[11.5px] text-mid">
                            <span className="text-ink">
                              {req.latencyMs > 0 ? formatLatency(req.latencyMs) : '—'}
                            </span>
                            <span className="ml-1.5 text-[11px] text-muted">
                              {req.tokensPerSec > 0 ? `${Math.round(req.tokensPerSec)} tok/s` : ''}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono-tabular text-[11px] text-muted">
                            <span title={req.traceId || undefined}>{shortTrace}</span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        );
      })()}

      {/* My Top-Up Requests History */}
      <section className="ledger-surface overflow-hidden" data-testid="portal-topups-history">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3.5">
          <div>
            <h2 className="text-[14.5px] font-semibold text-ink-primary">
              {tp.topupsHistoryTitle} ({(portalMe?.recentTopups ?? []).length})
            </h2>
            <p className="text-xs text-ink-secondary">{tp.topupsHistorySubtitle}</p>
          </div>
          <button
            type="button"
            onClick={() => setTopUpTarget(defaultTopUpTarget)}
            className="ledger-btn-secondary text-xs"
          >
            <PlusCircle className="h-3.5 w-3.5" />
            {primaryTopUpBtnLabel}
          </button>
        </div>
        {(portalMe?.recentTopups ?? []).length === 0 ? (
          <p className="px-5 py-6 text-center text-xs text-ink-muted">{tp.topupsEmpty}</p>
        ) : (
          <div className="divide-y divide-border text-xs">
            {(portalMe?.recentTopups ?? []).slice(0, 8).map((req) => (
              <div
                key={req.requestId}
                className="flex flex-wrap items-start justify-between gap-3 px-5 py-3"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      title={formatUsdSubtitle(req.requestedUsd, 2) ?? undefined}
                      className="font-mono-tabular font-semibold text-ink-primary"
                    >
                      +{fmtPortalMoney(req.requestedUsd)} · {req.durationDays}d
                    </span>
                    <TopUpStatusTag status={req.status} />
                    <span className="text-[11px] text-ink-muted">{req.scopeName}</span>
                  </div>
                  <p className="text-ink-secondary">{req.justification}</p>
                  {req.decisionNote ? (
                    <p className="text-[11px] text-ink-muted">
                      Note: <span className="text-ink-secondary">{req.decisionNote}</span>
                    </p>
                  ) : null}
                </div>
                <div className="shrink-0 text-right font-mono-tabular text-[11px] text-ink-muted">
                  <div>{formatDateTime(req.createdAt)}</div>
                  {req.expiresAt ? (
                    <div>
                      {copy.common.expires} {formatDateTime(req.expiresAt)}
                    </div>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ================================================================= */}
      {/* 5) SINGLE COLLAPSED "ADVANCED / LEGACY ACCESS" DISCLOSURE         */}
      {/*    Completely hidden when isGovCitizenProfile || !allowPhase1Keys */}
      {/* ================================================================= */}
      {showAdvancedLegacyAccess ? (
        <section
          data-testid="portal-advanced-legacy-access"
          className="ledger-surface overflow-hidden"
        >
          <button
            type="button"
            id="portal-advanced-legacy-toggle"
            data-testid="portal-advanced-legacy-toggle"
            aria-expanded={advancedLegacyOpen}
            onClick={() => setAdvancedLegacyOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left transition-colors hover:bg-surface-hover"
          >
            <div className="flex items-center gap-2.5">
              <SlidersHorizontal className="h-4 w-4 text-muted" strokeWidth={1.75} />
              <div>
                <h2 className="text-[13.5px] font-semibold text-ink">{tp.advancedLegacyTitle}</h2>
                <p className="text-[11.5px] text-muted">{tp.advancedLegacySubtitle}</p>
              </div>
            </div>
            {advancedLegacyOpen ? (
              <ChevronDown className="h-4 w-4 shrink-0 text-muted" />
            ) : (
              <ChevronRight className="h-4 w-4 shrink-0 text-muted" />
            )}
          </button>

          {advancedLegacyOpen ? (
            <div className="space-y-6 border-t border-line p-5">
              {/* Legacy Phase 1 Static Virtual Keys & MDM Downloads */}
              <div className="space-y-4" data-testid="portal-phase1">
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <KeyRound className="h-4 w-4 text-accent" />
                      <h3 className="text-[14px] font-semibold text-ink-primary">
                        Personal Static Virtual Keys (Testing / POC Only)
                      </h3>
                    </div>
                    <p className="mt-0.5 text-xs text-ink-secondary">
                      Temporary expiring key for pilot evaluation. Prefer the hardware-bound
                      connection above for everyday use.
                    </p>
                  </div>
                  <StatusTag label="TESTING / POC ONLY" tone="alert" mono />
                </div>

                <form
                  onSubmit={handleGeneratePhase1Key}
                  className="grid grid-cols-1 items-end gap-3 sm:grid-cols-12"
                >
                  <div className="sm:col-span-6">
                    <label htmlFor="portal-key-alias" className="ledger-label">
                      Workstation / Key Alias
                    </label>
                    <input
                      id="portal-key-alias"
                      data-testid="portal-key-alias"
                      type="text"
                      required
                      value={keyAlias}
                      onChange={(e) => setKeyAlias(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <label htmlFor="portal-key-ttl" className="ledger-label">
                      Expiry TTL
                    </label>
                    <select
                      id="portal-key-ttl"
                      value={durationDays}
                      onChange={(e) => setDurationDays(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    >
                      <option value="7">7 days</option>
                      <option value="14">14 days</option>
                      <option value="30">30 days</option>
                      <option value="60">60 days</option>
                      <option value="90">90 days</option>
                    </select>
                  </div>
                  <div className="sm:col-span-3">
                    <button
                      type="submit"
                      id="btn-generate-personal-key"
                      data-testid="btn-generate-personal-key"
                      disabled={issuingKey || currentCtx.user.userStatus !== 'active'}
                      className="ledger-btn-primary h-9 w-full text-xs"
                    >
                      {issuingKey ? 'Minting…' : 'Generate Key'}
                    </button>
                  </div>
                </form>

                {issuedResult ? (
                  <div
                    data-testid="portal-issued-key-box"
                    className="rounded-lg border border-status-healthy-border bg-status-healthy-bg/65 p-3.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-status-healthy">
                        New Virtual Key Issued (Copy Now — Displayed Once)
                      </span>
                      <span className="font-mono-tabular text-[11px] text-ink-secondary">
                        Expires {formatDateTime(issuedResult.expiresAt)}
                      </span>
                    </div>
                    <div className="mt-2 flex items-center gap-2">
                      <code className="flex-1 truncate rounded border border-border bg-surface px-2.5 py-1.5 font-mono-tabular text-xs font-semibold text-ink-primary">
                        {issuedResult.apiKey}
                      </code>
                      <button
                        type="button"
                        id="btn-copy-issued-key"
                        onClick={() => {
                          void navigator.clipboard.writeText(issuedResult.apiKey);
                          setCopiedKey(true);
                          window.setTimeout(() => setCopiedKey(false), 1800);
                        }}
                        className="ledger-btn-secondary shrink-0 px-2.5 py-1.5 text-xs"
                      >
                        {copiedKey ? (
                          <Check className="h-3.5 w-3.5 text-status-healthy" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                        {copiedKey ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                  </div>
                ) : null}

                {/* Static Key Setup Commands + MDM Downloads */}
                <div className="overflow-hidden rounded-lg border border-border">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle px-3.5 py-2">
                    <div
                      role="tablist"
                      aria-label="Legacy setup platform"
                      className="inline-flex max-w-full overflow-x-auto whitespace-nowrap no-scrollbar rounded-lg border border-line bg-well p-0.5"
                    >
                      {(['unix', 'windows', 'jetbrains'] as SetupOsTab[]).map((tab) => (
                        <button
                          key={tab}
                          type="button"
                          id={`portal-setup-${tab}`}
                          role="tab"
                          aria-selected={setupOs === tab}
                          onClick={() => setSetupOs(tab)}
                          className={`shrink-0 rounded-md px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors ${
                            setupOs === tab
                              ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                              : 'text-mid hover:text-ink'
                          }`}
                        >
                          {setupCommands[tab].label}
                        </button>
                      ))}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        id="btn-download-user-config-json"
                        data-testid="btn-download-user-config-json"
                        onClick={handleDownloadUserConfigJson}
                        className="ledger-btn-secondary px-2 py-1 text-[11px]"
                      >
                        <Download className="h-3 w-3" />
                        Download User config.json
                      </button>
                      <button
                        type="button"
                        id="btn-download-mdm-json"
                        data-testid="btn-download-mdm-json"
                        disabled={downloadingMdm}
                        onClick={() => void handleDownloadMdmConfig('phase1')}
                        className="ledger-btn-secondary px-2 py-1 text-[11px]"
                      >
                        <Download className="h-3 w-3" />
                        {downloadingMdm ? 'Downloading…' : 'MDM admin_settings.json'}
                      </button>
                      <button
                        type="button"
                        id="btn-copy-setup-cmd"
                        onClick={() => {
                          void navigator.clipboard.writeText(setupCommands[setupOs].code);
                          setCopiedCmd(true);
                          window.setTimeout(() => setCopiedCmd(false), 1800);
                        }}
                        className="ledger-btn-secondary px-2 py-1 text-[11px]"
                      >
                        {copiedCmd ? (
                          <Check className="h-3 w-3 text-status-healthy" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        {copiedCmd ? 'Copied' : 'Copy Command'}
                      </button>
                    </div>
                  </div>
                  <div className="bg-paper p-3.5">
                    <p className="mb-2 text-[11.5px] text-ink-secondary">
                      {setupCommands[setupOs].note}
                    </p>
                    <pre className="overflow-x-auto font-mono-tabular text-[11.5px] leading-relaxed text-ink-primary">
                      {setupCommands[setupOs].code}
                    </pre>
                  </div>
                </div>

                {/* Personal Issued Keys List */}
                <div>
                  <p className="mb-2 text-xs font-semibold text-ink-secondary">
                    Your Issued Keys ({userKeys.length})
                  </p>
                  {userKeys.length === 0 ? (
                    <p className="rounded-lg border border-border bg-surface-subtle/40 px-3.5 py-3 text-xs text-ink-muted">
                      No static keys issued for {currentCtx.user.displayName}.
                    </p>
                  ) : (
                    <div className="divide-y divide-border rounded-lg border border-border text-xs">
                      {userKeys.slice(0, 5).map((k) => (
                        <div
                          key={k.keyId}
                          className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
                        >
                          <div className="flex items-center gap-2">
                            <span className="font-mono-tabular font-semibold text-ink-primary">
                              {k.keyPrefix}…
                            </span>
                            <span className="text-ink-secondary">{k.keyAlias}</span>
                            <StatusTag
                              label={k.authPhase === 'phase2_broker' ? '4h Ephemeral' : 'Static Key'}
                              tone={k.authPhase === 'phase2_broker' ? 'cobalt' : 'neutral'}
                              mono
                            />
                          </div>
                          <div className="flex items-center gap-2 font-mono-tabular text-[11px] text-ink-muted">
                            {k.revokedAt ? (
                              <StatusTag label="REVOKED" tone="blocked" mono />
                            ) : (
                              <>
                                <span>Expires {formatDateTime(k.expiresAt)}</span>
                                <button
                                  type="button"
                                  id={`portal-revoke-key-${k.keyId}`}
                                  onClick={() => void handleRevokeSingleKey(k.keyId)}
                                  className="rounded border border-status-blocked-border bg-status-blocked-bg/70 px-1.5 py-0.5 text-[10.5px] font-medium text-status-blocked hover:bg-status-blocked-bg"
                                >
                                  Revoke
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Legacy Python Loopback Helper & Phase 2 MDM Download */}
              <div className="space-y-4 border-t border-line pt-5" data-testid="portal-phase2">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <Terminal className="h-4 w-4 text-accent" />
                      <h3 className="text-[14px] font-semibold text-ink-primary">
                        Legacy Python Local Helper (127.0.0.1:8787)
                      </h3>
                    </div>
                    <p className="mt-0.5 text-xs text-ink-secondary">
                      Exchanges an OIDC JWT via{' '}
                      <code className="font-mono-tabular">POST /api/v1/auth/exchange</code> for a
                      4-hour memory-only key.
                    </p>
                  </div>
                  <StatusTag label="LEGACY PYTHON HELPER" tone="neutral" mono />
                </div>

                {isDemoSeed ? (
                  <>
                    <button
                      type="button"
                      id="btn-test-phase2-broker"
                      data-testid="btn-test-phase2-broker"
                      disabled={exchanging || currentCtx.user.userStatus !== 'active'}
                      onClick={() => void handleTestPhase2Exchange()}
                      className="ledger-btn-secondary w-full py-2 text-xs"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${exchanging ? 'animate-spin' : ''}`} />
                      {exchanging
                        ? 'Exchanging OIDC Token…'
                        : 'Test Local OIDC Exchange (Mint 4h Key)'}
                    </button>

                    {brokerResult ? (
                      <div
                        data-testid="portal-broker-result"
                        className="space-y-2.5 rounded-lg border border-accent-border bg-accent-subtle/60 p-3.5 text-xs"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-blue-5">
                            Ephemeral 4-Hour Key Active
                          </span>
                          <span className="font-mono-tabular text-[11px] font-semibold text-blue-5">
                            TTL {brokerResult.ttlSeconds.toLocaleString()}s
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <code className="flex-1 truncate rounded border border-border bg-surface px-2.5 py-1.5 font-mono-tabular text-xs font-semibold text-ink-primary">
                            {brokerResult.ephemeralKey}
                          </code>
                          <button
                            type="button"
                            id="btn-copy-broker-key"
                            onClick={() => {
                              void navigator.clipboard.writeText(brokerResult.ephemeralKey);
                              setCopiedBroker(true);
                              window.setTimeout(() => setCopiedBroker(false), 1800);
                            }}
                            className="ledger-btn-secondary shrink-0 px-2.5 py-1.5 text-xs"
                          >
                            {copiedBroker ? (
                              <Check className="h-3.5 w-3.5 text-status-healthy" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                            {copiedBroker ? 'Copied' : 'Copy'}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-paper p-3 text-xs">
                    <span className="flex items-center gap-1.5 text-ink-secondary">
                      <ShieldCheck className="h-3.5 w-3.5 text-plot" />
                      Download MDM profile pointing Antigravity to{' '}
                      <code className="font-mono-tabular text-ink">http://127.0.0.1:8787</code>.
                    </span>
                    <button
                      type="button"
                      id="btn-download-phase2-mdm"
                      disabled={downloadingPhase2Mdm}
                      onClick={() => void handleDownloadMdmConfig('phase2')}
                      className="ledger-btn-secondary px-2.5 py-1 text-[11px]"
                    >
                      <Download className="h-3 w-3" />
                      {downloadingPhase2Mdm ? 'Downloading…' : 'Download Phase 2 admin_settings.json'}
                    </button>
                  </div>
                )}

                <div className="rounded-lg border border-line bg-paper p-3.5">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <p className="text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
                      Run Python Local Helper
                    </p>
                    <button
                      type="button"
                      id="btn-copy-phase2-helper"
                      onClick={() => {
                        void navigator.clipboard.writeText(phase2LaunchCommand);
                        setCopiedHelperCmd(true);
                        window.setTimeout(() => setCopiedHelperCmd(false), 1800);
                      }}
                      className="ledger-btn-secondary px-2 py-0.5 text-[11px]"
                    >
                      {copiedHelperCmd ? (
                        <Check className="h-3 w-3 text-status-healthy" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                      {copiedHelperCmd ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <pre className="overflow-x-auto font-mono-tabular text-[11px] leading-relaxed text-ink-primary">
                    {phase2LaunchCommand}
                  </pre>
                </div>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      <TopUpDrawer
        target={topUpTarget}
        onClose={() => setTopUpTarget(null)}
        onCompleted={() => void loadHierarchy(true, selectedUserId || undefined)}
      />
    </div>
  );
}
