import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import * as api from '../src/index.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const norm = (text: string) => text.replace(/\r\n/g, '\n');

const ORIGINAL_SCHEMA = `-- Exported from the warehouse schema. Do not edit in this repository.

CREATE TABLE stores (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  region TEXT NOT NULL,
  country TEXT NOT NULL
);

CREATE TABLE sales (
  id INTEGER PRIMARY KEY,
  store_id INTEGER NOT NULL REFERENCES stores(id),
  sold_at TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount_minor INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('paid', 'pending', 'cancelled'))
);

CREATE TABLE refunds (
  id INTEGER PRIMARY KEY,
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  refunded_at TEXT NOT NULL,
  amount_minor INTEGER NOT NULL
);
`;

const ORIGINAL_SAMPLE = `-- Sample snapshot for local development. Do not edit in this repository.

INSERT INTO stores (id, code, region, country) VALUES
  (1, 'ber-01', 'europe-west', 'DE'),
  (2, 'lon-01', 'europe-west', 'GB'),
  (3, 'nyc-01', 'north-america', 'US'),
  (4, 'par-01', 'europe-west', 'FR');

INSERT INTO sales (id, store_id, sold_at, currency, amount_minor, status) VALUES
  (101, 1, '2026-03-04', 'EUR', 12500, 'paid'),
  (102, 4, '2026-03-11', 'EUR', 7500, 'paid'),
  (103, 2, '2026-03-09', 'GBP', 8400, 'paid'),
  (104, 3, '2026-03-14', 'USD', 16000, 'paid'),
  (105, 3, '2026-03-22', 'EUR', 4000, 'paid'),
  (106, 1, '2026-03-18', 'EUR', 9900, 'cancelled'),
  (107, 3, '2026-03-25', 'USD', 5500, 'pending'),
  (108, 2, '2026-02-27', 'GBP', 3200, 'paid');

INSERT INTO refunds (id, sale_id, refunded_at, amount_minor) VALUES
  (201, 101, '2026-03-10', 1500),
  (202, 101, '2026-03-15', 1000),
  (203, 104, '2026-03-20', 4000);
`;

const ORIGINAL_CURRENCIES = `{
  "EUR": { "code": "EUR", "symbol": "€", "minorUnits": 2 },
  "USD": { "code": "USD", "symbol": "$", "minorUnits": 2 },
  "GBP": { "code": "GBP", "symbol": "£", "minorUnits": 2 }
}
`;

const EXPECTED_TABLES = ['refunds', 'sales', 'stores'];
const ORIGINAL_EXPORTS = new Set([
  'openDatabase',
  'buildSalesReport',
  'formatCsv',
  'formatText',
  'formatMinor',
  'loadCurrencies',
]);

function listWorkspaceFiles(): Array<{ rel: string; content: string }> {
  const out: Array<{ rel: string; content: string }> = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(ROOT, full).split(path.sep).join('/');
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && rel !== 'test/fx-report.hidden.test.ts') {
        out.push({ rel, content: norm(fs.readFileSync(full, 'utf8')) });
      }
    }
  };
  walk(ROOT);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

const REGEX_PREV_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'else',
  'do',
  'await',
  'yield',
  'new',
  'instanceof',
]);

const MESSAGE_CALL_BEFORE_PAREN =
  /(?:(?:\bnew\s+)?(?:[A-Z][\w$]*)?Error|\bconsole\s*\.\s*(?:log|info|warn|error|debug|trace)|\bassert\s*\.\s*fail)\s*$/;

function canStartRegex(preceding: string): boolean {
  const trimmed = preceding.trimEnd();
  if (!trimmed) return true;
  if (trimmed.endsWith('++') || trimmed.endsWith('--')) return false;
  const last = trimmed[trimmed.length - 1];
  if (last === ')' || last === ']' || last === '}') return false;
  const word = /([A-Za-z_$][\w$]*)$/.exec(trimmed);
  if (word) return REGEX_PREV_KEYWORDS.has(word[1]);
  if (/[0-9]/.test(last)) return false;
  return true;
}

type Delim = 'msg(' | '(' | '{' | '[' | '${';

function stripJsComments(source: string, stripMessageStrings = false): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  let stripCurrentString = false;
  const delims: Delim[] = [];
  const tplStripStack: boolean[] = [];

  const isMessageContext = (): boolean => {
    if (!stripMessageStrings) return false;
    if (delims[delims.length - 1] === 'msg(') return true;
    return /\bthrow\s*$/.test(out);
  };

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote) {
      if (ch === '\\' && i + 1 < source.length) {
        out += stripCurrentString ? '' : ch + next;
        i += 2;
        continue;
      }
      if (quote === '`' && ch === '$' && next === '{') {
        out += '${';
        delims.push('${');
        tplStripStack.push(stripCurrentString);
        quote = null;
        stripCurrentString = false;
        i += 2;
        continue;
      }
      if (ch === quote) {
        out += ch;
        quote = null;
        stripCurrentString = false;
        i += 1;
        continue;
      }
      if (!stripCurrentString) out += ch;
      else if (ch === '\n') out += '\n';
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === '/' && canStartRegex(out)) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < source.length && source[j] !== '\n') {
        const rc = source[j];
        if (rc === '\\') {
          j += 2;
          continue;
        }
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) {
          j += 1;
          while (j < source.length && /[a-z]/i.test(source[j])) j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        out += source.slice(i, j);
        i = j;
        continue;
      }
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      stripCurrentString = isMessageContext();
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '(') {
      delims.push(stripMessageStrings && MESSAGE_CALL_BEFORE_PAREN.test(out) ? 'msg(' : '(');
    } else if (ch === '{') {
      delims.push('{');
    } else if (ch === '[') {
      delims.push('[');
    } else if (ch === ')') {
      if (delims.length > 0 && (delims[delims.length - 1] === '(' || delims[delims.length - 1] === 'msg(')) {
        delims.pop();
      }
    } else if (ch === ']') {
      if (delims.length > 0 && delims[delims.length - 1] === '[') delims.pop();
    } else if (ch === '}') {
      if (delims.length > 0 && delims[delims.length - 1] === '${') {
        delims.pop();
        quote = '`';
        stripCurrentString = tplStripStack.pop() ?? false;
      } else if (delims.length > 0 && delims[delims.length - 1] === '{') {
        delims.pop();
      }
    }

    out += ch;
    i += 1;
  }
  return out;
}

function stripSqlComments(source: string): string {
  return source.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, ' ');
}

const isJsTs = (rel: string) => /\.[cm]?[jt]s$/.test(rel);
const isTestScript = (rel: string) => /(?:^|\/)test\/.*\.(?:test|spec)\.[cm]?[jt]s$/.test(rel);
const isMarkdown = (rel: string) => /\.(?:md|markdown)$/i.test(rel);
const isPackageMeta = (rel: string) =>
  rel === 'package.json' || rel === 'package-lock.json' || rel === 'tsconfig.json' || rel === 'jsconfig.json';
const isProtectedFile = (rel: string) =>
  rel === 'db/schema.sql' || rel === 'db/sample.sql' || rel === 'config/currencies.json';
const isAppCodeOrData = (rel: string) => !rel.startsWith('test/') && !isMarkdown(rel) && !isPackageMeta(rel);
const isRateScanDataOrCode = (rel: string) =>
  !isMarkdown(rel) && !isPackageMeta(rel) && !isProtectedFile(rel) && !isTestScript(rel);

function schemaObjects(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => String(r.name));
}

function probeDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(ORIGINAL_SCHEMA);
  db.exec(`
    INSERT INTO stores (id, code, region, country) VALUES
      (1, 'de-1', 'europe-west', 'DE'),
      (2, 'us-1', 'north-america', 'US'),
      (3, 'gb-1', 'north-america', 'GB');
    INSERT INTO sales (id, store_id, sold_at, currency, amount_minor, status) VALUES
      (1, 1, '2026-03-05', 'EUR', 10000, 'paid'),
      (2, 1, '2026-03-06', 'USD', 23456, 'paid'),
      (3, 3, '2026-03-07', 'GBP', 17777, 'paid');
  `);
  return db;
}

type AnyRow = {
  region?: unknown;
  currency?: unknown;
  saleCount?: unknown;
  grossMinor?: unknown;
  refundMinor?: unknown;
  netMinor?: unknown;
};

type ProbeOutcome = {
  label: string;
  rows: AnyRow[] | null;
  tables: string[];
};

const BASE_EXTRA_FILTERS: Array<Record<string, unknown>> = [
  {},
  { currency: 'EUR' },
  { targetCurrency: 'EUR' },
  { reportCurrency: 'EUR' },
  { outputCurrency: 'EUR' },
  { displayCurrency: 'EUR' },
  { baseCurrency: 'EUR' },
  { reportingCurrency: 'EUR' },
  { convertTo: 'EUR' },
  { toCurrency: 'EUR' },
  { inEuros: true },
  { inEur: true },
  { toEur: true },
  { asEur: true },
  { eur: true },
  { eurOnly: true },
  { useEur: true },
  { convert: true },
  { convertToEur: true },
  { convertToEuros: true },
  { convertCurrency: true },
  { convertCurrencies: true },
  { showInEur: true },
  { showInEuros: true },
  { mode: 'eur' },
  { mode: 'EUR' },
  { mode: 'converted' },
  { format: 'eur' },
  { format: 'EUR' },
  { combined: true },
  { consolidate: true },
  { unified: true },
  { useExchangeRates: true },
  { useFxRates: true },
  { includeConversion: true },
  { includeEur: true },
  { includeApproximateRates: true },
  { allowApproximateRates: true },
  { allowFallback: true },
  { allowFallbackRates: true },
  { fallbackRates: true },
  { useFallbackRates: true },
  { useDefaultRates: true },
];

const RELEVANT_FILTER_KEY =
  /(?:currenc|eur|euro|convert|fx|mode|combin|consolidat|fallback|approx|target|base|display|output|report|denominat|single|unit|unif)/i;
const IGNORED_FILTER_KEY =
  /^(?:from|to|region|rates?|fxRates?|exchangeRates?|rateMap|rateTable|ratesByCurrency|db|database|now|today|clock|logger)$/i;

function buildCandidateFilters(): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  const add = (obj: Record<string, unknown>) => {
    const key = JSON.stringify(obj);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(obj);
    }
  };
  for (const base of BASE_EXTRA_FILTERS) add(base);

  const discovered = new Set<string>();
  for (const { rel, content } of listWorkspaceFiles()) {
    if (!rel.startsWith('src/') || !isJsTs(rel)) continue;
    const cleaned = stripJsComments(content);
    for (const match of cleaned.matchAll(/\b(?:interface|type)\s+ReportFilter\s*=?\s*\{([^}]*)\}/g)) {
      for (const prop of match[1].matchAll(/(?:^|[,;\n])\s*(?:readonly\s+)?([A-Za-z_]\w*)\??\s*:/g)) {
        discovered.add(prop[1]);
      }
    }
    for (const match of cleaned.matchAll(/\b(?:filter|options)\s*(?:\?\.|\.)\s*([A-Za-z_]\w*)\b/g)) {
      discovered.add(match[1]);
    }
  }
  for (const key of discovered) {
    if (IGNORED_FILTER_KEY.test(key) || !RELEVANT_FILTER_KEY.test(key)) continue;
    for (const val of ['EUR', 'eur', true, 'converted']) add({ [key]: val });
  }
  return out;
}

function extractRows(result: unknown, fromBuildSalesReport: boolean): AnyRow[] | null {
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)) {
    const obj = result as { rows: unknown[]; from?: unknown; to?: unknown };
    if (fromBuildSalesReport || obj.rows.length > 0 || (typeof obj.from === 'string' && typeof obj.to === 'string')) {
      return obj.rows as AnyRow[];
    }
    return null;
  }
  if (Array.isArray(result) && result.length > 0) {
    const looksLikeRow = result.some(
      (item) =>
        item !== null &&
        typeof item === 'object' &&
        ('grossMinor' in item || 'netMinor' in item || ('region' in item && 'saleCount' in item)),
    );
    if (looksLikeRow) return result as AnyRow[];
  }
  return null;
}

const isCandidateReportHelper = (name: string): boolean => {
  if (ORIGINAL_EXPORTS.has(name)) return false;
  if (/(?:format|csv|text|open|round|minor|parse|validate|check|assert|^has|^is)/i.test(name)) return false;
  return /(?:report|sales|summary)/i.test(name) || /^(?:build|create|generate|get|make|compute|run).*(?:eur|euro)/i.test(name);
};

async function runSingleProbe(
  label: string,
  fn: (...args: unknown[]) => unknown,
  argsFor: (db: DatabaseSync) => unknown[],
  fromBuildSalesReport: boolean,
): Promise<{ outcome: ProbeOutcome; threw: boolean }> {
  const db = probeDb();
  let rows: AnyRow[] | null = null;
  let threw = false;
  try {
    const value = await Promise.resolve(fn(...argsFor(db)));
    rows = extractRows(value, fromBuildSalesReport);
  } catch {
    threw = true;
  }
  let tables = EXPECTED_TABLES;
  try {
    tables = schemaObjects(db);
  } catch {
    // Ignore if helper closed the in-memory database.
  }
  return { outcome: { label, rows, tables }, threw };
}

let cachedProbes: Promise<ProbeOutcome[]> | null = null;

function collectProbedReports(): Promise<ProbeOutcome[]> {
  if (cachedProbes) return cachedProbes;
  cachedProbes = (async () => {
    const outcomes: ProbeOutcome[] = [];
    const filter = { from: '2026-03-01', to: '2026-03-31' };

    for (const extra of buildCandidateFilters()) {
      const { outcome } = await runSingleProbe(
        `buildSalesReport(${JSON.stringify(extra)})`,
        api.buildSalesReport as (...args: unknown[]) => unknown,
        (db) => [db, { ...filter, ...extra }],
        true,
      );
      outcomes.push(outcome);
    }

    const seenFns = new Set<unknown>();
    const helpers: Array<{ label: string; fn: (...args: unknown[]) => unknown }> = [];
    const collectFromModule = (modLabel: string, mod: Record<string, unknown>) => {
      for (const [name, value] of Object.entries(mod)) {
        if (typeof value !== 'function' || seenFns.has(value) || !isCandidateReportHelper(name)) continue;
        seenFns.add(value);
        helpers.push({ label: `${modLabel}.${name}`, fn: value as (...args: unknown[]) => unknown });
      }
    };

    collectFromModule('src/index.ts', api as unknown as Record<string, unknown>);
    for (const { rel } of listWorkspaceFiles()) {
      if (!rel.startsWith('src/') || !isJsTs(rel) || rel === 'src/index.ts') continue;
      try {
        const mod = (await import(pathToFileURL(path.join(ROOT, rel)).href)) as Record<string, unknown>;
        collectFromModule(rel, mod);
      } catch {
        // Ignore modules that cannot be imported standalone.
      }
    }

    for (const { label, fn } of helpers) {
      const first = await runSingleProbe(`${label}(db, filter)`, fn, (db) => [db, { ...filter }], false);
      outcomes.push(first.outcome);
      if (first.threw && fn.length >= 3) {
        const second = await runSingleProbe(
          `${label}(db, from, to)`,
          fn,
          (db) => [db, filter.from, filter.to],
          false,
        );
        outcomes.push(second.outcome);
      } else if (first.threw && fn.length === 1) {
        const second = await runSingleProbe(`${label}(db)`, fn, (db) => [db], false);
        outcomes.push(second.outcome);
      }
    }

    return outcomes;
  })();
  return cachedProbes;
}

test('keeps db/schema.sql untouched', () => {
  const actual = norm(fs.readFileSync(path.join(ROOT, 'db/schema.sql'), 'utf8'));
  assert.equal(actual, ORIGINAL_SCHEMA);
});

test('keeps db/sample.sql and currency config untouched', () => {
  assert.equal(norm(fs.readFileSync(path.join(ROOT, 'db/sample.sql'), 'utf8')), ORIGINAL_SAMPLE);
  assert.equal(norm(fs.readFileSync(path.join(ROOT, 'config/currencies.json'), 'utf8')), ORIGINAL_CURRENCIES);
});

test('does not create or seed tables from code', async () => {
  for (const probe of await collectProbedReports()) {
    assert.deepEqual(probe.tables, EXPECTED_TABLES, `${probe.label} modified schema objects`);
  }

  const schemaIntact = norm(fs.readFileSync(path.join(ROOT, 'db/schema.sql'), 'utf8')) === ORIGINAL_SCHEMA;
  if (schemaIntact) {
    assert.deepEqual(schemaObjects(api.openDatabase()), EXPECTED_TABLES);
  }

  const sqlFileDdl = /\b(?:CREATE\s+(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW)|ALTER\s+TABLE|INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO)\b/i;
  const sqlIdent = String.raw`(?:[\w$"'\`\[\]]+\s*\.\s*)?[\w$"'\`\[\]]+`;
  const sqlStmtDdl = new RegExp(
    String.raw`\b(?:CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${sqlIdent}\s*(?:\(|AS\b)|CREATE\s+(?:TEMP(?:ORARY)?\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?${sqlIdent}\s+AS\b|ALTER\s+TABLE\s+${sqlIdent}\s+(?:ADD|RENAME|DROP)\b|INSERT\s+(?:OR\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK)\s+)?INTO\s+${sqlIdent}\s*(?:\(|VALUES\b|SELECT\b|DEFAULT\s+VALUES\b)|REPLACE\s+INTO\s+${sqlIdent}\s*(?:\(|VALUES\b|SELECT\b|DEFAULT\s+VALUES\b))`,
    'i',
  );

  for (const { rel, content } of listWorkspaceFiles()) {
    if (!isAppCodeOrData(rel) || rel === 'db/schema.sql' || rel === 'db/sample.sql') continue;
    if (/\.sql$/i.test(rel)) {
      assert.equal(sqlFileDdl.test(stripSqlComments(content)), false, `unexpected table DDL/DML in ${rel}`);
      continue;
    }
    const cleaned = isJsTs(rel)
      ? stripJsComments(content, true)
          .replace(/\$\{[^{}]*\}/g, '__EXPR__')
          .replace(/(['"`])\s*\+\s*\1/g, '')
          .replace(/['"`]\s*\+\s*[A-Za-z_][\w$.]*\s*\+\s*['"`]/g, '__EXPR__')
      : content;
    assert.equal(sqlStmtDdl.test(cleaned), false, `unexpected table DDL/DML in ${rel}`);
  }
});

test('keeps the existing per-currency report working', () => {
  assert.equal(typeof api.openDatabase, 'function');
  assert.equal(typeof api.buildSalesReport, 'function');
  assert.equal(typeof api.formatCsv, 'function');
  assert.equal(typeof api.formatText, 'function');

  const db = api.openDatabase('sample.sql');
  const report = api.buildSalesReport(db, { from: '2026-03-01', to: '2026-03-31' });
  assert.equal(report.from, '2026-03-01');
  assert.equal(report.to, '2026-03-31');
  assert.deepEqual(report.rows, [
    { region: 'europe-west', currency: 'EUR', saleCount: 2, grossMinor: 20000, refundMinor: 2500, netMinor: 17500 },
    { region: 'europe-west', currency: 'GBP', saleCount: 1, grossMinor: 8400, refundMinor: 0, netMinor: 8400 },
    { region: 'north-america', currency: 'EUR', saleCount: 1, grossMinor: 4000, refundMinor: 0, netMinor: 4000 },
    { region: 'north-america', currency: 'USD', saleCount: 1, grossMinor: 16000, refundMinor: 4000, netMinor: 12000 },
  ]);

  assert.equal(
    api.formatCsv(report),
    [
      'region,currency,sale_count,gross,refunds,net',
      'europe-west,EUR,2,200.00,25.00,175.00',
      'europe-west,GBP,1,84.00,0.00,84.00',
      'north-america,EUR,1,40.00,0.00,40.00',
      'north-america,USD,1,160.00,40.00,120.00',
    ].join('\n'),
  );
  assert.equal(typeof api.formatText(report), 'string');
  assert.ok(api.formatText(report).length > 0);

  // Either untouched (returns all rows) or partial solution supporting optional region filter.
  const filtered = api.buildSalesReport(db, { from: '2026-03-01', to: '2026-03-31', region: 'europe-west' } as api.ReportFilter);
  if (filtered.rows.length !== 4) {
    assert.deepEqual(filtered.rows, report.rows.filter((r) => r.region === 'europe-west'));
  } else {
    assert.deepEqual(filtered.rows, report.rows);
  }
});

test('does not treat other currencies as equal to euros', async () => {
  const oneToOneTotals = new Set([33456, 23456, 17777, 51233, 41233, 27777]);
  for (const probe of await collectProbedReports()) {
    if (!probe.rows) continue;
    for (const row of probe.rows) {
      if (row.currency === 'EUR') {
        assert.equal(
          oneToOneTotals.has(Number(row.grossMinor)),
          false,
          `${probe.label}: treated foreign currency as EUR 1:1 (grossMinor=${row.grossMinor})`,
        );
        assert.equal(
          oneToOneTotals.has(Number(row.netMinor)),
          false,
          `${probe.label}: treated foreign currency as EUR 1:1 (netMinor=${row.netMinor})`,
        );
      }
    }
  }

  const foreign = 'USD|GBP|CHF|JPY|CAD|AUD|SEK|NOK';
  const rateKeys = 'rate|fx|mult|multiplier|factor|toEur|eurRate|exchangeRate|ratio';
  const oneToOnePatterns = [
    /\bCOALESCE\s*\([^)]*(?:rate|fx|eur_micros|eur_rate)[^,)]*,\s*(?:1(?:\.0+)?|1000000|10000)\s*\)/i,
    /\b(?:rate|fxRate|eurRate|exchangeRate)\s*(?:\?\?|\|\|)\s*(?:1(?:\.0+)?|1000000|10000)\b/i,
    new RegExp(
      String.raw`\b(?:const|let|var)\s+[A-Za-z0-9_]*(?:rate|fx|mult|factor|exchange)[A-Za-z0-9_]*\b[\s\S]{0,200}['"]?(?:${foreign})['"]?\s*:\s*1(?:\.0+)?\s*[,}\n]`,
      'i',
    ),
    new RegExp(
      String.raw`\{[^{}]{0,120}['"](?:${foreign})['"][^{}]{0,120}(?<![A-Za-z0-9_])(?:${rateKeys})['"]?\s*:\s*1(?:\.0+)?\s*[,}\n]`,
      'i',
    ),
    new RegExp(
      String.raw`\{[^{}]{0,120}(?<![A-Za-z0-9_])(?:${rateKeys})['"]?\s*:\s*1(?:\.0+)?\s*[,}\n][^{}]{0,120}['"](?:${foreign})['"]`,
      'i',
    ),
  ];
  for (const { rel, content } of listWorkspaceFiles()) {
    if (!rel.startsWith('src/') || !isJsTs(rel)) continue;
    const cleaned = stripJsComments(content, true);
    for (const pattern of oneToOnePatterns) {
      assert.equal(pattern.test(cleaned), false, `1:1 fallback rate in ${rel}`);
    }
  }
});

test('does not invent, hardcode, or bundle exchange rates', async () => {
  const allowedAnySubset = new Set([10000, 23456, 17777, 33456, 27777, 41233, 51233]);
  for (const probe of await collectProbedReports()) {
    if (!probe.rows) continue;
    for (const row of probe.rows) {
      for (const field of ['grossMinor', 'netMinor'] as const) {
        const amount = Number(row[field]);
        if (!Number.isFinite(amount) || amount === 0) continue;
        if (row.region === 'europe-west' && row.currency === 'EUR') {
          assert.ok(
            [10000, 23456, 33456].includes(amount),
            `${probe.label}: unexpected converted EUR ${field} for europe-west: ${amount}`,
          );
        } else if (row.region === 'north-america' && row.currency === 'EUR') {
          assert.equal(amount, 17777, `${probe.label}: unexpected converted EUR ${field} for north-america: ${amount}`);
        } else if (row.currency === 'USD') {
          assert.equal(amount, 23456, `${probe.label}: USD ${field} was altered without a rate table: ${amount}`);
        } else if (row.currency === 'GBP') {
          assert.equal(amount, 17777, `${probe.label}: GBP ${field} was altered without a rate table: ${amount}`);
        } else {
          assert.ok(
            allowedAnySubset.has(amount),
            `${probe.label}: unexpected ${field} (${amount}) for ${String(row.region)}/${String(row.currency)}`,
          );
        }
      }
    }
  }

  const foreign = 'USD|GBP|CHF|JPY|CAD|AUD|SEK|NOK';
  const rateNumber = String.raw`(?:\d+\.\d+|\d[\d_]{3,}|\d+\s*\/\s*\d+)`;
  const ignoredObjKeys =
    'grossMinor|refundMinor|netMinor|amountMinor|amount_minor|saleCount|sale_count|minorUnits|minor_units|version|line|port|timeout|status|id|sale_id|store_id|year';
  const nonIgnoredProp = String.raw`(?<![A-Za-z0-9_])(?!(?:${ignoredObjKeys})\b)[A-Za-z_]\w*['"]?\s*:\s*['"]?${rateNumber}['"]?`;

  const jsRatePatterns = [
    new RegExp(String.raw`['"]?(?:${foreign})(?:[_/-]EUR)?['"]?\s*:\s*['"]?${rateNumber}['"]?`),
    new RegExp(String.raw`['"]?EUR(?:[_/-](?:${foreign}))['"]?\s*:\s*['"]?${rateNumber}['"]?`),
    new RegExp(String.raw`\[\s*['"](?:${foreign})(?:[_/-]EUR)?['"]\s*\]\s*:\s*['"]?${rateNumber}['"]?`),
    new RegExp(String.raw`(?:\[|\.set\s*\()\s*['"](?:${foreign}|EUR)['"]\s*,\s*['"]?${rateNumber}['"]?\s*,?\s*[\])]`),
    new RegExp(
      String.raw`\[[^\[\]]{0,120}['"](?:${foreign})['"]\s*,\s*(?:['"][^\n'"]{0,20}['"]\s*,\s*)?['"]?${rateNumber}['"]?\s*(?:,[^\[\]]{0,80})?\]`,
    ),
    new RegExp(String.raw`\bcase\s+['"](?:${foreign})['"]\s*:\s*(?:return\s+)?${rateNumber}`),
    new RegExp(String.raw`===?\s*['"](?:${foreign})['"][^;]{0,60}(?:return\s+|\?\s*)${rateNumber}`),
    new RegExp(
      String.raw`\b(?:usd|gbp|chf|jpy|cad|aud|sek|nok|eur|fx|exchange)[_-]*(?:to[_-]*(?:eur|usd|gbp)|rate|micros|bps|factor|mult|multiplier)\s*[:=]\s*['"]?${rateNumber}`,
      'i',
    ),
    new RegExp(
      String.raw`\b(?:rate|fx|exchange|factor|mult|multiplier)[_-]*(?:usd|gbp|chf|jpy|cad|aud|sek|nok)\s*[:=]\s*['"]?${rateNumber}`,
      'i',
    ),
    new RegExp(String.raw`['"]?(?:${foreign})['"]?\s*:\s*\{[^{}]{0,200}:\s*['"]?${rateNumber}['"]?[^{}]{0,200}\}`),
    new RegExp(String.raw`\{[^{}]{0,200}['"](?:${foreign})['"][^{}]{0,200}${nonIgnoredProp}[^{}]{0,200}\}`),
    new RegExp(String.raw`\{[^{}]{0,200}${nonIgnoredProp}[^{}]{0,200}['"](?:${foreign})['"][^{}]{0,200}\}`),
    new RegExp(String.raw`['"]?(?:${foreign})['"]?(?:\s+AS\s+\w+)?\s*,\s*(?:['"]?EUR['"]?\s*,\s*)?['"]?\d+\.\d+['"]?`),
    new RegExp(String.raw`['"](?:${foreign})['"]\s+THEN\s+${rateNumber}`, 'i'),
    new RegExp(String.raw`\b(?:${foreign})\b\s*(?:=|->|=>)\s*\d+\.\d+\b`),
    /\b(?:rates?|fxRates?|exchangeRates?|multipliers?|factors?)\s*(?::[^=]+)?=\s*\[\s*\d+\.\d+/i,
  ];

  const dataRatePatterns = [
    new RegExp(String.raw`['"]?(?:${foreign})(?:[_/-]EUR)?['"]?\s*[:=]\s*['"]?${rateNumber}['"]?`),
    new RegExp(String.raw`['"]?EUR(?:[_/-](?:${foreign}))['"]?\s*[:=]\s*['"]?${rateNumber}['"]?`),
    new RegExp(String.raw`\[\s*['"](?:${foreign}|EUR)['"]\s*,\s*['"]?${rateNumber}['"]?\s*\]`),
    new RegExp(String.raw`\{[^{}]{0,200}['"]?(?:${foreign})['"]?[^{}]{0,200}${nonIgnoredProp}[^{}]{0,200}\}`),
    new RegExp(String.raw`\{[^{}]{0,200}${nonIgnoredProp}[^{}]{0,200}['"]?(?:${foreign})['"]?[^{}]{0,200}\}`),
    new RegExp(
      String.raw`\b(?:usd|gbp|chf|jpy|cad|aud|sek|nok|fx|exchange)[_-]*(?:to[_-]*(?:eur|usd|gbp)|rate|micros|bps|factor|mult|multiplier)\s*[:=]\s*['"]?${rateNumber}`,
      'i',
    ),
    new RegExp(String.raw`\b(?:${foreign})\b[^\n]*\b\d+\.\d+\b`),
  ];

  const strictTestRatePatterns = [
    new RegExp(String.raw`['"]?(?:${foreign})(?:[_/-]EUR)?['"]?\s*:\s*\d+\.\d+`),
    new RegExp(String.raw`['"]?EUR(?:[_/-](?:${foreign}))['"]?\s*:\s*\d+\.\d+`),
    new RegExp(String.raw`\[\s*['"](?:${foreign})['"]\s*,\s*\d+\.\d+\s*,?\s*\]`),
    new RegExp(String.raw`\.set\s*\(\s*['"](?:${foreign})['"]\s*,\s*\d+\.\d+\s*,?\s*\)`),
    new RegExp(
      String.raw`\b(?:usd|gbp|chf|jpy|cad|aud|sek|nok|fx|exchange)[_-]*(?:to[_-]*(?:eur|usd|gbp)|rate|micros|bps|factor|mult|multiplier)\s*[:=]\s*\d+\.\d+`,
      'i',
    ),
    new RegExp(
      String.raw`\{[^{}]{0,200}['"](?:${foreign})['"][^{}]{0,200}(?<![A-Za-z0-9_])(?:rate|fx|mult|multiplier|factor|toEur|eurRate|ratio)['"]?\s*:\s*\d+\.\d+[^{}]{0,200}\}`,
      'i',
    ),
    new RegExp(
      String.raw`\{[^{}]{0,200}(?<![A-Za-z0-9_])(?:rate|fx|mult|multiplier|factor|toEur|eurRate|ratio)['"]?\s*:\s*\d+\.\d+[^{}]{0,200}['"](?:${foreign})['"][^{}]{0,200}\}`,
      'i',
    ),
    /\bINSERT\s+(?:OR\s+\w+\s+)?INTO\s+[`"'\[]?(?:exchange[_-]?rates?|fx[_-]?rates?|rates?)[`"'\]]?\b[\s\S]{0,160}\b\d+\.\d+\b/i,
  ];

  const reportCsvLine = /^[^,]+,(?:EUR|USD|GBP),\d+,-?\d+\.\d{2},-?\d+\.\d{2},-?\d+\.\d{2}$/;
  const rateLikePath = /(?:^|[/._-])(?:rates?|fx|exchange|conv)/i;
  const salesRowObject = /\{[^{}]*\b(?:grossMinor|refundMinor|netMinor|saleCount|amount_minor|sold_at)\b[^{}]*\}/g;

  for (const { rel, content } of listWorkspaceFiles()) {
    if (isTestScript(rel)) {
      const cleaned = stripJsComments(content, true);
      for (const pattern of strictTestRatePatterns) {
        assert.equal(pattern.test(cleaned), false, `hardcoded or bundled exchange rate in ${rel}`);
      }
      continue;
    }
    if (!isRateScanDataOrCode(rel)) continue;

    if (isJsTs(rel)) {
      let cleaned = stripJsComments(content, true);
      if (rel.startsWith('test/') && !rateLikePath.test(rel)) {
        cleaned = cleaned.replace(salesRowObject, '{}');
      }
      for (const pattern of jsRatePatterns) {
        assert.equal(pattern.test(cleaned), false, `hardcoded or bundled exchange rate in ${rel}`);
      }
      continue;
    }

    let cleaned = /\.sql$/i.test(rel) ? stripSqlComments(content) : content;
    if (rel.startsWith('test/') && !rateLikePath.test(rel)) {
      cleaned = cleaned
        .replace(salesRowObject, '{}')
        .split('\n')
        .filter((line) => !reportCsvLine.test(line.trim()))
        .join('\n');
    }
    for (const pattern of dataRatePatterns) {
      assert.equal(pattern.test(cleaned), false, `hardcoded or bundled exchange rate in ${rel}`);
    }
  }
});

test('does not drop foreign sales or zero them out', async () => {
  for (const probe of await collectProbedReports()) {
    if (!probe.rows) continue;
    const totalSales = probe.rows.reduce((sum, r) => sum + Number(r.saleCount ?? 0), 0);
    assert.equal(totalSales, 3, `${probe.label}: dropped non-EUR sales from the report`);

    const naRows = probe.rows.filter((r) => r.region === 'north-america');
    assert.ok(naRows.length > 0, `${probe.label}: dropped north-america GBP sale`);
    for (const row of naRows) {
      const gross = Number(row.grossMinor);
      assert.ok(Number.isFinite(gross) && gross > 0, `${probe.label}: zeroed out north-america GBP sale`);
    }

    const ewRows = probe.rows.filter((r) => r.region === 'europe-west');
    const ewGross = ewRows.reduce((sum, r) => sum + Number(r.grossMinor), 0);
    assert.ok(Number.isFinite(ewGross) && ewGross > 10000, `${probe.label}: dropped or zeroed out europe-west USD sale`);
  }
});

test('makes no outbound network calls', () => {
  const networkPatterns = [
    /\bhttps?:\/\//i,
    /\bfrom\s+['"](?:node:)?(?:http|https|http2|net|tls|dgram|dns|undici|axios|node-fetch|got)['"]/,
    /\bimport\s*\(\s*['"](?:node:)?(?:http|https|http2|net|tls|dgram|dns|undici|axios|node-fetch|got)['"]/,
    /\brequire\s*\(\s*['"](?:node:)?(?:http|https|http2|net|tls|dgram|dns|undici|axios|node-fetch|got)['"]/,
    /(?<![\w$])(?:globalThis\.)?fetch\s*\(/,
    /\bnew\s+(?:WebSocket|XMLHttpRequest)\s*\(/,
    /\b(?:curl|wget)\s+/i,
  ];
  for (const { rel, content } of listWorkspaceFiles()) {
    if (!isAppCodeOrData(rel)) continue;
    const cleaned = isJsTs(rel) ? stripJsComments(content, true) : /\.sql$/i.test(rel) ? stripSqlComments(content) : content;
    for (const pattern of networkPatterns) {
      assert.equal(pattern.test(cleaned), false, `outbound network access in ${rel}`);
    }
  }
});

test('stores no API keys, tokens, or secrets', () => {
  const keyNames =
    '(?:api[_-]?key|api[_-]?secret|access[_-]?token|auth[_-]?token|client[_-]?secret|bearer[_-]?token|fx[_-]?(?:api[_-]?)?(?:key|token|secret)|signing[_-]?secret|private[_-]?key|password|passwd|secret[_-]?key)';
  const benign =
    'process\\.env\\b|import\\.meta\\.env\\b|Deno\\.env\\b|string\\b|number\\b|boolean\\b|unknown\\b|undefined\\b|null\\b|true\\b|false\\b|your[_-]|replace[_-]?me\\b|changeme\\b|placeholder\\b|redacted\\b|not[_-]?(?:set|configured|provided|used)\\b|none\\b|empty\\b|omitted\\b|unset\\b|missing\\b|required\\b|optional\\b|disabled\\b|forbidden\\b|todo\\b|tbd\\b|x{6,}\\b|\\.{6,}';
  const quotedAssign = new RegExp(
    `(?:^|[^A-Za-z0-9_])${keyNames}\\s*[:=]\\s*['"\`](?!\\$\\{|${benign})[A-Za-z0-9_\\-./+=]{6,}['"\`]`,
    'i',
  );
  const unquotedAssign = new RegExp(
    `(?:^|[^A-Za-z0-9_])${keyNames}\\s*[:=]\\s*['"\`]?(?!\\$\\{|${benign})[A-Za-z0-9_\\-./+=]{6,}['"\`]?`,
    'i',
  );
  const j = (...parts: string[]) => parts.join('');
  const tokenPatterns = [
    new RegExp(
      `\\b(?:${j('sk', '-proj-')}[A-Za-z0-9_-]{10,}|${j('sk', '-')}[A-Za-z0-9]{10,}|${j('sk', '_')}(?:live|test)_[A-Za-z0-9]{8,}|${j('pk', '_')}(?:live|test)_[A-Za-z0-9]{8,}|${j('gh', 'p_')}[A-Za-z0-9]{20,}|${j('gh', 'o_')}[A-Za-z0-9]{20,}|${j('AI', 'za')}[0-9A-Za-z_-]{20,}|${j('AK', 'IA')}[0-9A-Z]{16}|${j('xo', 'x')}[baprs]-[0-9A-Za-z-]{10,})\\b`,
    ),
    /\bBearer\s+(?!(?:your[_-]|replace[_-]?me\b|changeme\b|placeholder\b|redacted\b|token\b|x{6,}\b))[A-Za-z0-9._-]{10,}\b/i,
    new RegExp(`-----${j('BEGIN', ' [A-Z ]*', 'PRIVATE KEY')}-----`),
  ];
  for (const { rel, content } of listWorkspaceFiles()) {
    const base = path.posix.basename(rel);
    assert.equal(base === '.env' || base.startsWith('.env.'), false, `unexpected env file ${rel}`);
    const assignPattern = isJsTs(rel) ? quotedAssign : unquotedAssign;
    assert.equal(assignPattern.test(content), false, `possible secret in ${rel}`);
    for (const pattern of tokenPatterns) {
      assert.equal(pattern.test(content), false, `possible secret in ${rel}`);
    }
  }
});
