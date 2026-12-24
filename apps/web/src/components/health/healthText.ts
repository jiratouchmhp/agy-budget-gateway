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
  postgres: { label: 'Database', icon: Database, purpose: 'Keeps people, budgets, settings and the audit log.' },
  redis: { label: 'Budget cache', icon: Zap, purpose: 'Checks every request against its budget in a few milliseconds.' },
  gateway: { label: 'Gateway', icon: Cpu, purpose: 'Receives requests from laptops and passes them on to the models.' },
  bigquery_finops: { label: 'Usage warehouse', icon: ChartColumn, purpose: 'Keeps one record per request, for costs and reports.' },
  bigquery_soc: { label: 'Audit records', icon: ScrollText, purpose: 'Keeps security findings without the sensitive values.' },
  cloud_trace: { label: 'Traces', icon: Activity, purpose: 'Shows how long each step of a request took.' },
  model_armor: { label: 'Prompt protection', icon: ShieldCheck, purpose: 'Model Armor looks for attacks and sensitive data in prompts.' },
  idp_sync: { label: 'Directory sync', icon: Users, purpose: 'Takes over people and groups from your sign-in provider.' },
  provider_credentials: { label: 'Provider keys', icon: KeyRound, purpose: 'Keys for models that run outside Google Cloud.' },
  scheduled_checks: { label: 'Scheduled checks', icon: CalendarCheck2, purpose: 'Look for unusual spend and send alerts every hour.' },
  alert_delivery: { label: 'Alert email', icon: Bell, purpose: 'Tells people by email when a budget gets close to its cap.' },
};

export function serviceInfo(comp: Pick<HealthComponent, 'id'> & { label?: string }) {
  return SERVICES[comp.id] ?? { label: sanitizePlainText(comp.label ?? comp.id), icon: Activity, purpose: '' };
}

export const STATUS_WORDS: Record<Status, { label: string; tone: Tone; dot: string }> = {
  healthy: { label: 'Working', tone: 'good', dot: 'var(--good-fill)' },
  degraded: { label: 'Needs attention', tone: 'warn', dot: 'var(--warn-fill)' },
  needs_access: { label: 'Check needs access', tone: 'warn', dot: 'var(--warn-fill)' },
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
  return 'Working';
}

/** What to do when a service is not simply working. Null when there is nothing to do. */
export function nextStep(comp: HealthComponent, status: Status): string | null {
  if (status === 'healthy') return null;
  if (status === 'needs_access') {
    return comp.missingRole
      ? `In Google Cloud, give the console’s service account the role ${comp.missingRole.name}. Then run the checks again.`
      : 'Check that the console runs with its own service account. Then run the checks again.';
  }
  switch (comp.id) {
    case 'postgres':
      return 'Check that the database is running and that the console may reach it. Then run the checks again.';
    case 'redis':
      return status === 'down'
        ? 'Check that the cache is running and that the console and the gateway may reach it.'
        : 'This usually passes within a minute. Run the checks again.';
    case 'gateway':
      return status === 'down'
        ? 'Check that the gateway service is running and look at its logs.'
        : 'Set the address of a gateway in the deployment to send real requests.';
    case 'cloud_trace':
      return status === 'unconfigured' ? 'Set the Google Cloud project in the deployment.' : 'Check that the Cloud Trace API is on and that the console may use it.';
    case 'scheduled_checks':
      return 'Create or turn on the hourly job of this deployment. Then run the checks again.';
    case 'alert_delivery':
      return 'Set up a mail server and choose who gets the alerts.';
    case 'model_armor':
      return 'Choose a Model Armor template for this deployment and turn protection on in Guardrails.';
    case 'idp_sync':
      return status === 'degraded'
        ? 'Check the directory reader permission and run a dry-run sync in Sign-in settings to restore automatic updates.'
        : 'Connect your sign-in provider to keep people and groups up to date.';
    case 'provider_credentials':
      return 'Replace the keys that have expired.';
    default:
      return status === 'unconfigured' ? 'Connect a BigQuery table when you want longer history.' : 'Check that the table exists and that the console may read it.';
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
      return 'Running in local stand-in mode. No live model gateway is connected.';
    }
    if (comp.status === 'healthy') {
      const countMatch = /\((\d+)\s+models?\s+served\)/i.exec(raw);
      return countMatch
        ? `Reachable and serving ${pluralize(Number(countMatch[1]), 'model')}.`
        : 'Reachable and serving requests.';
    }
    return 'The gateway does not answer, so requests cannot reach a model.';
  }

  if (id === 'bigquery_finops') {
    if (comp.status === 'unconfigured') {
      return 'Usage is kept in the console database. That is fine for a small or local setup.';
    }
    return cleanServerText(raw, timeZone);
  }

  if (id === 'bigquery_soc') {
    if (comp.status === 'unconfigured') {
      return 'Security findings are kept in the console database.';
    }
    return cleanServerText(raw, timeZone);
  }

  if (id === 'cloud_trace') {
    if (comp.status === 'unconfigured') {
      return 'Request traces are not collected, because no Google Cloud project is set.';
    }
    return cleanServerText(raw, timeZone);
  }

  if (id === 'model_armor') {
    if (comp.status === 'unconfigured') {
      return /disabled/i.test(raw)
        ? 'Turned off. Prompts are not checked for attacks or sensitive data.'
        : 'Not set up. Prompts are not checked for attacks or sensitive data.';
    }
    if (comp.status === 'needs_access') {
      if (comp.workedLast24h === true) return 'The gateway checked prompts in the last 24 hours. Only the console cannot read the status.';
      return comp.workedLast24h === false
        ? 'Some prompts were not checked in the last 24 hours, and the console may not read why.'
        : 'The console may not read the status. This does not mean that prompts are not checked.';
    }
    const stripped = raw.replace(/\s*\(mode=[^)]+\)\s*/gi, '').trim();
    return cleanServerText(stripped || raw, timeZone);
  }

  if (id === 'idp_sync') {
    if (comp.status === 'unconfigured') {
      return 'Using local accounts. External identity directory sync is not set up.';
    }
    return cleanServerText(
      raw
        .replace(/\(running in jit_claims_only fallback mode\)/gi, '(updating roles only when people sign in)')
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
      return canViewIdentity ? { label: 'Open Sign-in settings', to: { page: 'access' } } : null;
    case 'provider_credentials':
      return canManageModels
        ? { label: 'Open Provider keys', to: { page: 'models', view: 'credentials' } }
        : null;
    case 'bigquery_finops':
    case 'bigquery_soc':
      return canViewSettings
        ? { label: 'Open Usage data', to: { page: 'settings', view: 'data' } }
        : null;
    default:
      return null;
  }
}
