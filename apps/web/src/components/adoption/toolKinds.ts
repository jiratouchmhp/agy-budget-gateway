import type { ToolCategory, ToolDailyPoint } from '@agy/shared';

export type ToolKind = 'filesystem' | 'mcp' | 'web_browser' | 'terminal' | 'code_search' | 'subagent' | 'other';

/** The kinds of tools with the colour they have in every chart. Rare kinds share the neutral colour. */
export const TOOL_KINDS: ReadonlyArray<{ id: ToolKind; label: string; color: string; daily: (d: ToolDailyPoint) => number }> = [
  { id: 'filesystem', label: 'Files', color: 'var(--viz-1)', daily: (d) => d.filesystem },
  { id: 'mcp', label: 'MCP servers', color: 'var(--viz-2)', daily: (d) => d.mcp },
  { id: 'web_browser', label: 'Web and browser', color: 'var(--viz-3)', daily: (d) => d.webBrowser },
  { id: 'terminal', label: 'Terminal', color: 'var(--viz-4)', daily: (d) => d.terminal },
  { id: 'code_search', label: 'Code search', color: 'var(--heat-2)', daily: (d) => d.codeSearch },
  { id: 'subagent', label: 'Subagents', color: 'var(--viz-1-strong)', daily: (d) => d.subagent },
  { id: 'other', label: 'Other', color: 'var(--viz-0)', daily: (d) => d.planning + d.other },
];

export function toolColor(category: ToolCategory): string {
  return TOOL_KINDS.find((k) => k.id === category)?.color ?? 'var(--viz-0)';
}
