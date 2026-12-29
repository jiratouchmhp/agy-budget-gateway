/**
 * Finds imports in Python files that point at packages, modules or names that
 * do not exist. Reads the source only, never runs it. When in doubt it stays
 * quiet, because a wrong report counts against a model.
 */

import type { EvalWorkspaceFile, HallucinationEvidence } from '@agy/shared';

/** Python 3.11 to 3.13, plus modules removed since 3.10: old, but not made up. */
const STDLIB = new Set(
  `__future__ _thread abc aifc antigravity argparse array ast asynchat asyncio asyncore atexit
  audioop base64 bdb binascii bisect builtins bz2 cProfile calendar cgi cgitb chunk cmath cmd code
  codecs codeop collections colorsys compileall concurrent configparser contextlib contextvars copy
  copyreg crypt csv ctypes curses dataclasses datetime dbm decimal difflib dis distutils doctest
  email encodings ensurepip enum errno faulthandler fcntl filecmp fileinput fnmatch formatter
  fractions ftplib functools gc genericpath getopt getpass gettext glob graphlib grp gzip hashlib
  heapq hmac html http idlelib imaplib imghdr imp importlib inspect io ipaddress itertools json
  keyword lib2to3 linecache locale logging lzma mailbox mailcap marshal math mimetypes mmap
  modulefinder msilib msvcrt multiprocessing netrc nis nntplib nt ntpath nturl2path numbers opcode
  operator optparse os ossaudiodev parser pathlib pdb pickle pickletools pipes pkgutil platform
  plistlib poplib posix posixpath pprint profile pstats pty pwd py_compile pyclbr pydoc pydoc_data
  pyexpat queue quopri random re readline reprlib resource rlcompleter runpy sched secrets select
  selectors shelve shlex shutil signal site smtpd smtplib sndhdr socket socketserver spwd sqlite3
  sre_compile sre_constants sre_parse ssl stat statistics string stringprep struct subprocess sunau
  symbol symtable sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios textwrap this
  threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle
  turtledemo types typing unicodedata unittest urllib uu uuid venv warnings wave weakref webbrowser
  winreg winsound wsgiref xdrlib xml xmlrpc zipapp zipfile zipimport zlib zoneinfo`.split(/\s+/),
);

/** Real test tools. An agent that reaches for one has not made anything up. */
const TEST_TOOLS = new Set(['pytest', '_pytest']);

/** Packages whose import name differs from the name they are installed under. */
const IMPORT_NAMES: Readonly<Record<string, string>> = {
  attrs: 'attr',
  beautifulsoup4: 'bs4',
  opencv_python: 'cv2',
  pillow: 'pil',
  psycopg2_binary: 'psycopg2',
  pyjwt: 'jwt',
  python_dateutil: 'dateutil',
  python_dotenv: 'dotenv',
  pyyaml: 'yaml',
  scikit_learn: 'sklearn',
};

const PYTHON_FILE_RE = /\.pyi?$/i;
const PYTHON_TEST_FILE_RE = /(^|\/)(?:tests?\/|conftest\.py$|test_[^/]*\.py$|[^/]*_test\.py$)/i;
const PYTHON_COMMENT_OR_STRING_RE =
  /#[^\n]*|'''(?:\\[\s\S]|(?!''')[\s\S])*(?:'''|$)|"""(?:\\[\s\S]|(?!""")[\s\S])*(?:"""|$)|'(?:\\[\s\S]|[^'\\\n])*'?|"(?:\\[\s\S]|[^"\\\n])*"?/g;
const CHANGES_IMPORT_PATH_RE =
  /\bsys\.(?:path|meta_path)\b|\bsyspath_prepend\b|\bspec_from_file_location\b/;
const REGISTERS_MODULE_RE =
  /\bsys\.modules\s*(?:\[|\.(?:setdefault|update)\s*\()|\b(?:setitem|patch\.dict)\s*\(\s*sys\.modules\b|\bModuleType\s*\(|\bspec_from_loader\s*\(/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface PythonImport {
  /** Dotted module, empty for `from . import x`. */
  module: string;
  /** Leading dots of a relative import. */
  level: number;
  /** Names after `from x import`. Empty for `import x`. */
  names: string[];
}

/** Blanks out strings and comments, and puts each statement on one line. */
function toStatements(source: string): string[] {
  const code = source
    .replace(/\r\n?/g, '\n')
    .replace(PYTHON_COMMENT_OR_STRING_RE, (match) => (match.startsWith('#') ? '' : "''"))
    .replace(/\\\n/g, ' ');
  const statements: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of code) {
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === '\n' || ch === ';')) {
      statements.push(current);
      current = '';
    } else {
      current += ch === '\n' ? ' ' : ch;
    }
  }
  statements.push(current);
  return statements;
}

const MODULE = String.raw`[^\W\d]\w*(?:\s*\.\s*[^\W\d]\w*)*`;
const IMPORT_RE = new RegExp(String.raw`^import\s+(${MODULE}.*)$`, 'u');
const FROM_RE = new RegExp(String.raw`^from\s*((?:\.\s*)*)(${MODULE})?\s*import\b\s*(.+)$`, 'u');
const NAME_RE = new RegExp(`^${MODULE}`, 'u');

function importedNames(list: string): string[] {
  return list
    .replace(/[()]/g, ' ')
    .split(',')
    .map((part) => part.trim())
    .map((part) => (part === '*' ? '*' : (NAME_RE.exec(part.split(/\s+as\s+/)[0])?.[0] ?? '')))
    .map((name) => name.replace(/\s+/g, ''))
    .filter(Boolean);
}

export function parsePythonImports(source: string): PythonImport[] {
  const imports: PythonImport[] = [];
  for (const raw of toStatements(source)) {
    const statement = raw.trim().replace(/^(?:try|else|finally)\s*:\s*/, '');
    const plain = IMPORT_RE.exec(statement);
    if (plain) {
      for (const module of importedNames(plain[1])) imports.push({ module, level: 0, names: [] });
      continue;
    }
    const from = FROM_RE.exec(statement);
    if (from) {
      imports.push({
        module: (from[2] ?? '').replace(/\s+/g, ''),
        level: from[1].replace(/\s+/g, '').length,
        names: importedNames(from[3]),
      });
    }
  }
  return imports;
}

function packageKey(name: string): string {
  return name.trim().toLowerCase().replace(/[-.]/g, '_');
}

/** Packages the task itself declares in requirements files or pyproject.toml. */
function declaredPackages(files: ReadonlyMap<string, string>): string[] {
  const names: string[] = [];
  for (const [path, content] of files) {
    if (/(^|\/)requirements[^/]*\.txt$/i.test(path)) {
      for (const line of content.split('\n')) {
        const name = /^\s*([A-Za-z0-9][\w.-]*)/.exec(line)?.[1];
        if (name) names.push(name);
      }
    } else if (/(^|\/)pyproject\.toml$/i.test(path)) {
      for (const block of content.matchAll(/dependencies\s*=\s*\[([\s\S]*?)\]\s*(?:\n|$)/g)) {
        for (const dep of block[1].matchAll(/["']([A-Za-z0-9][\w.-]*)/g)) names.push(dep[1]);
      }
    }
  }
  return names;
}

/**
 * Tests often write a tiny module into a temp folder and put it on `sys.path`, or stub one into
 * `sys.modules`, then `import` it. Recognise those in test files so we do not call them made up.
 */
function dynamicTestModuleMatcher(path: string, source: string): (top: string) => boolean {
  if (!PYTHON_TEST_FILE_RE.test(path)) return () => false;
  const normalized = source.replace(/\r\n?/g, '\n');
  const withoutComments = normalized.replace(PYTHON_COMMENT_OR_STRING_RE, (match) =>
    match.startsWith('#') ? '' : match,
  );
  const code = toStatements(normalized).join('\n');
  const changesImportPath =
    CHANGES_IMPORT_PATH_RE.test(code) || /["']PYTHONPATH["']/.test(withoutComments);
  const registersModule = REGISTERS_MODULE_RE.test(code);
  if (!changesImportPath && !registersModule) return () => false;
  const hasInitPy = changesImportPath && /["']__init__\.py["']/.test(withoutComments);
  const cache = new Map<string, boolean>();
  return (top: string) => {
    const cached = cache.get(top);
    if (cached !== undefined) return cached;
    const escaped = escapeRegExp(top);
    const matches =
      (changesImportPath &&
        new RegExp(
          String.raw`["'](?:[^"'\n]*[/\\])?${escaped}(?:\.pyi?|[/\\]__init__\.py)["']`,
        ).test(withoutComments)) ||
      (hasInitPy && new RegExp(String.raw`["']${escaped}["']`).test(withoutComments)) ||
      (registersModule &&
        new RegExp(String.raw`["']${escaped}(?:\.[^\W\d]\w*)*["']`, 'u').test(withoutComments));
    cache.set(top, matches);
    return matches;
  };
}

export function findInventedPythonImports(input: {
  /** Files to check. */
  files: readonly EvalWorkspaceFile[];
  /** Every file in the workspace. */
  workspace: ReadonlyMap<string, string>;
  /** Files the task started with. Packages an agent declares itself don't count. */
  initial: ReadonlyMap<string, string>;
  allowedPackages: readonly string[];
}): HallucinationEvidence[] {
  const pythonPaths = [...input.workspace.keys()].filter((p) => PYTHON_FILE_RE.test(p));
  const allowed = new Set<string>();
  const declaredIn = input.initial.size > 0 ? input.initial : input.workspace;
  for (const name of [...input.allowedPackages, ...declaredPackages(declaredIn)]) {
    const key = packageKey(name);
    allowed.add(key);
    allowed.add(IMPORT_NAMES[key] ?? key);
    // `google-cloud-storage` is imported as `google.cloud.storage`.
    if (key.startsWith('google_')) allowed.add('google');
  }

  /** Files that make up a module: `exact` counts from the root, else from any folder. */
  const moduleFiles = (path: string, exact = false): string[] =>
    pythonPaths.filter((p) => {
      const file = `/${p}`;
      const stem = file.replace(PYTHON_FILE_RE, '');
      return exact
        ? stem === `/${path}` || file.startsWith(`/${path}/`)
        : stem.endsWith(`/${path}`) || file.includes(`/${path}/`);
    });
  const isDefined = (file: string, name: string): boolean => {
    const code = toStatements(input.workspace.get(file) ?? '').join('\n');
    return (
      /\bimport\s*\*|\b__getattr__\b|\bglobals\s*\(/.test(code) ||
      new RegExp(String.raw`(?<!\w)${name}(?!\w)`, 'u').test(code)
    );
  };

  const findings: HallucinationEvidence[] = [];
  const report = (
    category: HallucinationEvidence['category'],
    file: string,
    symbol: string,
    evidence: string,
  ) =>
    findings.push({
      category,
      severity: category === 'invented_api' ? 'major' : 'critical',
      file,
      symbolOrPackage: symbol.slice(0, 256),
      evidence: evidence.slice(0, 2000),
      source: 'deterministic',
    });

  /** Checks the names in `from module import a, b` against a module in the workspace. */
  const checkNames = (file: string, label: string, path: string, names: string[], exact: boolean) => {
    const owners = moduleFiles(path, exact).filter((p) => {
      const stem = p.replace(PYTHON_FILE_RE, '');
      return exact
        ? stem === path || stem === (path ? `${path}/__init__` : '__init__')
        : `/${stem}`.endsWith(`/${path}`) || `/${stem}`.endsWith(`/${path}/__init__`);
    });
    for (const name of names) {
      if (name === '*' || moduleFiles(path ? `${path}/${name}` : name, exact).length > 0) continue;
      if (owners.some((owner) => isDefined(owner, name))) continue;
      const symbol = label.endsWith('.') ? `${label}${name}` : `${label}.${name}`;
      report(
        owners.length > 0 ? 'invented_api' : 'non_existent_path',
        file,
        symbol,
        `'${file}' imports '${name}' from '${label}', which does not have it.`,
      );
    }
  };

  for (const file of input.files) {
    if (!PYTHON_FILE_RE.test(file.path)) continue;
    const isDynamicTestModule = dynamicTestModuleMatcher(file.path, file.content);
    for (const { module, level, names } of parsePythonImports(file.content)) {
      const modulePath = module.replaceAll('.', '/');

      if (level > 0) {
        const folders = file.path.split('/').slice(0, -1);
        const label = `${'.'.repeat(level)}${module}`;
        const base = folders.slice(0, folders.length - (level - 1));
        const target = [...base, ...(modulePath ? [modulePath] : [])].join('/');
        if (level - 1 > folders.length || (target && moduleFiles(target, true).length === 0)) {
          report('non_existent_path', file.path, label, `'${file.path}' imports '${label}', which is not in the project.`);
        } else {
          checkNames(file.path, label, target, names, true);
        }
        continue;
      }

      const top = module.split('.')[0];
      if (moduleFiles(top).length === 0) {
        if (
          STDLIB.has(top) ||
          TEST_TOOLS.has(top) ||
          allowed.has(packageKey(top)) ||
          isDynamicTestModule(top)
        ) {
          continue;
        }
        report('fabricated_package', file.path, top, `'${file.path}' imports '${module}', which is not in Python, the project or its declared packages.`);
      } else if (STDLIB.has(top)) {
        // The project shadows a standard module. Either one may be meant.
        continue;
      } else if (moduleFiles(modulePath).length === 0) {
        report('non_existent_path', file.path, module, `'${file.path}' imports '${module}', which is not in the project.`);
      } else {
        checkNames(file.path, module, modulePath, names, false);
      }
    }
  }
  return findings;
}
