import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import ts from 'typescript';

const SHARED_ZOD_FILE_RE = /\/packages\/shared\/dist\/(schemas|evals|budgetLimits|index)\.js$/;
const SHARED_INTERNAL_SCHEMA_MODULE_RE = /^\.\/(schemas|evals|budgetLimits)\.js$/;
const ALLOWED_ENUM_SHIM_PROPS = new Set(['safeParse', 'parse', 'options']);
const ENUM_SHIM_HELPER = `const __agyEnumSchema = (values) => {
  const allowed = new Set(values);
  return {
    options: values,
    safeParse: (value) => (allowed.has(value) ? { success: true, data: value } : { success: false }),
    parse: (value) => {
      if (allowed.has(value)) return value;
      throw new Error('Invalid enum value');
    },
  };
};
`;

function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
  }
}

function collectBlockDeclaredNames(statements: ts.NodeArray<ts.Statement>, out: Set<string>): void {
  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) collectBindingNames(decl.name, out);
    } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
      out.add(stmt.name.text);
    }
  }
}

function collectFreeIdentifierNodes(node: ts.Node, initialShadowed: ReadonlySet<string>): ts.Identifier[] {
  const refs: ts.Identifier[] = [];

  function isSkippedIdentifier(id: ts.Identifier): boolean {
    const parent = id.parent;
    if (!parent) return false;
    if (ts.isPropertyAccessExpression(parent) && parent.name === id) return true;
    if (ts.isPropertyAssignment(parent) && parent.name === id) return true;
    if (ts.isMethodDeclaration(parent) && parent.name === id) return true;
    if ((ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent)) && parent.name === id) {
      return true;
    }
    if ((ts.isLabeledStatement(parent) || ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) && parent.label === id) {
      return true;
    }
    if (ts.isVariableDeclaration(parent) && parent.name === id) return true;
    if ((ts.isFunctionLike(parent) || ts.isClassLike(parent)) && parent.name === id) return true;
    if (ts.isParameter(parent) && parent.name === id) return true;
    if (ts.isBindingElement(parent) && parent.name === id) return true;
    return false;
  }

  function visit(current: ts.Node, shadowed: ReadonlySet<string>): void {
    if (ts.isIdentifier(current)) {
      if (!isSkippedIdentifier(current) && !shadowed.has(current.text)) {
        refs.push(current);
      }
      return;
    }

    if (
      ts.isFunctionDeclaration(current) ||
      ts.isFunctionExpression(current) ||
      ts.isArrowFunction(current) ||
      ts.isMethodDeclaration(current) ||
      ts.isGetAccessorDeclaration(current) ||
      ts.isSetAccessorDeclaration(current) ||
      ts.isConstructorDeclaration(current)
    ) {
      const next = new Set(shadowed);
      if ('name' in current && current.name && ts.isIdentifier(current.name)) {
        next.add(current.name.text);
      }
      for (const param of current.parameters) {
        if (param.initializer) visit(param.initializer, next);
        collectBindingNames(param.name, next);
      }
      if (current.body) {
        if (ts.isBlock(current.body)) collectBlockDeclaredNames(current.body.statements, next);
        visit(current.body, next);
      }
      return;
    }

    if (ts.isBlock(current)) {
      const next = new Set(shadowed);
      collectBlockDeclaredNames(current.statements, next);
      ts.forEachChild(current, (child) => visit(child, next));
      return;
    }

    if (ts.isCatchClause(current)) {
      const next = new Set(shadowed);
      if (current.variableDeclaration) collectBindingNames(current.variableDeclaration.name, next);
      visit(current.block, next);
      return;
    }

    if (ts.isForStatement(current) || ts.isForInStatement(current) || ts.isForOfStatement(current)) {
      const next = new Set(shadowed);
      if (current.initializer && ts.isVariableDeclarationList(current.initializer)) {
        for (const decl of current.initializer.declarations) collectBindingNames(decl.name, next);
      }
      ts.forEachChild(current, (child) => visit(child, next));
      return;
    }

    if (ts.isBindingElement(current)) {
      if (current.initializer) visit(current.initializer, shadowed);
      if (current.propertyName && ts.isComputedPropertyName(current.propertyName)) {
        visit(current.propertyName.expression, shadowed);
      }
      return;
    }

    ts.forEachChild(current, (child) => visit(child, shadowed));
  }

  visit(node, initialShadowed);
  return refs;
}

function isPureEnumArg(expr: ts.Expression, zodBindings: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(expr)) return !zodBindings.has(expr.text) && !expr.text.endsWith('Schema');
  if (ts.isArrayLiteralExpression(expr)) {
    return expr.elements.every((el) => ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el));
  }
  return false;
}

/**
 * Removes unused server-only Zod schemas from compiled `@agy/shared` modules during production web
 * builds while preserving every plain constant, regex, and runtime helper (and keeping lightweight
 * pure `safeParse` shims for `z.enum(...)` schemas invoked by kept helpers such as
 * `jobTypeFromCategory`). Throws if any kept runtime function or non-schema export still depends
 * on Zod so broken builds fail loudly.
 */
export function transformSharedZodModule(code: string, id: string): string | null {
  const cleanId = id.replace(/\\/g, '/').split('?')[0];
  if (!SHARED_ZOD_FILE_RE.test(cleanId)) return null;

  const sf = ts.createSourceFile(cleanId, code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  const zodBindings = new Set<string>();
  const tainted = new Set<string>();
  const replacements = new Map<ts.Statement, string>();

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause) continue;

    if (spec === 'zod') {
      if (clause.name) {
        zodBindings.add(clause.name.text);
        tainted.add(clause.name.text);
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          zodBindings.add(clause.namedBindings.name.text);
          tainted.add(clause.namedBindings.name.text);
        } else {
          for (const el of clause.namedBindings.elements) {
            zodBindings.add(el.name.text);
            tainted.add(el.name.text);
          }
        }
      }
      replacements.set(stmt, '');
      continue;
    }

    if (SHARED_INTERNAL_SCHEMA_MODULE_RE.test(spec) && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      const kept: string[] = [];
      let droppedAny = false;
      for (const el of clause.namedBindings.elements) {
        const importedName = el.propertyName?.text ?? el.name.text;
        if (importedName.endsWith('Schema') || el.name.text.endsWith('Schema')) {
          tainted.add(el.name.text);
          droppedAny = true;
        } else {
          kept.push(el.getText(sf));
        }
      }
      if (droppedAny) {
        if (kept.length === 0 && !clause.name) {
          replacements.set(stmt, '');
        } else {
          const defaultPart = clause.name ? `${clause.name.text}${kept.length > 0 ? ', ' : ''}` : '';
          const namedPart = kept.length > 0 ? `{ ${kept.join(', ')} }` : '';
          replacements.set(stmt, `import ${defaultPart}${namedPart} from ${stmt.moduleSpecifier.getText(sf)};`);
        }
      }
    }
  }

  if (tainted.size === 0) return null;

  interface StmtInfo {
    stmt: ts.Statement;
    names: string[];
    isExport: boolean;
    refs: ts.Identifier[];
    refNames: Set<string>;
  }

  const enumShims = new Map<string, { stmt: ts.Statement; argText: string }>();
  const infos: StmtInfo[] = [];

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) continue;
    const isExport = Boolean(
      ts.canHaveModifiers(stmt) && ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
    );
    const names: string[] = [];
    if (ts.isVariableStatement(stmt)) {
      const set = new Set<string>();
      for (const decl of stmt.declarationList.declarations) collectBindingNames(decl.name, set);
      names.push(...set);
    } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
      names.push(stmt.name.text);
    }

    if (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.length === 1) {
      const decl = stmt.declarationList.declarations[0];
      if (
        ts.isIdentifier(decl.name) &&
        decl.name.text.endsWith('Schema') &&
        decl.initializer &&
        ts.isCallExpression(decl.initializer) &&
        ts.isPropertyAccessExpression(decl.initializer.expression) &&
        ts.isIdentifier(decl.initializer.expression.expression) &&
        zodBindings.has(decl.initializer.expression.expression.text) &&
        decl.initializer.expression.name.text === 'enum' &&
        decl.initializer.arguments.length === 1 &&
        isPureEnumArg(decl.initializer.arguments[0], zodBindings)
      ) {
        enumShims.set(decl.name.text, {
          stmt,
          argText: decl.initializer.arguments[0].getText(sf),
        });
        continue;
      }
    }

    const refs = collectFreeIdentifierNodes(stmt, new Set(names));
    infos.push({ stmt, names, isExport, refs, refNames: new Set(refs.map((r) => r.text)) });
  }

  const droppedVarStmts = new Set<ts.Statement>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const info of infos) {
      if (droppedVarStmts.has(info.stmt) || !ts.isVariableStatement(info.stmt)) continue;
      const hitsZod = [...info.refNames].some((r) => tainted.has(r) || enumShims.has(r));
      if (!hitsZod) continue;
      const nonSchemaExport = info.isExport ? info.names.find((n) => !n.endsWith('Schema')) : undefined;
      if (nonSchemaExport) {
        throw new Error(
          `[agy-strip-shared-zod-schemas] Exported non-schema value "${nonSchemaExport}" in ${cleanId} depends on Zod.`,
        );
      }
      droppedVarStmts.add(info.stmt);
      for (const name of info.names) {
        if (!tainted.has(name)) {
          tainted.add(name);
          changed = true;
        }
      }
    }
  }

  const usedEnumShims = new Set<string>();
  for (const info of infos) {
    if (droppedVarStmts.has(info.stmt)) continue;
    for (const ref of info.refs) {
      if (tainted.has(ref.text)) {
        const label = info.names.join(', ') || 'statement';
        throw new Error(
          `[agy-strip-shared-zod-schemas] Kept ${label} in ${cleanId} references stripped Zod symbol "${ref.text}".`,
        );
      }
      if (enumShims.has(ref.text)) {
        const parent = ref.parent;
        const prop =
          parent && ts.isPropertyAccessExpression(parent) && parent.expression === ref
            ? parent.name.text
            : null;
        if (!prop || !ALLOWED_ENUM_SHIM_PROPS.has(prop)) {
          const label = info.names.join(', ') || 'statement';
          throw new Error(
            `[agy-strip-shared-zod-schemas] Kept ${label} in ${cleanId} uses unsupported operation on enum schema "${ref.text}".`,
          );
        }
        usedEnumShims.add(ref.text);
      }
    }
  }

  for (const stmt of droppedVarStmts) replacements.set(stmt, '');
  for (const [name, shim] of enumShims) {
    replacements.set(
      shim.stmt,
      usedEnumShims.has(name) ? `const ${name} = /*#__PURE__*/ __agyEnumSchema(${shim.argText});` : '',
    );
  }

  const edits = [...replacements.entries()]
    .map(([stmt, replacement]) => ({ start: stmt.getFullStart(), end: stmt.getEnd(), replacement }))
    .sort((a, b) => b.start - a.start);

  let output = code;
  for (const edit of edits) {
    output = `${output.slice(0, edit.start)}${edit.replacement ? `\n${edit.replacement}` : ''}${output.slice(edit.end)}`;
  }

  return usedEnumShims.size > 0 ? `${ENUM_SHIM_HELPER}${output}` : output;
}

function stripSharedZodSchemasPlugin(): Plugin {
  return {
    name: 'agy-strip-shared-zod-schemas',
    apply: 'build',
    transform(code, id) {
      const next = transformSharedZodModule(code, id);
      return next === null ? null : { code: next, map: null };
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), stripSharedZodSchemasPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
      '/gateway': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
      '/healthz': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    // Keep all @fontsource webfont subsets as external self-hosted files so strict `font-src 'self'` CSP never blocks inlined data: URIs.
    assetsInlineLimit: (filePath) => (/\.(woff2?|ttf|otf|eot)(\?.*)?$/i.test(filePath) ? false : undefined),
    rollupOptions: {
      output: {
        manualChunks: {
          vendor: ['react', 'react-dom', 'framer-motion'],
          icons: ['lucide-react'],
          shared: ['@agy/shared'],
        },
      },
    },
  },
});
