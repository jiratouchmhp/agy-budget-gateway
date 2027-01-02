import crypto from 'node:crypto';
import fs from 'node:fs';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  PG_SCHEMA_META_TABLE,
  PgControlPlaneRepository,
} from '../db/pgRepository.js';

const postgresUrl = process.env.TEST_POSTGRES_URL?.trim() ?? '';
const schemaSqlPath = new URL('../../../../db/schema.sql', import.meta.url);

const TABLE_CONSTRAINT_KEYWORDS = new Set([
  'PRIMARY',
  'UNIQUE',
  'CHECK',
  'FOREIGN',
  'CONSTRAINT',
  'EXCLUDE',
  'LIKE',
]);

const DROPPED_DUPLICATE_INDEXES = [
  'idx_pg_broker_enrollments_user_code',
  'idx_pg_broker_enrollments_bootstrap',
  'idx_pg_admin_api_tokens_hash',
  'idx_pg_users_idp_provider_subject',
] as const;

function stripSqlComments(sql: string): string {
  let out = '';
  let i = 0;
  let inSingleQuote = false;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (inSingleQuote) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingleQuote = false;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let inSingleQuote = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (inSingleQuote) {
      if (ch === "'" && body[i + 1] === "'") {
        i += 1;
      } else if (ch === "'") {
        inSingleQuote = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ',' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

function extractStaticSchema(rawSql: string): {
  tables: Map<string, Set<string>>;
  indexes: Set<string>;
} {
  const sql = stripSqlComments(rawSql);
  const tables = new Map<string, Set<string>>();

  const createTableRe =
    /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?([a-zA-Z_][a-zA-Z0-9_]*)"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = createTableRe.exec(sql)) !== null) {
    const tableName = match[2]!.toLowerCase();
    const openParenIdx = createTableRe.lastIndex - 1;
    let depth = 0;
    let inSingleQuote = false;
    let closeParenIdx = -1;
    for (let i = openParenIdx; i < sql.length; i += 1) {
      const ch = sql[i]!;
      if (inSingleQuote) {
        if (ch === "'" && sql[i + 1] === "'") {
          i += 1;
        } else if (ch === "'") {
          inSingleQuote = false;
        }
        continue;
      }
      if (ch === "'") {
        inSingleQuote = true;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          closeParenIdx = i;
          break;
        }
      }
    }
    if (closeParenIdx === -1) {
      throw new Error(`Unclosed CREATE TABLE for ${tableName}`);
    }
    if (tableName === PG_SCHEMA_META_TABLE) continue;
    const cols = tables.get(tableName) ?? new Set<string>();
    const body = sql.slice(openParenIdx + 1, closeParenIdx);
    for (const rawItem of splitTopLevelCommas(body)) {
      const item = rawItem.trim();
      if (!item) continue;
      const firstToken = /^"?([a-zA-Z_][a-zA-Z0-9_]*)"?/.exec(item)?.[1];
      if (!firstToken || TABLE_CONSTRAINT_KEYWORDS.has(firstToken.toUpperCase())) continue;
      cols.add(firstToken.toLowerCase());
    }
    tables.set(tableName, cols);
  }

  const alterAddColRe =
    /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"?[a-zA-Z_][a-zA-Z0-9_]*"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s+ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/gi;
  while ((match = alterAddColRe.exec(sql)) !== null) {
    const tableName = match[1]!.toLowerCase();
    const colName = match[2]!.toLowerCase();
    if (tableName === PG_SCHEMA_META_TABLE) continue;
    const cols = tables.get(tableName) ?? new Set<string>();
    cols.add(colName);
    tables.set(tableName, cols);
  }

  const indexes = new Set<string>();
  const indexEventRe =
    /\b(CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX)\s+(?:CONCURRENTLY\s+)?(?:IF\s+(?:NOT\s+)?EXISTS\s+)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/gi;
  while ((match = indexEventRe.exec(sql)) !== null) {
    const kind = match[1]!.toUpperCase();
    const indexName = match[2]!.toLowerCase();
    if (kind.startsWith('CREATE')) {
      indexes.add(indexName);
    } else {
      indexes.delete(indexName);
    }
  }

  return { tables, indexes };
}

describe('PostgreSQL schema parity (pgRepository.ts vs db/schema.sql)', () => {
  it('declares identical tables, columns, and active indexes in both directions (static DDL)', () => {
    const repoDdl = PgControlPlaneRepository.buildSchemaDdl();
    const schemaSql = fs.readFileSync(schemaSqlPath, 'utf8');

    const repoSchema = extractStaticSchema(repoDdl);
    const fileSchema = extractStaticSchema(schemaSql);

    const repoTables = Array.from(repoSchema.tables.keys()).sort();
    const fileTables = Array.from(fileSchema.tables.keys()).sort();
    expect(repoTables.length).toBeGreaterThan(20);
    expect(
      repoTables.filter((t) => !fileSchema.tables.has(t)),
      'Tables present in pgRepository.ts but missing from db/schema.sql',
    ).toEqual([]);
    expect(
      fileTables.filter((t) => !repoSchema.tables.has(t)),
      'Tables present in db/schema.sql but missing from pgRepository.ts',
    ).toEqual([]);

    for (const table of repoTables) {
      const repoCols = Array.from(repoSchema.tables.get(table)!).sort();
      const fileCols = Array.from(fileSchema.tables.get(table)!).sort();
      expect(
        repoCols.filter((c) => !fileSchema.tables.get(table)!.has(c)),
        `Columns in pgRepository.ts ${table} missing from db/schema.sql`,
      ).toEqual([]);
      expect(
        fileCols.filter((c) => !repoSchema.tables.get(table)!.has(c)),
        `Columns in db/schema.sql ${table} missing from pgRepository.ts`,
      ).toEqual([]);
    }

    const repoIndexes = Array.from(repoSchema.indexes).sort();
    const fileIndexes = Array.from(fileSchema.indexes).sort();
    expect(
      repoIndexes.filter((idx) => !fileSchema.indexes.has(idx)),
      'Indexes present in pgRepository.ts but missing from db/schema.sql',
    ).toEqual([]);
    expect(
      fileIndexes.filter((idx) => !repoSchema.indexes.has(idx)),
      'Indexes present in db/schema.sql but missing from pgRepository.ts',
    ).toEqual([]);

    for (const dup of DROPPED_DUPLICATE_INDEXES) {
      expect(repoSchema.indexes.has(dup), `duplicate index ${dup} still created in pgRepository.ts`).toBe(false);
      expect(fileSchema.indexes.has(dup), `duplicate index ${dup} still created in db/schema.sql`).toBe(false);
    }
  });

  describe.skipIf(!postgresUrl)('live PostgreSQL 16 introspection parity', () => {
    it('produces identical tables, columns, defaults, indexes, constraints, and triggers', async () => {
      const suffix = crypto.randomBytes(4).toString('hex');
      const repoSchemaName = `sp_repo_${suffix}`;
      const fileSchemaName = `sp_file_${suffix}`;
      const schemaSql = fs.readFileSync(schemaSqlPath, 'utf8');
      const repoDdl = PgControlPlaneRepository.buildSchemaDdl();

      const client = new pg.Client({ connectionString: postgresUrl });
      await client.connect();
      try {
        await client.query('CREATE EXTENSION IF NOT EXISTS "pgcrypto" SCHEMA public');
        await client.query(`CREATE SCHEMA ${repoSchemaName}`);
        await client.query(`CREATE SCHEMA ${fileSchemaName}`);

        await client.query(`SET search_path TO ${repoSchemaName}, public`);
        await client.query(repoDdl);

        await client.query(`SET search_path TO ${fileSchemaName}, public`);
        await client.query(schemaSql);
        // Verify db/schema.sql is strictly idempotent on repeated execution.
        await client.query(schemaSql);

        const stripSchema = (v: string | null | undefined): string =>
          (v ?? '')
            .replace(new RegExp(`\\b(?:${repoSchemaName}|${fileSchemaName})\\.`, 'g'), '')
            .replace(/ NOT VALID$/, '')
            .replace(/\s+/g, ' ')
            .trim();

        const introspect = async (schema: string) => {
          const tables = (
            await client.query<{ table_name: string }>(
              `SELECT table_name FROM information_schema.tables
               WHERE table_schema = $1 AND table_type = 'BASE TABLE' AND table_name <> $2
               ORDER BY 1`,
              [schema, PG_SCHEMA_META_TABLE],
            )
          ).rows.map((r) => r.table_name);

          const columns = Object.fromEntries(
            (
              await client.query<{
                table_name: string;
                column_name: string;
                udt_name: string;
                is_nullable: string;
                column_default: string | null;
              }>(
                `SELECT table_name, column_name, udt_name, is_nullable, column_default
                 FROM information_schema.columns
                 WHERE table_schema = $1 AND table_name <> $2
                 ORDER BY 1, 2`,
                [schema, PG_SCHEMA_META_TABLE],
              )
            ).rows.map((c) => [
              `${c.table_name}.${c.column_name}`,
              {
                udt: c.udt_name,
                nullable: c.is_nullable,
                default: stripSchema(c.column_default),
              },
            ]),
          );

          const indexes = Object.fromEntries(
            (
              await client.query<{ indexname: string; indexdef: string }>(
                `SELECT indexname, indexdef FROM pg_indexes
                 WHERE schemaname = $1 AND tablename <> $2
                 ORDER BY 1`,
                [schema, PG_SCHEMA_META_TABLE],
              )
            ).rows.map((i) => [i.indexname, stripSchema(i.indexdef)]),
          );

          const constraints = Object.fromEntries(
            (
              await client.query<{ table_name: string; conname: string; def: string }>(
                `SELECT cls.relname AS table_name, con.conname, pg_get_constraintdef(con.oid) AS def
                 FROM pg_constraint con
                 JOIN pg_class cls ON cls.oid = con.conrelid
                 JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
                 WHERE nsp.nspname = $1 AND cls.relname <> $2
                 ORDER BY 1, 2`,
                [schema, PG_SCHEMA_META_TABLE],
              )
            ).rows.map((c) => [`${c.table_name}.${c.conname}`, stripSchema(c.def)]),
          );

          const triggers = (
            await client.query<{
              event_object_table: string;
              trigger_name: string;
              action_timing: string;
              events: string;
            }>(
              `SELECT event_object_table, trigger_name, action_timing,
                      string_agg(event_manipulation, ',' ORDER BY event_manipulation) AS events
               FROM information_schema.triggers
               WHERE trigger_schema = $1
               GROUP BY 1, 2, 3
               ORDER BY 1, 2`,
              [schema],
            )
          ).rows;

          return { tables, columns, indexes, constraints, triggers };
        };

        const repoInfo = await introspect(repoSchemaName);
        const fileInfo = await introspect(fileSchemaName);

        expect(fileInfo.tables).toEqual(repoInfo.tables);
        expect(fileInfo.columns).toEqual(repoInfo.columns);
        expect(fileInfo.indexes).toEqual(repoInfo.indexes);
        expect(fileInfo.constraints).toEqual(repoInfo.constraints);
        expect(fileInfo.triggers).toEqual(repoInfo.triggers);
      } finally {
        await client.query(`DROP SCHEMA IF EXISTS ${repoSchemaName} CASCADE`).catch(() => {});
        await client.query(`DROP SCHEMA IF EXISTS ${fileSchemaName} CASCADE`).catch(() => {});
        await client.end().catch(() => {});
      }
    });
  });
});
