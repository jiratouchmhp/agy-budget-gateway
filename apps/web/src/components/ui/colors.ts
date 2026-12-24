import { useSyncExternalStore } from 'react';
import type { HierarchyTreeResponse, ModelProvider } from '@agy/shared';

/** What a colour stands for. Status colours are not here: those say how things are going, not what they are. */
export type ColorFamily = 'unit' | 'team' | 'vendor' | 'kind';

/** Blue leads. Neutral is for "everything else". */
export const SERIES_COLORS = ['var(--viz-1)', 'var(--viz-2)', 'var(--viz-3)', 'var(--viz-4)'] as const;
export const NEUTRAL_COLOR = 'var(--viz-0)';

const VENDOR_COLORS: Partial<Record<ModelProvider, string>> = {
  google: SERIES_COLORS[0],
  anthropic: SERIES_COLORS[1],
  openai: SERIES_COLORS[2],
  xai: SERIES_COLORS[3],
  qwen: SERIES_COLORS[1],
  aws_bedrock: SERIES_COLORS[2],
  groq: SERIES_COLORS[3],
  together: SERIES_COLORS[0],
  openrouter: SERIES_COLORS[2],
};

const KIND_COLORS: Record<string, string> = {
  other: NEUTRAL_COLOR,
  // Tokens. Reused input is a lighter blue, because it is still input.
  input: SERIES_COLORS[0],
  cached: 'var(--heat-2)',
  output: SERIES_COLORS[1],
  thinking: SERIES_COLORS[2],
  // Inbox (matches row icons and approved prototype: warm orange/red for spend/budget alerts)
  request: SERIES_COLORS[0],
  spend: 'var(--hot-fill)',
  security: SERIES_COLORS[2],
  budget: 'var(--bad-fill)',
  access: NEUTRAL_COLOR,
  // Request outcomes (consistent across Costs, Health, and Home)
  answered: SERIES_COLORS[0],
  cheaper: 'var(--heat-2)',
  stopped: 'var(--warn-fill)',
  protected: SERIES_COLORS[2],
  failed: 'var(--bad-fill)',
  outcome_other: NEUTRAL_COLOR,
  // Tool categories (consistent across Adoption -> Tools and Costs -> Tool calls)
  file_io: SERIES_COLORS[0],
  mcp: SERIES_COLORS[1],
  browser: SERIES_COLORS[2],
  shell: SERIES_COLORS[3],
  web_search: 'var(--heat-2)',
  code_search: 'var(--heat-3)',
  git: 'var(--heat-4)',
  agent: 'var(--heat-5)',
  tool_other: NEUTRAL_COLOR,
};

let unitColors = new Map<string, string>();
let teamColors = new Map<string, string>();
let colorVersion = 0;
const listeners = new Set<() => void>();

function notify(): void {
  colorVersion += 1;
  for (const fn of listeners) fn();
}

export function subscribeUnitColors(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getUnitColorVersion(): number {
  return colorVersion;
}

/** Subscribes a React component so unit/team colours refresh as soon as the hierarchy tree loads. */
export function useColorVersion(): number {
  return useSyncExternalStore(subscribeUnitColors, getUnitColorVersion, getUnitColorVersion);
}

/**
 * Gives every unit its colour, oldest unit first, so a new unit never changes the colours people already know.
 * Teams take the colour of their unit in `unit` family, and a deterministic sibling colour in `team` family.
 * Called once whenever the tree is loaded.
 */
export function assignUnitColors(tree: Pick<HierarchyTreeResponse, 'organizations'>): void {
  const nextUnits = new Map<string, string>();
  const nextTeams = new Map<string, string>();
  const units = tree.organizations
    .flatMap((o) => o.businessUnits)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name) || a.buId.localeCompare(b.buId));
  units.forEach((unit, i) => {
    const color = SERIES_COLORS[i % SERIES_COLORS.length];
    nextUnits.set(unit.buId, color);
    const orderedTeams = [...unit.teams].sort(
      (a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || (a.name ?? '').localeCompare(b.name ?? '') || a.teamId.localeCompare(b.teamId),
    );
    orderedTeams.forEach((team, j) => {
      nextUnits.set(team.teamId, color);
      nextTeams.set(team.teamId, SERIES_COLORS[j % SERIES_COLORS.length]);
    });
  });
  unitColors = nextUnits;
  teamColors = nextTeams;
  notify();
}

function fromText(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return SERIES_COLORS[hash % SERIES_COLORS.length];
}

/** The colour of a unit or team, a model vendor, or a kind of thing. The same id has the same colour on every page. */
export function colorFor(family: ColorFamily, id: string): string {
  if (family === 'vendor') return VENDOR_COLORS[id as ModelProvider] ?? NEUTRAL_COLOR;
  if (family === 'kind') return KIND_COLORS[id] ?? fromText(id);
  if (family === 'team') return teamColors.get(id) ?? fromText(id);
  return unitColors.get(id) ?? fromText(id);
}
