import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CreateModelCatalogInput } from '@agy/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PG_SCHEMA_META_TABLE, PgControlPlaneRepository } from '../db/pgRepository.js';
import { SqliteControlPlaneRepository, type ControlPlaneRepository } from '../db/repository.js';

const postgresUrl = process.env.TEST_POSTGRES_URL?.trim() ?? '';
const schemaSql = fs.readFileSync(new URL('../../../../db/schema.sql', import.meta.url), 'utf8');

const NEW_COLUMNS = [
  { table: 'ops_settings', column: 'copilot_enabled', type: 'BOOLEAN NOT NULL DEFAULT TRUE' },
  { table: 'model_catalog', column: 'context_window_tokens', type: 'INTEGER' },
  { table: 'model_catalog', column: 'max_output_tokens', type: 'INTEGER' },
  { table: 'model_catalog', column: 'supports_images', type: 'BOOLEAN' },
];

const model = (modelId: string, rest: Partial<CreateModelCatalogInput> = {}): CreateModelCatalogInput => ({
  modelId,
  displayName: 'My model',
  provider: 'openai',
  tier: 'pro',
  inputUsdPer1m: 1,
  outputUsdPer1m: 2,
  ...rest,
});

type Row = Record<string, unknown>;

interface Store {
  repo: ControlPlaneRepository;
  sql: (text: string) => Promise<Row[]>;
  /** Starts a new release on the same database. */
  upgrade: () => Promise<ControlPlaneRepository>;
  close: () => Promise<void>;
}

async function openSqlite(): Promise<Store> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-copilot-'));
  const file = path.join(dir, 'control-plane.db');
  const open = async () => {
    const repo = new SqliteControlPlaneRepository(file);
    await repo.init();
    return repo;
  };
  const repo = await open();
  return {
    repo,
    sql: async (text) => {
      const db = new DatabaseSync(file);
      try {
        return db.prepare(text).all() as Row[];
      } finally {
        db.close();
      }
    },
    upgrade: open,
    close: async () => {
      await repo.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function openPostgresSchema() {
  const schema = `copilot_${crypto.randomBytes(4).toString('hex')}`;
  const client = new pg.Client({ connectionString: postgresUrl });
  await client.connect();
  await client.query(`CREATE SCHEMA ${schema}`);
  await client.query(`SET search_path TO ${schema}, public`);
  const url = new URL(postgresUrl);
  url.searchParams.set('options', `-c search_path=${schema},public`);
  return {
    url: url.toString(),
    sql: async (text: string) => {
      const res = await client.query(text);
      return (res.rows ?? []) as Row[];
    },
    drop: async () => {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await client.end();
    },
  };
}

async function openPostgres(): Promise<Store> {
  const { url, sql, drop } = await openPostgresSchema();
  const repo = new PgControlPlaneRepository(url);
  await repo.init();
  return {
    repo,
    sql,
    upgrade: async () => {
      await sql(`UPDATE ${PG_SCHEMA_META_TABLE} SET schema_version = 'the release before'`);
      const next = new PgControlPlaneRepository(url);
      await next.init();
      return next;
    },
    close: async () => {
      await repo.close();
      await drop();
    },
  };
}

describe.each([
  { name: 'sqlite', open: openSqlite, skip: false },
  { name: 'postgres', open: openPostgres, skip: !postgresUrl },
])('Copilot switch and model limits ($name)', ({ open, skip }) => {
  if (skip) {
    it.skip('needs TEST_POSTGRES_URL', () => {});
    return;
  }

  let store: Store;
  let repo: ControlPlaneRepository;
  beforeAll(async () => {
    store = await open();
    repo = store.repo;
  });
  afterAll(async () => {
    await store?.close();
  });

  it('saves the switch without moving any other setting', async () => {
    const before = await repo.getOpsSettings();
    expect(before.copilotEnabled).toBe(true);

    const off = await repo.upsertOpsSettings({ copilotEnabled: false, updatedBy: 'owner@example.com' });
    const expected = {
      ...before,
      copilotEnabled: false,
      updatedBy: 'owner@example.com',
      updatedAt: off.updatedAt,
    };
    expect(off).toEqual(expected);
    expect(await repo.getOpsSettings()).toEqual(expected);
  });

  it('keeps Copilot off through other changes and an upgrade, until somebody turns it on', async () => {
    await repo.upsertOpsSettings({ copilotEnabled: false });
    expect(await repo.upsertOpsSettings({ cacheTargetPct: 64 })).toMatchObject({
      copilotEnabled: false,
      cacheTargetPct: 64,
    });

    const upgraded = await store.upgrade();
    try {
      expect((await upgraded.getOpsSettings()).copilotEnabled).toBe(false);
    } finally {
      await upgraded.close();
    }

    await repo.upsertOpsSettings({ copilotEnabled: true });
    expect((await repo.getOpsSettings()).copilotEnabled).toBe(true);
  });

  it('starts a model with automatic limits', async () => {
    const automatic = { contextWindowTokens: null, maxOutputTokens: null, supportsImages: null };
    expect(await repo.createModel(model('automatic'))).toMatchObject(automatic);
    expect((await repo.listModels()).find((m) => m.modelId === 'automatic')).toMatchObject(automatic);
  });

  it('saves limits, keeps the ones a change leaves out, and clears them with null', async () => {
    const created = await repo.createModel(
      model('limits', { contextWindowTokens: 400_000, maxOutputTokens: 64_000, supportsImages: false }),
    );
    expect(created).toMatchObject({
      contextWindowTokens: 400_000,
      maxOutputTokens: 64_000,
      supportsImages: false,
    });

    const renamed = await repo.updateModel('limits', { displayName: 'New name' });
    expect(renamed).toEqual({ ...created, displayName: 'New name', updatedAt: renamed?.updatedAt });

    expect(
      await repo.updateModel('limits', { contextWindowTokens: 1_000_000, supportsImages: true }),
    ).toMatchObject({ contextWindowTokens: 1_000_000, maxOutputTokens: 64_000, supportsImages: true });

    expect(
      await repo.updateModel('limits', {
        contextWindowTokens: null,
        maxOutputTokens: null,
        supportsImages: null,
      }),
    ).toMatchObject({ contextWindowTokens: null, maxOutputTokens: null, supportsImages: null });
    expect(
      await store.sql(
        "SELECT context_window_tokens, max_output_tokens, supports_images FROM model_catalog WHERE model_id = 'limits'",
      ),
    ).toEqual([{ context_window_tokens: null, max_output_tokens: null, supports_images: null }]);
  });

  it('refuses an answer that is half of the context size or more, also when only one of them changes', async () => {
    const refused = { statusCode: 400, code: 'MODEL_LIMITS_CONFLICT' };
    await expect(
      repo.createModel(model('too-long', { contextWindowTokens: 8_000, maxOutputTokens: 8_000 })),
    ).rejects.toMatchObject(refused);
    expect(await repo.getModel('too-long')).toBeNull();

    await repo.createModel(model('tight', { contextWindowTokens: 8_000, maxOutputTokens: 3_999 }));
    await expect(repo.updateModel('tight', { maxOutputTokens: 4_000 })).rejects.toMatchObject(refused);
    await expect(repo.updateModel('tight', { contextWindowTokens: 4_000 })).rejects.toMatchObject(refused);
    expect(await repo.getModel('tight')).toMatchObject({
      contextWindowTokens: 8_000,
      maxOutputTokens: 3_999,
    });

    const both = { contextWindowTokens: 32_000, maxOutputTokens: 9_000 };
    expect(await repo.updateModel('tight', both)).toMatchObject(both);
    const oneAutomatic = { contextWindowTokens: null, maxOutputTokens: 40_000 };
    expect(await repo.updateModel('tight', oneAutomatic)).toMatchObject(oneAutomatic);
  });

  it('still saves a new price when the stored limits are already wrong', async () => {
    await repo.createModel(model('wrong-pair'));
    await store.sql(
      "UPDATE model_catalog SET context_window_tokens = 1000, max_output_tokens = 2000 WHERE model_id = 'wrong-pair'",
    );
    expect(await repo.updateModel('wrong-pair', { inputUsdPer1m: 3 })).toMatchObject({
      inputUsdPer1m: 3,
      contextWindowTokens: 1_000,
      maxOutputTokens: 2_000,
    });
  });

  it('brings up an older database with Copilot on and automatic limits', async () => {
    await repo.createModel(
      model('older', { effortLevels: ['low', 'high'], contextWindowTokens: 8_000, supportsImages: true }),
    );
    await repo.upsertOpsSettings({ copilotEnabled: false, cacheTargetPct: 72 });
    for (const { table, column } of NEW_COLUMNS) {
      await store.sql(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    }

    const upgraded = await store.upgrade();
    try {
      expect(await upgraded.getOpsSettings()).toMatchObject({ copilotEnabled: true, cacheTargetPct: 72 });
      expect(await upgraded.getModel('older')).toMatchObject({
        effortLevels: ['low', 'high'],
        contextWindowTokens: null,
        maxOutputTokens: null,
        supportsImages: null,
      });
    } finally {
      await upgraded.close();
    }
    const [row] = await store.sql("SELECT copilot_enabled FROM ops_settings WHERE id = 'default'");
    expect(Boolean(row.copilot_enabled)).toBe(true);
  });

  it.each([
    ['off where only Antigravity was allowed', true],
    ['on everywhere else', false],
  ])('starts Copilot %s in the first upgrade, and then leaves it to the admin', async (_, onlyAntigravity) => {
    await repo.upsertOpsSettings({ enforceAntigravityClientOnly: onlyAntigravity });
    await store.sql('ALTER TABLE ops_settings DROP COLUMN copilot_enabled');
    const first = await store.upgrade();
    expect(await first.getOpsSettings()).toMatchObject({
      enforceAntigravityClientOnly: onlyAntigravity,
      copilotEnabled: !onlyAntigravity,
    });
    await first.upsertOpsSettings({ copilotEnabled: onlyAntigravity });
    await first.close();

    // The release before keeps the column that it does not know, so this is a rollback and a second upgrade.
    const second = await store.upgrade();
    expect((await second.getOpsSettings()).copilotEnabled).toBe(onlyAntigravity);
    await second.close();
  });

  it('keeps the order of organizations that were made at the same time', async () => {
    for (const orgId of ['org-b', 'org-a']) await repo.createOrganization({ orgId, name: orgId });
    await store.sql("UPDATE organizations SET created_at = '2026-01-01T00:00:00.000Z'");
    await repo.updateOrganization('org-a', { name: 'Changed' });
    expect((await repo.listOrganizations()).map((org) => org.orgId)).toEqual(['org-a', 'org-b']);
  });
});

describe('db/schema.sql', () => {
  it('has the new columns for new databases, and adds them to older ones before the first index', () => {
    const beforeIndexes = schemaSql.slice(0, schemaSql.search(/^CREATE (?:UNIQUE )?INDEX/m));
    for (const { table, column, type } of NEW_COLUMNS) {
      const created = schemaSql.split(`CREATE TABLE IF NOT EXISTS ${table} (`)[1].split('\n);')[0];
      expect(created.replace(/ +/g, ' ')).toContain(`\n ${column} ${type},`);
      expect(beforeIndexes).toContain(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${type};`);
    }
  });

  it.skipIf(!postgresUrl)('upgrades an older Postgres database to the columns the API creates', async () => {
    const describeColumns = `
      SELECT table_name, column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND column_name IN (${NEW_COLUMNS.map((c) => `'${c.column}'`).join(', ')})
      ORDER BY table_name, column_name`;
    const fromFile = await openPostgresSchema();
    const fromApi = await openPostgresSchema();
    try {
      await fromFile.sql(schemaSql);
      await fromFile.sql(`
        INSERT INTO ops_settings (id, model_armor_mode, model_armor_template_id, gateway_public_host, control_plane_host)
        VALUES ('default', 'enforce_mask', 'template', 'https://gateway.example.com', 'https://portal.example.com')`);
      for (const { table, column } of NEW_COLUMNS) {
        await fromFile.sql(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      }
      await fromFile.sql(schemaSql);
      expect(await fromFile.sql('SELECT copilot_enabled FROM ops_settings')).toEqual([
        { copilot_enabled: true },
      ]);

      // Where only Antigravity was allowed, Copilot starts off. Running the file again keeps what an admin chose.
      await fromFile.sql('ALTER TABLE ops_settings DROP COLUMN copilot_enabled');
      await fromFile.sql('UPDATE ops_settings SET enforce_antigravity_client_only = TRUE');
      await fromFile.sql(schemaSql);
      expect(await fromFile.sql('SELECT copilot_enabled FROM ops_settings')).toEqual([{ copilot_enabled: false }]);
      await fromFile.sql('UPDATE ops_settings SET copilot_enabled = TRUE');
      await fromFile.sql(schemaSql);
      expect(await fromFile.sql('SELECT copilot_enabled FROM ops_settings')).toEqual([{ copilot_enabled: true }]);

      const repo = new PgControlPlaneRepository(fromApi.url);
      await repo.init();
      await repo.close();
      const columns = await fromApi.sql(describeColumns);
      expect(columns).toHaveLength(NEW_COLUMNS.length);
      expect(await fromFile.sql(describeColumns)).toEqual(columns);
    } finally {
      await fromFile.drop();
      await fromApi.drop();
    }
  });
});
