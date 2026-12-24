import { Link } from '../router';
import { canOpenPage } from '../routes';
import { useSession } from '../session';
import { formatSpendPrecise } from '../utils/format';
import { capColor } from './ui/Bars';
import { NEUTRAL_COLOR } from './ui/colors';
import { money } from './viz/text';

const SIZE = 44;
const WIDTH = 6;
const R = (SIZE - WIDTH) / 2;
const ROUND = 2 * Math.PI * R;

/**
 * This month's budget for the widest scope the person looks after. It reads the tree the app has already loaded,
 * so it costs no request. People without a budget page do not see it.
 */
export function SidebarBudget({ onNavigate }: { onNavigate?: () => void }) {
  const { access, tree, role, buId, teamId } = useSession();
  if (!canOpenPage('budgets', access)) return null;

  const units = tree?.organizations.flatMap((o) => o.businessUnits) ?? [];
  const scope =
    role === 'team_manager'
      ? units.flatMap((u) => u.teams).find((t) => t.teamId === teamId)
      : role === 'bu_admin'
        ? units.find((u) => u.buId === buId)
        : tree?.organizations[0];
  if (!scope) return null;

  const spent = scope.monthlySpendUsd;
  const cap = (scope.monthlyUncapped || scope.policy.monthlyUncapped) ? null : scope.effectiveLimitUsd;
  const pct = cap && cap > 0 ? (100 * spent) / cap : null;
  const detail =
    cap === null ? 'this month, no cap' : pct !== null && pct >= 1 ? `${Math.round(pct)}% of ${formatSpendPrecise(cap)}` : `of ${formatSpendPrecise(cap)} this month`;
  const drawn = pct === null ? 0 : Math.max(spent > 0 ? 1 : 0, Math.min(100, pct));
  const color =
    pct === null ? NEUTRAL_COLOR : capColor(pct, { warn: scope.policy.alertPct1, cheaper: scope.policy.downgradePct });

  return (
    <Link
      to={{ page: 'budgets' }}
      onClick={onNavigate}
      data-testid="sidebar-budget"
      title={`${scope.name}, this month`}
      className="mx-3 mt-2 mb-2.5 flex items-center gap-3 rounded-[14px] border border-line bg-gradient-to-b from-accent-subtle to-transparent px-3 py-2.5 transition-[border-color,box-shadow] hover:border-line-strong hover:shadow-[var(--elevation-card)] [@media(max-height:700px)]:hidden"
    >
      <svg aria-hidden="true" width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} className="shrink-0 -rotate-90">
        <circle cx={SIZE / 2} cy={SIZE / 2} r={R} fill="none" stroke="var(--well)" strokeWidth={WIDTH} />
        {drawn > 0 ? (
          <circle
            cx={SIZE / 2}
            cy={SIZE / 2}
            r={R}
            fill="none"
            stroke={color}
            strokeWidth={WIDTH}
            strokeLinecap="round"
            strokeDasharray={`${(ROUND * drawn) / 100} ${ROUND}`}
            style={{ '--c': ROUND } as React.CSSProperties}
            className="anim-draw transition-[stroke-dasharray,stroke] duration-300"
          />
        ) : null}
      </svg>
      <span className="min-w-0">
        <span className="block truncate text-small font-semibold text-secondary-ink">{money(spent)}</span>
        <span className="block truncate text-caption text-mid">{detail}</span>
      </span>
    </Link>
  );
}
