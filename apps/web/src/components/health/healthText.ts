import { formatMs, type ComponentHealthCheck } from '@agy/shared';
import {
  Activity,
  Bell,
  CalendarCheck2,
  ChartColumn,
  Cpu,
  Database,
  KeyRound,
  ScrollText,
  ShieldCheck,
  Users,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import type { RouteInput } from '../../routes';
import { pluralize } from '../../utils/format';
import { formatHumanDateTime, sanitizePlainText } from '../finops/finopsFormat';
import type { Tone } from '../ui/tones';

export type HealthComponent = ComponentHealthCheck;
type Status = HealthComponent['status'];

/** The name of each service, its icon and what it is for. */
const SERVICES: Partial<Record<HealthComponent['id'], { label: string; icon: LucideIcon; purpose: string }>> = {
  postgres: { label: 'Database', icon: Database, purpose: 'Stores users, budgets, settings, and audit logs.' },
  redis: { label: 'Budget cache', icon: Zap, purpose: 'Evaluates every request against its budget within milliseconds.' },
  gateway: { label: 'Gateway', icon: Cpu, purpose: 'Routes workstation requests to configured models.' },
  bigquery_finops: { label: 'Usage warehouse', icon: ChartColumn, purpose: 'Stores one record per request for cost tracking and reporting.' },
  bigquery_soc: { label: 'Audit records', icon: ScrollText, purpose: 'Stores security findings without raw sensitive values.' },
  cloud_trace: { label: 'Traces', icon: Activity, purpose: 'Captures end-to-end timing for each request stage.' },
  model_armor: { label: 'Prompt protection', icon: ShieldCheck, purpose: 'Screens prompts for prompt injection and sensitive data.' },
  idp_sync: { label: 'Directory sync', icon: Users, purpose: 'Syncs users and groups from your identity provider.' },
  provider_credentials: { label: 'Provider keys', icon: KeyRound, purpose: 'Credentials for models hosted outside Google Cloud.' },
  scheduled_checks: { label: 'Scheduled checks', icon: CalendarCheck2, purpose: 'Detects unusual spend and dispatches hourly alerts.' },
  alert_delivery: { label: 'Alert email', icon: Bell, purpose: 'Sends email alerts when budgets approach their thresholds.' },
};

export function serviceInfo(comp: Pick<HealthComponent, 'id'> & { label?: string }) {
  return SERVICES[comp.id] ?? { label: sanitizePlainText(comp.label ?? comp.id), icon: Activity, purpose: '' };
}

export const STATUS_WORDS: Record<Status, { label: string; tone: Tone; dot: string }> = {
  healthy: { label: 'Healthy', tone: 'good', dot: 'var(--good-fill)' },
  degraded: { label: 'Needs attention', tone: 'warn', dot: 'var(--warn-fill)' },
  needs_access: { label: 'Missing permission', tone: 'warn', dot: 'var(--warn-fill)' },
  down: { label: 'Not responding', tone: 'bad', dot: 'var(--bad-fill)' },
  unconfigured: { label: 'Off', tone: 'plain', dot: 'var(--line-strong)' },
};

/** The short line on a tile: how fast it answered, when it last ran, or what is wrong. */
export function tileText(comp: HealthComponent, status: Status, timeZone: string): string {
  if (status !== 'healthy') return STATUS_WORDS[status].label;
  if (comp.latencyMs !== null) return formatMs(comp.latencyMs);
  const last = /\d{4}-\d{2}-\d{2}T[\d:.]+Z/.exec(comp.detail ?? '');
  if (last && (comp.id === 'idp_sync' || comp.id === 'scheduled_checks')) return formatHumanDateTime(last[0], timeZone);
  if (comp.id === 'redis') return 'In memory';
  return 'Healthy';
}

/** What to do when a service is not simply healthy. Null when there is nothing to do. */
export function nextStep(comp: HealthComponent, status: Status): string | null {
  if (status === 'healthy') return null;
  if (status === 'needs_access') {
    return comp.missingRole
      ? `In Google Cloud, grant the console service account the ${comp.missingRole.name} role, then re-run checks.`
      : 'Verify that the console runs under its own service account, then re-run checks.';
  }
  switch (comp.id) {
    case 'postgres':
      return 'Verify that the database is running and reachable from the console, then re-run checks.';
    case 'redis':
      return status === 'down'
        ? 'Verify that the budget cache is running and reachable from both the console and gateway.'
        : 'This typically resolves within a minute. Re-run checks to confirm.';
    case 'gateway':
      return status === 'down'
        ? 'Verify that the gateway service is running and inspect its logs.'
        : 'Configure the gateway URL in deployment settings to route live requests.';
    case 'cloud_trace':
      return status === 'unconfigured' ? 'Configure the Google Cloud project in deployment settings.' : 'Verify that the Cloud Trace API is enabled and the console service account has access to it.';
    case 'scheduled_checks':
      return 'Create or enable the hourly monitoring schedule for this deployment, then re-run checks.';
    case 'alert_delivery':
      return 'Configure a mail server and add alert recipients in notification settings.';
    case 'model_armor':
      return 'Configure a Model Armor template for this deployment and enable prompt protection in Guardrails.';
    case 'idp_sync':
      return status === 'degraded'
        ? 'Verify directory reader permissions and run a dry-run sync in Sign-in settings to restore automatic updates.'
        : 'Connect your identity provider to keep users and groups in sync.';
    case 'provider_credentials':
      return 'Rotate expired provider keys.';
    default:
      return status === 'unconfigured' ? 'Configure an external usage warehouse in Settings for long-term history.' : 'Verify that the table exists and the console service account can read it.';
  }
}

const ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/g;
const PAREN_PLURAL_RE = /\b(\d+)\s+([a-zA-Z]+)\(s\)/g;

/**
 * Turns server probe details into plain language without internal environment variables
 * or infrastructure jargon.
 */
export function formatComponentDetail(comp: HealthComponent, timeZone: string): string {
  const id: string = comp.id;
  const raw = comp.detail ?? '';

  if (id === 'postgres') {
    if (comp.status === 'healthy') return 'Connected and responding normally.';
    return 'Cannot reach the console database. Sign-in, settings, and reports are unavailable.';
  }

  if (id === 'redis') {
    if (raw.toLowerCase().includes('in-memory')) {
      return 'Using local in-memory budget checks for this deployment.';
    }
    if (comp.status === 'healthy') {
      return 'Connected with current budget limits and model lists synced.';
    }
    if (comp.status === 'degraded') {
      return 'Connected, waiting for the initial budget sync to finish.';
    }
    return 'Budget cache is unreachable. Requests are blocked until it recovers.';
  }

  if (id === 'gateway') {
    if (comp.status === 'unconfigured') {
      return 'Running in local simulation mode. No live gateway is connected.';
    }
    if (comp.status === 'healthy') {
      const countMatch = /\((\d+)\s+models?\s+served\)/i.exec(raw);
      return countMatch
        ? `Reachable and serving ${pluralize(Number(countMatch[1]), 'model')}.`
        : 'Reachable and serving requests.';
    }
    return 'The gateway is not responding, so requests cannot reach a model.';
  }

  if (id === 'bigquery_finops') {
    if (comp.status === 'unconfigured') {
      return 'Usage is stored in the console database. Suitable for small or local deployments.';
    }
    return cleanServerText(raw, timeZone);
  }

  if (id === 'bigquery_soc') {
    if (comp.status === 'unconfigured') {
      return 'Security findings are stored in the console database.';
    }
    return cleanServerText(raw, timeZone);
  }

  if (id === 'cloud_trace') {
    if (comp.status === 'unconfigured') {
      return 'Request traces are not collected because no Google Cloud project is configured.';
    }
    return cleanServerText(raw, timeZone);
  }

  if (id === 'model_armor') {
    if (comp.status === 'unconfigured') {
      return /disabled/i.test(raw)
        ? 'Disabled. Prompts are not screened for attacks or sensitive data.'
        : 'Not configured. Prompts are not screened for attacks or sensitive data.';
    }
    if (comp.status === 'needs_access') {
      if (comp.workedLast24h === true) return 'Prompt screening ran in the last 24 hours, but the console lacks permission to read its live status.';
      return comp.workedLast24h === false
        ? 'Some prompts were not screened in the last 24 hours, and the console lacks permission to read diagnostic details.'
        : 'The console lacks permission to read live status. Prompt screening may still be active.';
    }
    const stripped = raw.replace(/\s*\(mode=[^)]+\)\s*/gi, '').trim();
    return cleanServerText(stripped || raw, timeZone);
  }

  if (id === 'idp_sync') {
    if (comp.status === 'unconfigured') {
      return 'Using local accounts. External directory sync is not configured.';
    }
    return cleanServerText(
      raw
        .replace(/\(running in jit_claims_only fallback mode\)/gi, '(updating roles only on sign-in)')
        .replace(/jit_claims_only/gi, 'sign-in only'),
      timeZone,
    );
  }

  return cleanServerText(raw, timeZone);
}

function cleanServerText(text: string, timeZone: string): string {
  const formatted = text
    .replace(ISO_TIMESTAMP_RE, (iso) => formatHumanDateTime(iso, timeZone))
    .replace(PAREN_PLURAL_RE, (_match, countStr: string, singular: string) =>
      pluralize(Number(countStr), singular),
    )
    .replace(/\b(LITELLM_INTERNAL_URL|BQ_FINOPS_TABLE|BQ_SOC_AUDIT_TABLE|GCP_PROJECT_ID)\b/g, 'deployment setting')
    .replace(/\bOps settings\b/gi, 'Guardrails')
    .replace(/\bControl Plane\b/gi, 'console');
  return sanitizePlainText(formatted);
}

export function actionLinkForComponent(
  comp: HealthComponent,
  canViewSettings: boolean,
  canManageModels: boolean,
  canViewIdentity: boolean,
): { label: string; to: RouteInput } | null {
  // A missing permission is given in Google Cloud, not on one of these pages.
  if (comp.status === 'healthy' || comp.status === 'needs_access') return null;
  const id: string = comp.id;
  switch (id) {
    case 'alert_delivery':
      return canViewSettings
        ? { label: 'Open notification settings', to: { page: 'settings', view: 'notifications' } }
        : null;
    case 'model_armor':
      return canViewSettings ? { label: 'Open Guardrails', to: { page: 'guardrails' } } : null;
    case 'idp_sync':
      return canViewIdentity ? { label: 'Open sign-in settings', to: { page: 'access' } } : null;
    case 'provider_credentials':
      return canManageModels
        ? { label: 'Open provider keys', to: { page: 'models', view: 'credentials' } }
        : null;
    case 'bigquery_finops':
    case 'bigquery_soc':
      return canViewSettings
        ? { label: 'Open usage data', to: { page: 'settings', view: 'data' } }
        : null;
    default:
      return null;
  }
}
