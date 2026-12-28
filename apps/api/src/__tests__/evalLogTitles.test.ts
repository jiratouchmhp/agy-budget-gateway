import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FinOpsEvent } from '@agy/shared';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../server.js';
import { promptTitle, usageTitle } from '../services/evalLogTitles.js';

const AT = '2026-12-27T09:05:33.000Z';

describe('titles of tasks made from logs', () => {
  it('says the language and the length of a session', () => {
    expect(usageTitle('python', 4)).toBe('Python session, 4 turns');
    expect(usageTitle('sql', 1)).toBe('SQL session, 1 turn');
    expect(usageTitle('rust', 2)).toBe('rust session, 2 turns');
  });

  it('uses the first words of the last request, whatever the shape of the body', () => {
    const messages = [
      { role: 'system', content: 'You are a coding agent.' },
      { role: 'user', content: 'An older request' },
      { role: 'assistant', content: 'Done' },
      { role: 'user', content: [{ type: 'text', text: '<USER_REQUEST>\nFix the  rounding in invoices\n</USER_REQUEST>' }] },
    ];
    expect(promptTitle(JSON.stringify(messages), AT)).toBe('Fix the rounding in invoices');
    expect(promptTitle(JSON.stringify({ messages }), AT)).toBe('Fix the rounding in invoices');
    expect(promptTitle(JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Add a test' }] }] }), AT)).toBe('Add a test');
    expect(promptTitle(JSON.stringify({ prompt: 'Rename the field' }), AT)).toBe('Rename the field');
    expect(promptTitle('Plain redacted text', AT)).toBe('Plain redacted text');
    expect(promptTitle('[REDACTED_EMAIL] cannot log in', AT)).toBe('[REDACTED_EMAIL] cannot log in');
  });

  it('cuts a long prompt between words', () => {
    const title = promptTitle(JSON.stringify('Refactor the billing service, '.repeat(20)), AT);
    expect(title).toBe('Refactor the billing service, Refactor the billing service, Refactor…');
  });

  it('gives a prompt it cannot read a title that still tells it apart', () => {
    for (const raw of ['', '[]', '{}', '[{"role":"user","content":"cut o', '{"a":']) {
      expect(promptTitle(raw, AT)).toBe('Past prompt, 2026-12-27 09:05');
    }
  });

  it('reaches the list of recent work', async () => {
    const admin = 'org-admin@example.com';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-titles-'));
    const built = await buildApp({
      nodeEnv: 'test',
      logLevel: 'silent',
      databaseUrl: '',
      redisUrl: '',
      litellmInternalUrl: '',
      sqlitePath: path.join(dir, 'db.sqlite'),
      authMode: 'gcp_identity',
      trustIapHeaders: true,
      seedMode: 'bootstrap',
      bootstrapAdminEmail: admin,
      brokerRelaySecret: 'test-relay-secret',
    });
    try {
      const { repo } = built.services;
      const [org] = await repo.listOrganizations();
      const eventTs = new Date().toISOString();
      const where = { buId: 'bu-1', teamId: 'tm-1', userEmail: 'ann@example.com' };
      for (const turn of [1, 2]) {
        await repo.insertFinOpsEvent({
          ...where,
          eventId: `e-${turn}`,
          requestId: `r-${turn}`,
          traceId: `t-${turn}`,
          eventTs,
          orgId: org.orgId,
          userId: 'u-1',
          clientSurface: 'antigravity',
          repoSlug: 'acme/python-tools',
          conversationId: 'talk-1',
          requestedModel: 'gemini-4-neon',
          servedModel: 'gemini-4-neon',
          provider: 'google',
          budgetAction: 'ALLOW',
          triggeredScope: null,
          wasDowngraded: false,
          inputTokens: 900,
          cachedInputTokens: 0,
          outputTokens: 100,
          thinkingTokens: 0,
          costMicroUsd: 1000,
          estimatedUsd: 0.001,
          cacheSavingsUsd: 0,
          latencyMs: 1000,
          httpStatus: 200,
        } as FinOpsEvent);
      }
      await repo.insertSocAuditEvent({
        ...where,
        auditId: 'soc-1',
        requestId: 'r-9',
        traceId: 't-9',
        eventTs,
        servedModel: 'gemini-4-neon',
        modelArmorVerdict: 'PASS',
        detectedFindings: [],
        redactedPromptJson: JSON.stringify([{ role: 'user', content: 'Make the export faster' }]),
        redactedResponseText: 'ok',
        clientIpHash: null,
      });
      const titles = async (source: string) => {
        const res = await built.app.inject({
          method: 'GET',
          url: `/api/v1/evals/log-candidates?source=${source}&range=7d`,
          headers: {
            'x-goog-authenticated-user-email': `accounts.google.com:${admin}`,
            'x-agy-access-reason': 'Compare models on recent work',
          },
        });
        expect(res.statusCode).toBe(200);
        return res.json().candidates.map((c: { suggestedTitle: string }) => c.suggestedTitle);
      };
      expect(await titles('telemetry')).toEqual(['Python session, 2 turns']);
      expect(await titles('soc')).toEqual(['Make the export faster']);
    } finally {
      await built.app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
