import type { ReactNode } from 'react';
import { Check, KeyRound, Shield, ShieldCheck, type LucideIcon } from 'lucide-react';
import { cn } from '../../utils/cn';
import { formatRelativeTime, formatRoleLabel } from '../../utils/format';
import type { DirectoryPerson } from '../budgets/budgetsUtils';
import { Chip } from '../ui/Chip';
import { colorFor, useColorVersion } from '../ui/colors';
import { Face } from '../ui/Face';
import { MenuButton, type MenuItem } from '../ui/Menu';
import { Table, Th } from '../ui/Table';
import type { Tone } from '../ui/tones';
import {
  buildOffboardedTooltip,
  formatStatusSourceMeta,
  resolveSecondaryTeams,
} from './offboardingMeta';
import { formatDirectoryProviderLabel, type PeopleSort } from './peopleFilters';

/** On a phone the status and organization sit under the name so primary actions stay reachable. */
const NOT_PHONE = 'max-sm:hidden';
const WIDE_ONLY = 'max-[1120px]:hidden';
const NARROW_ONLY = 'min-[1121px]:hidden';

function DirectoryStatus({ person }: { person: DirectoryPerson }) {
  const active = person.userStatus === 'active';
  const sourceMeta = active ? null : formatStatusSourceMeta(person);
  const inactiveTooltip = active ? undefined : buildOffboardedTooltip(person);

  return (
    <div className="flex flex-col items-start gap-1">
      {active ? (
        <Chip tone="good" icon={Check}>
          Active
        </Chip>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-1">
            {person.userStatus === 'suspended' ? (
              <Chip tone="warn" title={inactiveTooltip}>
                Suspended
              </Chip>
            ) : (
              <Chip tone="plain" title={inactiveTooltip}>
                Offboarded
              </Chip>
            )}
            {sourceMeta ? (
              <span data-testid={`people-status-source-${person.userId}`} title={inactiveTooltip}>
                <Chip tone={sourceMeta.tone} title={inactiveTooltip}>
                  {sourceMeta.label}
                </Chip>
              </span>
            ) : null}
          </div>
          {person.offboardedAt ? (
            <span
              data-testid={`people-offboarded-at-${person.userId}`}
              title={inactiveTooltip}
              className="text-caption text-muted"
            >
              {formatRelativeTime(person.offboardedAt)}
            </span>
          ) : null}
        </>
      )}
      {person.identityConflict ? (
        <Chip tone="warn" icon={KeyRound} title="Two sign-in sources disagree about this person">
          Sign-in conflict
        </Chip>
      ) : null}
    </div>
  );
}

export type ClientPosture = 'device' | 'mtls' | 'key';

const POSTURE_BADGES: Record<
  ClientPosture,
  { label: string; title: string; tone: Tone; icon: LucideIcon }
> = {
  device: {
    label: 'Device proof',
    title: 'Verified workstation device binding',
    tone: 'good',
    icon: ShieldCheck,
  },
  mtls: {
    label: 'mTLS',
    title: 'Mutual TLS workstation certificate',
    tone: 'blue',
    icon: Shield,
  },
  key: {
    label: 'Key',
    title: 'Active personal API key',
    tone: 'plain',
    icon: KeyRound,
  },
};

/** Resolves a row's workstation badge from explicit posture overrides or server-provided row counts. */
export function resolvePersonPosture(
  person: Pick<DirectoryPerson, 'userId' | 'activeKeyCount' | 'activeDeviceCount' | 'hasActiveWorkstation'>,
  postureByUserId?: ReadonlyMap<string, ClientPosture>,
): ClientPosture | undefined {
  const override = postureByUserId?.get(person.userId);
  if (override) return override;
  if (typeof person.activeDeviceCount === 'number' && person.activeDeviceCount > 0) return 'device';
  if (person.activeKeyCount > 0) return 'key';
  if (person.hasActiveWorkstation === true) return 'device';
  return undefined;
}

export interface PeopleSelection {
  ids: ReadonlySet<string>;
  /** Why this person cannot be selected, or null when they can. */
  blockedReason: (person: DirectoryPerson) => string | null;
  toggle: (person: DirectoryPerson) => void;
  toggleAll: () => void;
  all: boolean;
  some: boolean;
  none: boolean;
}

/** Pure directory table: person identity, organization placement, role, sign-in/devices, and lifecycle status. */
export function PeopleTable({
  people,
  postureByUserId,
  teamNameById,
  selection,
  sort,
  onSort,
  actions,
  footer,
  hideTeamColumn = false,
}: {
  people: readonly DirectoryPerson[];
  /** @deprecated Retained optional for callers migrating off spend trend sparklines. */
  version?: number;
  /** @deprecated Budget cap status moved to Budgets → User caps. */
  capUsageByScopeId?: ReadonlyMap<string, number>;
  /** Optional map of per-person client auth posture (`device` / `mtls` / `key`). */
  postureByUserId?: ReadonlyMap<string, ClientPosture>;
  /** Optional lookup from teamId to human-readable team name for secondary team badges. */
  teamNameById?: ReadonlyMap<string, string>;
  /** Left out for people who may not change anyone. */
  selection?: PeopleSelection;
  sort: PeopleSort;
  onSort: (sort: PeopleSort) => void;
  actions: (person: DirectoryPerson) => {
    items: readonly MenuItem[];
    onEdit?: () => void;
    /** @deprecated Budget cap editing moved to Budgets → User caps. */
    onEditCap?: () => void;
  };
  footer?: ReactNode;
  hideTeamColumn?: boolean;
}) {
  useColorVersion();
  const sortable = (id: PeopleSort, direction: 'asc' | 'desc') => ({
    sorted: sort === id ? direction : null,
    onSort: () => onSort(id),
  });

  return (
    <Table
      label="People"
      bare
      testId="people-directory"
      footer={footer}
      className={cn(
        '[&_td]:px-2! [&_th]:px-2! [&_table]:min-w-[350px]',
        hideTeamColumn ? 'sm:[&_table]:min-w-[640px]' : 'sm:[&_table]:min-w-[760px]',
      )}
    >
      <thead>
        <tr>
          {selection ? (
            <Th className="w-8 pl-3.5!">
              <input
                type="checkbox"
                aria-label="Select everyone on this page"
                data-testid="people-select-all-checkbox"
                checked={selection.all}
                disabled={selection.none}
                ref={(el) => {
                  if (el) el.indeterminate = selection.some;
                }}
                onChange={selection.toggleAll}
                className="block size-4 rounded border-line accent-plot disabled:cursor-not-allowed disabled:opacity-40"
              />
            </Th>
          ) : null}
          <Th {...sortable('name_asc', 'asc')}>Person</Th>
          {hideTeamColumn ? null : <Th className={NOT_PHONE}>Organization</Th>}
          <Th className={WIDE_ONLY} {...sortable('role_asc', 'asc')}>
            Role
          </Th>
          <Th className={NOT_PHONE}>Sign-in &amp; devices</Th>
          <Th className={NOT_PHONE} {...sortable('offboarded_desc', 'desc')}>
            Status
          </Th>
          <Th className="pr-3.5!">
            <span className="sr-only">Actions</span>
          </Th>
        </tr>
      </thead>
      <tbody>
        {people.map((p) => {
          const { items, onEdit } = actions(p);
          const selected = selection?.ids.has(p.userId) ?? false;
          const blocked = selection?.blockedReason(p) ?? null;
          const posture = resolvePersonPosture(p, postureByUserId);
          const postureMeta = posture ? POSTURE_BADGES[posture] : null;
          const activeDeviceCount = typeof p.activeDeviceCount === 'number' ? p.activeDeviceCount : 0;
          const postureTitle =
            posture === 'device' && activeDeviceCount > 1
              ? `${activeDeviceCount} active verified workstations`
              : postureMeta?.title;
          const secondaryTeams = resolveSecondaryTeams(p, teamNameById);
          const secondaryTeamLabel =
            secondaryTeams.length > 0
              ? `+${secondaryTeams.length} ${secondaryTeams.length === 1 ? 'team' : 'teams'}`
              : null;
          const secondaryTeamTooltip =
            secondaryTeams.length > 0
              ? `Additional teams: ${secondaryTeams.map((t) => t.teamName).join(', ')}`
              : undefined;
          const linkedCount = p.linkedIdentitiesCount ?? (p.linkedProviders?.length || 1);
          const providerLabel = p.authoritativeSourceName || formatDirectoryProviderLabel(p.idpProvider);

          return (
            <tr
              key={p.userId}
              data-testid={`people-row-${p.userId}`}
              data-selected={selected || undefined}
            >
              {selection ? (
                <td className="pl-3.5!">
                  <input
                    type="checkbox"
                    aria-label={`Select ${p.displayName}`}
                    data-testid={`people-select-row-${p.userId}`}
                    checked={selected}
                    disabled={blocked !== null}
                    title={blocked ?? undefined}
                    onChange={() => selection.toggle(p)}
                    className="block size-4 rounded border-line accent-plot disabled:cursor-not-allowed disabled:opacity-40"
                  />
                </td>
              ) : null}

              <td>
                <div className="flex items-center gap-2.5">
                  <Face name={p.displayName} />
                  <div className="min-w-0">
                    {onEdit ? (
                      <button
                        type="button"
                        data-testid={`people-name-btn-${p.userId}`}
                        title={`Edit ${p.displayName}`}
                        onClick={onEdit}
                        className="max-w-[200px] truncate text-left font-semibold text-ink underline-offset-2 transition-colors hover:text-plot hover:underline"
                      >
                        {p.displayName}
                      </button>
                    ) : (
                      <span
                        data-testid={`people-name-${p.userId}`}
                        title={p.displayName}
                        className="block max-w-[200px] truncate font-semibold text-ink"
                      >
                        {p.displayName}
                      </span>
                    )}
                    <p title={p.email} className="max-w-[220px] truncate text-caption text-muted">
                      {p.email}
                    </p>
                    {!hideTeamColumn ? (
                      <p className="truncate text-caption text-muted sm:hidden">
                        {p.teamName}
                        {secondaryTeamLabel ? ` · ${secondaryTeamLabel}` : ''} · {p.buName}
                      </p>
                    ) : null}
                    <div className="mt-1 sm:hidden">
                      <DirectoryStatus person={p} />
                    </div>
                  </div>
                </div>
              </td>

              {hideTeamColumn ? null : (
                <td className={NOT_PHONE}>
                  <div className="flex max-w-[215px] items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      style={{ background: colorFor('unit', p.buId) }}
                      className="size-2 shrink-0 rounded-[3px]"
                    />
                    <span title={p.teamName} className="truncate font-medium text-ink">
                      {p.teamName}
                    </span>
                    {secondaryTeamLabel ? (
                      <span
                        data-testid={`people-secondary-teams-${p.userId}`}
                        title={secondaryTeamTooltip}
                        className="inline-flex h-[18px] shrink-0 items-center rounded-full border border-accent-border bg-accent-subtle px-1.5 text-caption font-semibold text-plot"
                      >
                        {secondaryTeamLabel}
                      </span>
                    ) : null}
                  </div>
                  <p title={p.buName} className="max-w-[190px] truncate pl-4 text-caption text-muted">
                    {p.buName}
                    <span className={cn('block', NARROW_ONLY)}>{formatRoleLabel(p.role)}</span>
                  </p>
                </td>
              )}

              <td className={cn('whitespace-nowrap text-mid', WIDE_ONLY)}>
                {formatRoleLabel(p.role)}
              </td>

              <td className={NOT_PHONE}>
                <div className="flex flex-col items-start gap-1">
                  <span
                    title={providerLabel}
                    className="max-w-[190px] truncate text-small text-ink"
                  >
                    {providerLabel}
                    {linkedCount > 1 ? (
                      <span className="ml-1 text-caption text-muted">
                        +{linkedCount - 1} linked
                      </span>
                    ) : null}
                  </span>
                  <div className="flex flex-wrap items-center gap-1">
                    {p.mfaEnabled ? (
                      <Chip
                        tone="good"
                        icon={ShieldCheck}
                        title="Two-step verification (2FA) is enrolled"
                      >
                        2FA
                      </Chip>
                    ) : null}
                    {postureMeta ? (
                      <Chip
                        tone={postureMeta.tone}
                        icon={postureMeta.icon}
                        title={postureTitle}
                      >
                        {postureMeta.label}
                      </Chip>
                    ) : !p.mfaEnabled ? (
                      <span className="text-caption text-muted">No active workstation</span>
                    ) : null}
                  </div>
                </div>
              </td>

              <td className={NOT_PHONE}>
                <DirectoryStatus person={p} />
              </td>

              <td className="pr-3.5! text-right whitespace-nowrap">
                <div className="inline-flex items-center justify-end gap-1">
                  {onEdit ? (
                    <button
                      type="button"
                      data-testid={`btn-edit-user-${p.userId}`}
                      aria-label={`Edit ${p.displayName}`}
                      onClick={onEdit}
                      className="ledger-btn-secondary ledger-btn-sm px-2.5!"
                    >
                      Edit
                    </button>
                  ) : null}
                  <MenuButton
                    icon
                    label={`Actions for ${p.displayName}`}
                    items={items}
                    testId={`btn-user-menu-${p.userId}`}
                  />
                </div>
              </td>
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}
