import { describe, expect, it } from 'vitest';
import {
  TOOL_CATEGORY_LABELS,
  TOOL_CATEGORY_SPELLINGS,
  formatClientSurfaceLabel,
  formatToolCategoryLabel,
  normalizeClientSurface,
  normalizeToolCategory,
  type ToolCategory,
} from '@agy/shared';

describe('Names of client apps', () => {
  it.each([
    ['VS Code', ['vscode', 'vs-code', 'VSCode', 'vscode-ext', 'vscode_ext', 'vscode-extension']],
    ['JetBrains', ['jetbrains', 'jetbrains-plugin', 'jetbrains-acp', 'acp']],
    ['Antigravity CLI', ['antigravity-cli', 'antigravity_cli', 'agy-cli', 'agy_cli', 'cli']],
    ['Antigravity IDE', ['antigravity-ide', 'antigravity_ide', 'ide']],
    ['Antigravity Hub', ['hub', 'desktop']],
    ['Browser workspace', ['web', 'browser', 'website']],
    ['CI runner', ['ci', 'ci-agent', 'ci_workload']],
    ['API client', ['api', 'sdk']],
    ['Test console', ['ops-live-console', 'ops-model-test', 'simulator']],
    ['Direct Vertex AI', ['antigravity-direct']],
    ['Unspecified client', ['antigravity-gateway']],
  ])('%s', (label, spellings) => {
    expect(spellings.map((s) => formatClientSurfaceLabel(s))).toEqual(spellings.map(() => label));
    expect(new Set(spellings.map((s) => normalizeClientSurface(s))).size).toBe(1);
  });

  it('are readable for a client nobody has named yet, and for a missing one', () => {
    expect(formatClientSurfaceLabel('new_editor-beta')).toBe('New editor beta');
    expect(formatClientSurfaceLabel('  ')).toBe('Unknown client');
    expect(formatClientSurfaceLabel(null)).toBe('Unknown client');
  });
});

describe('Names of tool kinds', () => {
  it('are the same for every spelling', () => {
    for (const [kind, spellings] of Object.entries(TOOL_CATEGORY_SPELLINGS)) {
      for (const spelling of [...spellings, kind.toUpperCase()]) {
        expect(normalizeToolCategory(spelling)).toBe(kind);
        expect(formatToolCategoryLabel(spelling)).toBe(TOOL_CATEGORY_LABELS[kind as ToolCategory]);
      }
    }
    expect(['web', 'browser', 'web_browser'].map(formatToolCategoryLabel)).toEqual([
      'Web and browser',
      'Web and browser',
      'Web and browser',
    ]);
    expect(formatToolCategoryLabel('shell')).toBe('Terminal');
  });

  it('never show the stored value', () => {
    expect(formatToolCategoryLabel('image_editor')).toBe('Image editor');
    expect(formatToolCategoryLabel('')).toBe('Other');
    expect(normalizeToolCategory('image_editor')).toBe('other');
  });
});
