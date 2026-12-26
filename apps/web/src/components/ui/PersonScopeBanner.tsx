import { ChevronRight, RotateCcw } from 'lucide-react';
import type { ScopeType } from '@agy/shared';
import { Link, useRoute } from '../../router';
import { activeView, allowedViews, canOpenPage, type PageId, type RouteParams } from '../../routes';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { Chip } from './Chip';
import { Face } from './Face';
import { useScope, useScopedPerson } from './ScopeBar';

interface BreadcrumbItem {
  scopeType: Exclude<ScopeType, 'user'>;
  scopeId: string;
  label: string;
  clickable: boolean;
}

interface DeepDiveLink {
  id: string;
  label: string;
  page: PageId;
  view?: string | null;
  active: boolean;
}

export interface PersonScopeBannerProps {
  /** Optional display name already loaded by the active page before the directory lookup resolves. */
  personName?: string | null;
}

/**
 * Compact context bar shown on FinOps and Models pages when drilled down to a single person.
 * Displays identity, clickable Org › Unit › Team hierarchy trail, deep-dive jumps, and a 1-click reset.
 */
export function PersonScopeBanner({ personName }: PersonScopeBannerProps) {
  const { route, setParams } = useRoute();
  const { access, role, tree } = useSession();
  const scope = useScope();
  const person = useScopedPerson(scope?.scopeType === 'user' ? scope.scopeId : null);

  if (!scope || scope.scopeType !== 'user') return null;

  const displayName =
    person?.displayName ||
    (personName && personName !== 'Person' ? personName : null) ||
    (scope.label !== 'Person' ? scope.label : null) ||
    scope.scopeId;
  const email = person?.email ?? null;

  const org =
    tree?.organizations.find((o) => o.orgId === person?.orgId) ?? tree?.organizations[0] ?? null;
  const units = tree?.organizations.flatMap((o) => o.businessUnits) ?? [];
  const bu = person?.buId ? units.find((u) => u.buId === person.buId) ?? null : null;
  const team = person?.teamId
    ? units.flatMap((u) => u.teams).find((t) => t.teamId === person.teamId) ?? null
    : null;

  const canSelectOrg = role !== 'bu_admin' && role !== 'team_manager';
  const canSelectBu = role !== 'team_manager';

  const breadcrumbs: BreadcrumbItem[] = [];
  if (org) {
    breadcrumbs.push({
      scopeType: 'org',
      scopeId: org.orgId,
      label: org.name,
      clickable: canSelectOrg,
    });
  }
  const buId = bu?.buId ?? person?.buId;
  const buLabel = bu?.name ?? person?.buName;
  if (buId && buLabel) {
    breadcrumbs.push({
      scopeType: 'bu',
      scopeId: buId,
      label: buLabel,
      clickable: canSelectBu,
    });
  }
  const teamId = team?.teamId ?? person?.teamId;
  const teamLabel = team?.name ?? person?.teamName;
  if (teamId && teamLabel) {
    breadcrumbs.push({
      scopeType: 'team',
      scopeId: teamId,
      label: teamLabel,
      clickable: true,
    });
  }

  const currentCostsView = route.page === 'costs' ? activeView(route) : null;
  const costsViews = allowedViews('costs', access);
  const canViewRequests = costsViews.some((v) => v.id === 'requests');
  const canViewTools = costsViews.some((v) => v.id === 'tools');
  const canViewModels = canOpenPage('models', access);

  const carriedParams: RouteParams = {
    scopeType: 'user',
    scopeId: scope.scopeId,
    ...(route.params.month ? { month: route.params.month } : {}),
    ...(route.params.range ? { range: route.params.range } : {}),
    ...(route.params.from && route.params.to
      ? { from: route.params.from, to: route.params.to }
      : {}),
  };

  const links: DeepDiveLink[] = [
    {
      id: 'overview',
      label: 'Overview',
      page: 'costs',
      view: 'overview',
      active: route.page === 'costs' && currentCostsView === 'overview',
    },
    ...(canViewRequests
      ? [
          {
            id: 'requests',
            label: 'Requests',
            page: 'costs' as const,
            view: 'requests',
            active: route.page === 'costs' && currentCostsView === 'requests',
          },
        ]
      : []),
    ...(canViewTools
      ? [
          {
            id: 'tools',
            label: 'Tool calls',
            page: 'costs' as const,
            view: 'tools',
            active: route.page === 'costs' && currentCostsView === 'tools',
          },
        ]
      : []),
    {
      id: 'deep-dive',
      label: 'Diagnostics',
      page: 'costs',
      view: 'deep-dive',
      active: route.page === 'costs' && currentCostsView === 'deep-dive',
    },
    ...(canViewModels
      ? [
          {
            id: 'models',
            label: 'Models',
            page: 'models' as const,
            view: null,
            active: route.page === 'models',
          },
        ]
      : []),
  ];

  const resetLabel =
    role === 'team_manager'
      ? 'Reset to team'
      : role === 'bu_admin'
        ? 'Reset to unit'
        : 'Reset to org';

  return (
    <section
      aria-label={`Viewing usage for ${displayName}`}
      data-testid="person-scope-banner"
      className="anim-fade flex flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-2xl border border-line bg-card px-4 py-3 shadow-[var(--elevation-card)]"
    >
      <div className="flex min-w-0 items-center gap-3">
        <Face name={displayName} size={36} />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span
              data-testid="person-scope-banner-name"
              className="truncate text-body font-semibold text-secondary-ink"
              title={displayName}
            >
              {displayName}
            </span>
            <Chip tone="blue">Person</Chip>
            {email ? (
              <span
                data-testid="person-scope-banner-email"
                className="truncate text-caption text-muted"
                title={email}
              >
                {email}
              </span>
            ) : null}
          </div>

          {breadcrumbs.length > 0 ? (
            <nav
              aria-label="Scope hierarchy"
              data-testid="person-scope-breadcrumbs"
              className="mt-1 flex flex-wrap items-center gap-0.5 text-caption text-muted"
            >
              {breadcrumbs.map((crumb, idx) => (
                <span key={`${crumb.scopeType}:${crumb.scopeId}`} className="inline-flex min-w-0 items-center gap-0.5">
                  {idx > 0 ? (
                    <ChevronRight className="size-3 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
                  ) : null}
                  {crumb.clickable ? (
                    <button
                      type="button"
                      data-testid={`person-crumb-${crumb.scopeType}`}
                      onClick={() =>
                        setParams(
                          { scopeType: crumb.scopeType, scopeId: crumb.scopeId },
                          { replace: false },
                        )
                      }
                      className="max-w-[180px] truncate rounded px-1 py-0.5 font-medium text-mid transition-colors hover:bg-well hover:text-plot focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
                      title={`Switch scope to ${crumb.label}`}
                    >
                      {crumb.label}
                    </button>
                  ) : (
                    <span className="max-w-[180px] truncate px-1 py-0.5 text-muted" title={crumb.label}>
                      {crumb.label}
                    </span>
                  )}
                </span>
              ))}
            </nav>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <nav
          aria-label="Person deep-dive views"
          data-testid="person-scope-links"
          className="flex flex-wrap items-center gap-1"
        >
          {links.map((item) => (
            <Link
              key={item.id}
              to={{ page: item.page, view: item.view, params: carriedParams }}
              data-testid={`person-jump-${item.id}`}
              aria-current={item.active ? 'page' : undefined}
              className={cn(
                'inline-flex h-7 items-center rounded-lg border px-2.5 text-caption font-medium whitespace-nowrap transition-colors',
                item.active
                  ? 'border-accent-border bg-accent-subtle text-plot'
                  : 'border-line bg-paper text-mid hover:border-line-strong hover:bg-well hover:text-ink',
              )}
            >
              {item.label}
            </Link>
          ))}
        </nav>

        <button
          type="button"
          data-testid="person-scope-banner-reset"
          onClick={() => setParams({ scopeType: undefined, scopeId: undefined }, { replace: false })}
          className="ledger-btn-secondary ledger-btn-sm shrink-0"
        >
          <RotateCcw className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
          {resetLabel}
        </button>
      </div>
    </section>
  );
}
