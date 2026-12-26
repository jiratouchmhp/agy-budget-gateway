#!/usr/bin/env node
/**
 * Text, typography, and plain-language gate for the web console (`apps/web/src`).
 *
 * Enforces GUIDE.md rules using the TypeScript AST parser (ignoring comments,
 * type annotations, identifiers, imports, and API URLs):
 *   1. Typography: only the six named text sizes (`text-caption`, `text-small`,
 *      `text-body`, `text-lead`, `text-title`, `text-display`) and >= 12px fontSize.
 *   2. Casing: no `uppercase` class names or `textTransform: 'uppercase'`.
 *   3. Words: no internal jargon in visible UI text/labels (`Plane A/B/C`,
 *      `agy:alerts`, `Redis`, `Phase 1/2`, `DPoP`, `MTD`, `EOM`, `P10/P50/P90`, `OTLP`).
 *
 *   4. Colours: no raw hex colours in `components/viz`, `components/ui` and `pages`. Colours are variables in
 *      `index.css`, so light, dark and every chart stay in step. Vendor logos keep their own colours.
 *
 * Usage:
 *   node scripts/check-web-text.mjs                   # All files; strict typography/uppercase + strict jargon on redesigned/shell files
 *   node scripts/check-web-text.mjs --strict-jargon   # Strict jargon on every file (enable after legacy pages are removed)
 *   node scripts/check-web-text.mjs --changed [ref]   # Strict on git-changed files under apps/web/src
 *   node scripts/check-web-text.mjs <file ...>        # Strict on explicit file/dir paths
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_SRC_DIR = path.join(REPO_ROOT, 'apps/web/src');
const SHARED_COPY_TARGETS = [
  path.join(REPO_ROOT, 'packages/shared/src/findings'),
  path.join(REPO_ROOT, 'packages/shared/src/monthSummary.ts'),
  path.join(REPO_ROOT, 'packages/shared/src/inbox.ts'),
  path.join(REPO_ROOT, 'packages/shared/src/rbac.ts'),
];

/** Kept empty now that all Phase 2 pages are redesigned; every file is checked strictly. */
export const LEGACY_JARGON_PENDING_REMOVAL = new Set([]);

const DISALLOWED_TEXT_SIZE_RE =
  /(?<![\w-])text-(xs|sm|base|lg|xl|[2-9]xl|\[\d+(?:\.\d+)?(?:px|rem|em)\])(?:\/[\w.[\]]+)?(?![\w-])/g;

const TAILWIND_CLASS_HINT_RE =
  /\b(text-|font-|flex|block|inline|grid|px-|py-|pt-|pb-|pl-|pr-|tracking-|rounded|border|bg-|w-|h-|p-|gap-|items-|justify-|leading-)/;

const JARGON_RE =
  /\b(Plane\s+[ABC]|agy:(?:alerts|model|budget|quota|spend|policy|user|team|bu|org|rate|cap|key|device|dpop)[\w:-]*|Redis|Phase\s+[12]|DPoP|MTD|EOM|P10|P50|P90|P95|P99|OTLP|BigQuery\s+ag_\w+)\b/g;

/** Folders where every colour must be a variable from `index.css`. */
const COLOR_CHECKED_DIRS = ['apps/web/src/components/viz/', 'apps/web/src/components/ui/', 'apps/web/src/pages/'];

/** Files in those folders that may keep raw colours, by path. */
export const RAW_COLOR_ALLOWED = new Set([]);

const RAW_HEX_COLOR_RE = /(?<![\w&/])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])/gi;

const VISIBLE_JSX_ATTRS = new Set([
  'title',
  'label',
  'subtitle',
  'lede',
  'hint',
  'placeholder',
  'description',
  'aria-label',
  'alt',
  'what',
  'body',
  'note',
  'heading',
  'emptyText',
  'confirmLabel',
  'cancelLabel',
  'actionLabel',
  'badge',
  'caption',
  'text',
  'message',
  'summary',
  'detail',
  'helperText',
  'info',
  'finding',
  'unitLabel',
]);

const VISIBLE_OBJECT_KEYS = new Set([
  'label',
  'title',
  'description',
  'subtitle',
  'lede',
  'hint',
  'detail',
  'placeholder',
  'message',
  'summary',
  'text',
  'body',
  'note',
  'heading',
  'caption',
  'emptyText',
  'what',
  'info',
  'p50',
  'p95',
  'p99',
  'shortLabel',
  'singleTitle',
  'blockedSingleTitle',
  'pluralPhrase',
  'blockedPluralPhrase',
  'explanation',
  'headline',
  'subline',
]);

const COMPARISON_OPS = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

function isIgnoredUrlOrPath(text) {
  const trimmed = text.trim();
  return (
    /^\/api\//.test(trimmed) ||
    /^(https?|wss?|mailto):\/\//i.test(trimmed) ||
    /^\/gateway\//.test(trimmed)
  );
}

function getPropertyNameText(nameNode) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function isInsideTypeNode(node) {
  let cur = node.parent;
  while (cur) {
    if (
      ts.isTypeNode(cur) ||
      ts.isInterfaceDeclaration(cur) ||
      ts.isTypeAliasDeclaration(cur) ||
      ts.isImportDeclaration(cur) ||
      ts.isExportDeclaration(cur)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function isInComparisonOrCase(node) {
  let cur = node;
  while (cur.parent) {
    const p = cur.parent;
    if (ts.isCaseClause(p) && p.expression === cur) return true;
    if (ts.isBinaryExpression(p) && COMPARISON_OPS.has(p.operatorToken.kind)) return true;
    if (
      ts.isCallExpression(p) &&
      ts.isPropertyAccessExpression(p.expression) &&
      ['includes', 'startsWith', 'endsWith', 'indexOf', 'get', 'set', 'has', 'delete'].includes(
        p.expression.name.text,
      )
    ) {
      return true;
    }
    if (
      ts.isConditionalExpression(p) &&
      p.condition === cur
    ) {
      return true;
    }
    if (
      ts.isJsxExpression(p) ||
      ts.isJsxAttribute(p) ||
      ts.isPropertyAssignment(p) ||
      ts.isReturnStatement(p)
    ) {
      break;
    }
    cur = p;
  }
  return false;
}

function isInClassContext(node) {
  let cur = node.parent;
  while (cur) {
    if (ts.isJsxAttribute(cur) && cur.name.getText() === 'className') return true;
    if (ts.isCallExpression(cur)) {
      const callee = cur.expression.getText();
      if (callee === 'cn' || callee === 'clsx' || callee === 'classNames') return true;
    }
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name) && /class/i.test(cur.name.text)) {
      return true;
    }
    if (ts.isPropertyAssignment(cur)) {
      const k = getPropertyNameText(cur.name);
      if (k && /class/i.test(k)) return true;
    }
    if (ts.isStatement(cur)) break;
    cur = cur.parent;
  }
  return false;
}

function isVisibleStringContext(node, isSharedCopy = false) {
  if (isInComparisonOrCase(node)) return false;

  // Walk up to find the nearest enclosing semantic context.
  let cur = node;
  while (cur.parent) {
    const p = cur.parent;

    // Directly inside a JSX attribute: only check attributes that render visible text.
    if (ts.isJsxAttribute(p)) {
      return VISIBLE_JSX_ATTRS.has(p.name.getText());
    }

    // Directly inside a JSX element's child expression (`<div>{'...'}</div>`).
    if (ts.isJsxExpression(p) && (ts.isJsxElement(p.parent) || ts.isJsxFragment(p.parent))) {
      return true;
    }

    // Inside an object literal property: check known visible UI field names.
    if (ts.isPropertyAssignment(p) && p.initializer === cur) {
      const key = getPropertyNameText(p.name);
      return Boolean(key && VISIBLE_OBJECT_KEYS.has(key));
    }

    // Inside a `return '...'` of a `format*Label` function, or any return in shared copy files.
    if (ts.isReturnStatement(p)) {
      if (isSharedCopy) return true;
      let fn = p.parent;
      while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
      if (fn && ts.isFunctionDeclaration(fn) && fn.name && /^format.*Label$/.test(fn.name.text)) {
        return true;
      }
      return false;
    }

    // Stop walking past calls that are clearly non-visible (console, events, URLs, etc.)
    if (ts.isCallExpression(p)) {
      const callee = p.expression.getText();
      if (
        /^(console\.|fetch$|requestJson$|window\.(addEventListener|removeEventListener|dispatchEvent)|document\.(addEventListener|removeEventListener|querySelector)|localStorage\.|sessionStorage\.)/.test(
          callee,
        )
      ) {
        return false;
      }
    }

    // Don't escape function boundaries when scanning expressions.
    if (ts.isFunctionLike(p) || ts.isVariableDeclaration(p)) {
      return false;
    }

    cur = p;
  }
  return false;
}

function extractStringChunks(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return [{ text: node.text, pos: node.getStart() }];
  }
  if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
    return [{ text: node.text, pos: node.getStart() }];
  }
  return [];
}

/**
 * Analyzes a single TypeScript/TSX source file and returns a list of findings.
 * Each finding has `{ file, line, column, kind: 'size' | 'uppercase' | 'jargon', match, detail }`.
 */
export function analyzeSource(filePath, sourceText) {
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const findings = [];

  function addFinding(pos, kind, match, detail) {
    const { line, character } = sf.getLineAndCharacterOfPosition(pos);
    findings.push({
      file: filePath,
      line: line + 1,
      column: character + 1,
      kind,
      match,
      detail,
    });
  }

  function checkTextForClassRules(text, pos, inClassCtx) {
    if (!text || isIgnoredUrlOrPath(text)) return;

    // 1. Disallowed Tailwind text sizes
    DISALLOWED_TEXT_SIZE_RE.lastIndex = 0;
    let m;
    while ((m = DISALLOWED_TEXT_SIZE_RE.exec(text)) !== null) {
      addFinding(
        pos + m.index,
        'size',
        m[0],
        `Use one of the six text sizes (text-caption, text-small, text-body, text-lead, text-title, text-display) instead of "${m[0]}"`,
      );
    }

    // 2. Styled `uppercase` in class strings
    if (/(?:^|\s|!|:)uppercase(?=$|\s)/.test(text) && (inClassCtx || TAILWIND_CLASS_HINT_RE.test(text))) {
      const idx = text.search(/(?:^|\s|!|:)uppercase(?=$|\s)/);
      addFinding(
        pos + Math.max(0, idx),
        'uppercase',
        'uppercase',
        'Do not use CSS uppercase styling (GUIDE.md: sentence case, no capitals for style)',
      );
    }
  }

  function checkTextForJargon(text, pos) {
    if (!text || isIgnoredUrlOrPath(text)) return;
    JARGON_RE.lastIndex = 0;
    let m;
    while ((m = JARGON_RE.exec(text)) !== null) {
      addFinding(
        pos + m.index,
        'jargon',
        m[1],
        `Replace internal term "${m[1]}" with plain language (see GUIDE.md)`,
      );
    }
  }

  function checkFontSizeValue(valNode) {
    if (!valNode) return;
    let num = null;
    if (ts.isNumericLiteral(valNode)) {
      num = Number(valNode.text);
    } else if (ts.isStringLiteral(valNode)) {
      const m = valNode.text.trim().match(/^(\d+(?:\.\d+)?)(?:px)?$/i);
      if (m) num = Number(m[1]);
    } else if (ts.isJsxExpression(valNode) && valNode.expression) {
      checkFontSizeValue(valNode.expression);
      return;
    }
    if (num !== null && Number.isFinite(num) && num < 12) {
      addFinding(
        valNode.getStart(),
        'size',
        `fontSize=${num}`,
        `Minimum font size is 12px (found ${num}px)`,
      );
    }
  }

  const checksColors = COLOR_CHECKED_DIRS.some((dir) => filePath.startsWith(dir)) && !RAW_COLOR_ALLOWED.has(filePath);

  function checkTextForColors(text, pos) {
    if (!checksColors || isIgnoredUrlOrPath(text)) return;
    for (const match of text.matchAll(RAW_HEX_COLOR_RE)) {
      // A bare "#123" in a sentence is a number, not a colour.
      if (/^#\d+$/.test(match[0]) && text.trim() !== match[0]) continue;
      addFinding(pos + match.index, 'color', match[0], `Use a colour variable from index.css instead of "${match[0]}"`);
    }
  }

  function visit(node) {
    if (isInsideTypeNode(node)) return;

    // JSX text content (`<span>Plane A</span>`)
    if (ts.isJsxText(node)) {
      const text = node.getText(sf);
      if (text.trim()) {
        checkTextForJargon(text, node.getStart(sf));
      }
      return;
    }

    // JSX `fontSize={10}` or `fontSize="11px"`
    if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'fontSize' && node.initializer) {
      checkFontSizeValue(node.initializer);
    }

    // Object property `{ fontSize: 10 }` or `{ textTransform: 'uppercase' }`
    if (ts.isPropertyAssignment(node)) {
      const key = getPropertyNameText(node.name);
      if (key === 'fontSize') {
        checkFontSizeValue(node.initializer);
      } else if (
        key === 'textTransform' &&
        ts.isStringLiteral(node.initializer) &&
        node.initializer.text.trim().toLowerCase() === 'uppercase'
      ) {
        addFinding(
          node.initializer.getStart(sf),
          'uppercase',
          "textTransform: 'uppercase'",
          'Do not use textTransform: uppercase',
        );
      }
    }

    // String literals & template chunks
    const chunks = extractStringChunks(node);
    if (chunks.length > 0) {
      const isSharedCopy = filePath.startsWith('packages/shared/src/');
      const inClassCtx = !isSharedCopy && isInClassContext(node);
      const visible = isSharedCopy
        ? !isInComparisonOrCase(node) && isVisibleStringContext(node, true)
        : !inClassCtx && isVisibleStringContext(node, false);
      for (const chunk of chunks) {
        if (!isSharedCopy) {
          checkTextForClassRules(chunk.text, chunk.pos, inClassCtx);
          checkTextForColors(chunk.text, chunk.pos);
        }
        if (visible) {
          checkTextForJargon(chunk.text, chunk.pos);
        }
      }
      return;
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return findings;
}

function collectFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, out);
    } else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function collectDefaultFiles() {
  const out = collectFiles(WEB_SRC_DIR);
  for (const target of SHARED_COPY_TARGETS) {
    if (!fs.existsSync(target)) continue;
    if (fs.statSync(target).isDirectory()) {
      collectFiles(target, out);
    } else {
      out.push(target);
    }
  }
  return out.sort();
}

function listChangedWebFiles(baseRef) {
  const scopePaths = [
    'apps/web/src',
    'packages/shared/src/findings',
    'packages/shared/src/monthSummary.ts',
    'packages/shared/src/inbox.ts',
    'packages/shared/src/rbac.ts',
  ];
  const args = baseRef
    ? ['diff', '--name-only', '--diff-filter=ACMRT', `${baseRef}...HEAD`, '--', ...scopePaths]
    : ['status', '--porcelain', '--', ...scopePaths];
  const raw = execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
  const paths = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const rel = baseRef ? line.trim() : line.slice(3).trim().replace(/^.* -> /, '');
    if (/\.tsx?$/.test(rel) && !/\.(test|spec)\.tsx?$/.test(rel)) {
      const abs = path.join(REPO_ROOT, rel);
      if (fs.existsSync(abs)) paths.push(abs);
    }
  }
  return [...new Set(paths)].sort();
}

function main() {
  const argv = process.argv.slice(2);
  let strictJargon = false;
  let changedMode = false;
  let changedBase = '';
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--strict-jargon' || arg === '--strict') {
      strictJargon = true;
    } else if (arg === '--changed') {
      changedMode = true;
      if (argv[i + 1] && !argv[i + 1].startsWith('-')) {
        changedBase = argv[++i];
      }
    } else if (arg.startsWith('--changed=')) {
      changedMode = true;
      changedBase = arg.slice('--changed='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/check-web-text.mjs [--strict-jargon] [--changed [baseRef]] [path ...]',
      );
      process.exit(0);
    } else {
      positional.push(arg);
    }
  }

  let files = [];
  let enforceAllJargon = strictJargon;

  if (positional.length > 0) {
    enforceAllJargon = true;
    for (const p of positional) {
      const abs = path.resolve(p);
      if (!fs.existsSync(abs)) {
        console.error(`Path not found: ${p}`);
        process.exit(1);
      }
      if (fs.statSync(abs).isDirectory()) {
        collectFiles(abs, files);
      } else {
        files.push(abs);
      }
    }
  } else if (changedMode) {
    enforceAllJargon = true;
    files = listChangedWebFiles(changedBase);
  } else {
    files = collectDefaultFiles();
  }

  const blocking = [];
  const legacyPending = [];

  for (const abs of files) {
    const rel = path.relative(REPO_ROOT, abs).replace(/\\/g, '/');
    const source = fs.readFileSync(abs, 'utf8');
    const findings = analyzeSource(rel, source);
    for (const f of findings) {
      const deferredLegacy =
        !enforceAllJargon &&
        LEGACY_JARGON_PENDING_REMOVAL.has(rel) &&
        (f.kind === 'jargon' || (f.kind === 'uppercase' && rel === 'apps/web/src/pages/OpsSettingsPage.tsx'));
      if (deferredLegacy) {
        legacyPending.push(f);
      } else {
        blocking.push(f);
      }
    }
  }

  if (blocking.length > 0) {
    console.error(`[FAIL] Web text & typography check found ${blocking.length} violation(s):`);
    for (const f of blocking) {
      console.error(`  ${f.file}:${f.line}:${f.column} [${f.kind}] ${f.detail}`);
    }
    process.exit(1);
  }

  if (legacyPending.length > 0) {
    const legacyFiles = new Set(legacyPending.map((f) => f.file));
    const jargonCount = legacyPending.filter((f) => f.kind === 'jargon').length;
    const upperCount = legacyPending.filter((f) => f.kind === 'uppercase').length;
    const pendingParts = [
      ...(jargonCount ? [`${jargonCount} jargon`] : []),
      ...(upperCount ? [`${upperCount} legacy uppercase (OpsSettingsPage.tsx)`] : []),
    ];
    console.log(
      `[OK] Web text & typography check passed across ${files.length} file(s) ` +
        `(0 text-size violations; 0 uppercase/jargon violations in active/redesigned files; ` +
        `${pendingParts.join(', ')} remain in ${legacyFiles.size} legacy file(s) slated for removal — run with --strict-jargon to list all).`,
    );
  } else {
    console.log(
      `[OK] Web text & typography check passed across ${files.length} file(s) (0 violations).`,
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
