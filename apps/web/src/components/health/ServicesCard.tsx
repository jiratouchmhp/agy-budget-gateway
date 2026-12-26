import type { CSSProperties } from 'react';
import { describeServices, formatMs, shownStatus } from '@agy/shared';
import { ArrowRight, Plug } from 'lucide-react';
import { Link } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { sanitizePlainText } from '../finops/finopsFormat';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { Card } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { FactList } from '../ui/Page';
import { STATUS_WORDS, actionLinkForComponent, formatComponentDetail, nextStep, serviceInfo, tileText, type HealthComponent } from './healthText';

/** An answer this slow fills the bar of a tile. */
const FULL_BAR_MS = 1000;

/** One tile per service. Each opens what is known about it and what to do next. */
export function ServicesCard({
  components,
  isLocal,
  timeZone,
  openId,
  onOpen,
}: {
  components: readonly HealthComponent[];
  isLocal: boolean;
  timeZone: string;
  openId: string | null;
  onOpen: (id: string | null) => void;
}) {
  const services = components.map((comp) => ({ comp, status: shownStatus(comp, isLocal) }));
  const open = services.find((s) => s.comp.id === openId) ?? null;
  return (
    <Card
      icon={Plug}
      title="Services"
      finding={services.length > 0 ? describeServices(services.map((s) => s.status)) : null}
      info="Bars show response time from the latest health check. A full bar represents one second or longer. Select a service for details and remediation."
    >
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
        {services.map(({ comp, status }, i) => {
          const info = serviceInfo(comp);
          const words = STATUS_WORDS[status];
          const isFine = status === 'healthy' || status === 'unconfigured';
          return (
            <li key={comp.id} className="anim-rise" style={{ '--i': Math.min(i + 4, 10) } as CSSProperties}>
              <button
                type="button"
                data-testid={`health-component-${comp.id}`}
                data-status={status}
                onClick={() => onOpen(comp.id)}
                className={cn(
                  'flex h-full w-full flex-col rounded-[14px] border bg-card p-3 text-left transition-[transform,box-shadow,border-color] duration-200 hover:-translate-y-0.5 hover:border-line-strong hover:shadow-[var(--elevation-card)]',
                  isFine ? 'border-line' : status === 'down' ? 'border-[var(--bad-fill)]' : 'border-[var(--warn-fill)]',
                  status === 'unconfigured' && 'border-dashed',
                )}
              >
                <span className="flex w-full items-center justify-between">
                  <IconTile icon={info.icon} size="sm" tone={status === 'healthy' ? 'blue' : words.tone} />
                  <span aria-hidden="true" className="size-2 rounded-full" style={{ background: words.dot }} />
                </span>
                <span className="mt-2.5 text-small font-semibold text-secondary-ink">{info.label}</span>
                <span className="text-caption text-muted">
                  {tileText(comp, status, timeZone)}
                  {status === 'healthy' ? <span className="sr-only">, healthy</span> : null}
                </span>
                <span aria-hidden="true" className={cn('mt-2 h-[5px] w-full overflow-hidden rounded-full', comp.latencyMs !== null && 'bg-well')}>
                  {comp.latencyMs !== null ? (
                    <span
                      className="anim-grow-x block h-full rounded-full"
                      style={{ width: `${Math.min(100, Math.max(4, (100 * comp.latencyMs) / FULL_BAR_MS))}%`, background: isFine ? 'var(--viz-1)' : words.dot }}
                    />
                  ) : null}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {open ? <ServiceDrawer comp={open.comp} status={open.status} timeZone={timeZone} onClose={() => onOpen(null)} /> : null}
    </Card>
  );
}

function ServiceDrawer({ comp, status, timeZone, onClose }: { comp: HealthComponent; status: HealthComponent['status']; timeZone: string; onClose: () => void }) {
  const { can, capabilities } = useSession();
  const modelGardenMaasOnly = capabilities.modelGardenMaasOnly !== false;
  const info = serviceInfo(comp);
  const words = STATUS_WORDS[status];
  const step = nextStep(comp, status);
  const link = actionLinkForComponent(
    { ...comp, status },
    can.canManageSettingsAndGuardrails || can.canViewSettingsReadOnly,
    can.canManageModelsAndVault && !modelGardenMaasOnly,
    can.canManageIdentityAndSync || can.canViewIdentityReadOnly,
  );
  return (
    <SlideOverDrawer open onClose={onClose} title={info.label} subtitle={info.purpose} testId="health-service-drawer">
      <div className="space-y-5">
        <div className="flex items-start gap-3.5 rounded-2xl border border-line bg-paper p-4">
          <IconTile icon={info.icon} size="lg" tone={status === 'healthy' ? 'good' : words.tone} />
          <div className="min-w-0 space-y-1.5">
            <Chip tone={words.tone}>{words.label}</Chip>
            <p className="text-body break-words text-ink">
              {comp.id === 'scheduled_checks' && status === 'unconfigured'
                ? 'Scheduled checks are not configured in this deployment, so spend anomaly alerts are inactive.'
                : formatComponentDetail(comp, timeZone)}
            </p>
          </div>
        </div>

        {step ? (
          <div data-testid={comp.id === 'idp_sync' && status === 'degraded' ? 'idp-sync-degraded-guidance' : undefined}>
            <h3 className="text-small font-semibold text-ink">Remediation</h3>
            <p className="mt-1 text-body text-mid">{step}</p>
            {link ? (
              <Link to={link.to} className="ledger-btn-secondary mt-3">
                {link.label}
                <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              </Link>
            ) : null}
          </div>
        ) : null}

        <FactList
          items={[
            ...(comp.id === 'gateway' && status === 'down' && comp.detail
              ? [{ label: 'Message', value: <span className="text-small font-normal break-words">{sanitizePlainText(comp.detail)}</span> }]
              : []),
            ...(comp.latencyMs !== null ? [{ label: 'Response time', value: formatMs(comp.latencyMs) }] : []),
            ...(status === 'needs_access' && comp.missingRole
              ? [{ label: 'Missing role', value: <span className="font-code text-small">{comp.missingRole.role}</span> }]
              : []),
            ...(comp.workedLast24h !== undefined && comp.workedLast24h !== null
              ? [{ label: 'Prompt screening (24h)', value: comp.workedLast24h ? 'Full coverage' : 'Partial coverage' }]
              : []),
          ]}
        />
      </div>
    </SlideOverDrawer>
  );
}
