/**
 * The one place that names client apps and kinds of tools.
 *
 * Clients, the gateway and older versions write the same thing in different ways (`vscode`,
 * `vs-code`, `vscode-ext`). Each function first brings a spelling to one id, so a chart groups
 * them together, and then gives that id its name. No screen shows the stored value.
 */
import type { ToolCategory } from './types.js';

function toKey(raw: string | null | undefined): string {
  return (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function toReadableName(key: string): string {
  const words = key.replace(/-/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function indexSpellings<Id extends string>(
  groups: ReadonlyArray<readonly [id: Id, label: string, otherSpellings: readonly string[]]>,
): { idBySpelling: Map<string, Id>; labelById: Map<string, string> } {
  const idBySpelling = new Map<string, Id>();
  const labelById = new Map<string, string>();
  for (const [id, label, others] of groups) {
    labelById.set(id, label);
    for (const spelling of [id, ...others]) idBySpelling.set(toKey(spelling), id);
  }
  return { idBySpelling, labelById };
}

// ---------------------------------------------------------------------------
// Client apps
// ---------------------------------------------------------------------------

const CLIENT_APPS = indexSpellings([
  ['antigravity', 'Antigravity', []],
  ['antigravity-ide', 'Antigravity IDE', ['ide']],
  ['antigravity-cli', 'Antigravity CLI', ['cli', 'agy', 'agy-cli']],
  ['desktop', 'Antigravity Hub', ['hub', 'antigravity-hub', 'antigravity-desktop']],
  ['copilot-vscode', 'GitHub Copilot', ['copilot', 'github-copilot', 'copilot-chat']],
  ['copilot-cli', 'GitHub Copilot CLI', ['github-copilot-cli', 'copilot-agent-runtime']],
  [
    'vscode',
    'VS Code',
    ['vs-code', 'vscode-ext', 'vscode-extension', 'vscode-insiders', 'visual-studio-code'],
  ],
  ['visual-studio', 'Visual Studio', ['visualstudio']],
  [
    'jetbrains',
    'JetBrains',
    ['jetbrains-plugin', 'jetbrains-acp', 'jetbrains-ext', 'acp', 'intellij'],
  ],
  ['cursor', 'Cursor', []],
  ['claude-code', 'Claude Code', ['claude-cli', 'claude-code-cli', 'claude-code-vscode']],
  ['codex-cli', 'Codex CLI', ['codex', 'codex_cli_rs', 'openai-codex']],
  ['codex-vscode', 'Codex', ['codex_vscode']],
  ['web', 'Browser workspace', ['browser', 'website', 'browser-workspace', 'web-browser']],
  ['ci', 'CI runner', ['ci-agent', 'ci-runner', 'ci-workload']],
  ['api', 'API client', ['sdk', 'api-client']],
  ['antigravity-direct', 'Direct Vertex AI', []],
  ['antigravity-gateway', 'Unspecified client', []],
  [
    'console-test',
    'Test console',
    ['ops-live-console', 'ops-simulator', 'ops-model-test', 'ops-model-preflight', 'simulator'],
  ],
] as const);

/** One id for every spelling of a client app. An unknown app keeps its own name. */
export function normalizeClientSurface(raw: string | null | undefined): string {
  const key = toKey(raw);
  return CLIENT_APPS.idBySpelling.get(key) ?? key;
}

/** Every spelling, in lower case and with dashes, that means the same app. For filters in the database. */
export function clientSurfaceSpellings(raw: string): string[] {
  const id = normalizeClientSurface(raw);
  const known = [...CLIENT_APPS.idBySpelling].filter(([, app]) => app === id).map(([spelling]) => spelling);
  return known.length > 0 ? known : [id];
}

export function formatClientSurfaceLabel(raw: string | null | undefined): string {
  const id = normalizeClientSurface(raw);
  if (!id) return 'Unknown client';
  return CLIENT_APPS.labelById.get(id) ?? toReadableName(id);
}

// ---------------------------------------------------------------------------
// Kinds of tools
// ---------------------------------------------------------------------------

const TOOL_KINDS: ReadonlyArray<
  readonly [id: ToolCategory, label: string, otherSpellings: readonly string[]]
> = [
  ['filesystem', 'Files', ['file', 'files', 'file_system', 'fs']],
  ['terminal', 'Terminal', ['shell', 'bash']],
  ['code_search', 'Code search', ['codesearch', 'search']],
  ['mcp', 'MCP servers', ['mcp_server', 'mcp_servers', 'mcp_tool']],
  ['web_browser', 'Web and browser', ['web', 'browser', 'web_search']],
  ['subagent', 'Subagents', ['subagents']],
  ['planning', 'Planning', ['plan']],
  ['hook', 'Hooks', ['hooks']],
  ['command', 'Commands', ['commands']],
  ['other', 'Other', ['unknown']],
];

const TOOL_KIND_INDEX = indexSpellings(TOOL_KINDS);

export const TOOL_CATEGORY_LABELS = Object.fromEntries(
  TOOL_KINDS.map(([id, label]) => [id, label]),
) as Record<ToolCategory, string>;

/** Every way a kind of tool is written in stored records. */
export const TOOL_CATEGORY_SPELLINGS = Object.fromEntries(
  TOOL_KINDS.map(([id, , others]) => [id, [id, ...others]]),
) as unknown as Record<ToolCategory, readonly string[]>;

/** One id for every spelling of a kind of tool. Anything unknown counts as `other`. */
export function normalizeToolCategory(raw: string | null | undefined): ToolCategory {
  return TOOL_KIND_INDEX.idBySpelling.get(toKey(raw)) ?? 'other';
}

export function formatToolCategoryLabel(raw: string | null | undefined): string {
  const key = toKey(raw);
  const id = TOOL_KIND_INDEX.idBySpelling.get(key);
  if (id) return TOOL_CATEGORY_LABELS[id];
  return key ? toReadableName(key) : TOOL_CATEGORY_LABELS.other;
}
