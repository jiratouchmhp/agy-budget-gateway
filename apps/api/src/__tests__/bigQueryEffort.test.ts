import { describe, expect, it } from 'vitest';
import { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';

/** A table with or without the `effort` column. */
function setup(hasColumn: boolean, rows: Array<Record<string, string | null>>) {
  const queries: string[] = [];
  let now = Date.UTC(2026, 0, 1);
  const bq = new BigQueryTelemetryService(
    {
      bqFinopsTable: 'demo.finops.events',
      bqSocAuditTable: '',
      bqBillingExportTable: '',
      bqToolUsageTable: '',
    },
    {
      now: () => now,
      tokenFetcher: async () => 'token',
      fetchImpl: async (_url, init) => {
        const { query } = JSON.parse(String(init?.body)) as { query: string };
        queries.push(query);
        if (!hasColumn && !query.includes('CAST(NULL AS STRING) AS effort')) {
          return Response.json(
            { error: { message: 'Unrecognized name: effort at [3:9]' } },
            { status: 400 },
          );
        }
        const names = Object.keys(rows[0] ?? {});
        return Response.json({
          jobComplete: true,
          schema: { fields: names.map((name) => ({ name, type: 'STRING' })) },
          rows: rows.map((r) => ({ f: names.map((n) => ({ v: r[n] })) })),
        });
      },
    },
  );
  return { bq, queries, wait: (ms: number) => (now += ms) };
}

const filter = { sinceIso: '2025-12-01T00:00:00.000Z' };

describe('effort in BigQuery usage records', () => {
  it('finds the most used setting and leaves out evaluation traffic', async () => {
    const { bq, queries } = setup(true, [
      { served_model: 'gemini-4-neon', effort: 'high', req_count: '60' },
      { served_model: 'gemini-4-neon', effort: 'low', req_count: '20' },
    ]);
    expect(await bq.getMostUsedSetting(filter)).toEqual({
      setting: { modelId: 'gemini-4-neon', effort: 'high' },
      requests: 60,
      requestSharePct: 75,
    });
    expect(queries[0]).toContain("NOT IN ('ops-model-preflight', 'ops-eval-runner')");
  });

  it('still reads usage from a table without the column, and checks again after ten minutes', async () => {
    const { bq, queries, wait } = setup(false, [
      { request_id: 'r1', served_model: 'm', requested_model: 'm', effort: null, _total_count: '1' },
    ]);
    const { events, total } = await bq.listFinOpsEvents({ limit: 5 });
    expect(total).toBe(1);
    expect(events[0]).toMatchObject({ requestId: 'r1', effort: null });
    expect(queries).toHaveLength(2);

    expect((await bq.getEventByTraceId('t1'))?.effort).toBeNull();
    expect(queries).toHaveLength(3);
    wait(11 * 60_000);
    await bq.getEventByTraceId('t1');
    expect(queries).toHaveLength(5);
  });

  it('does not hide other query errors', async () => {
    const { bq } = setup(false, []);
    (bq as unknown as { runQuery: () => Promise<never> }).runQuery = async () => {
      throw new Error('Access Denied');
    };
    await expect(bq.getMostUsedSetting(filter)).rejects.toThrow('Access Denied');
  });
});
