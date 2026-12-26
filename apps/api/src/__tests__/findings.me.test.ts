import { describe, expect, it } from 'vitest';
import {
  describeMyDays,
  describeMyLimits,
  describeMyModels,
  describeMyRequests,
  describeMyTokens,
  type MyLimit,
} from '@agy/shared';

const money = (usd: number) => `$${usd.toFixed(0)}`;
const limit = (id: MyLimit['id'], usedUsd: number, capUsd: number | null): MyLimit => ({
  id,
  usedUsd,
  capUsd,
  usedPct: capUsd ? (100 * usedUsd) / capUsd : 0,
  state: 'ok',
});

describe('findings on My usage', () => {
  it('names the fullest limit and the one that leaves the least money', () => {
    const found = describeMyLimits([limit('day', 5, 25), limit('month', 100, 200), limit('team', 900, 1500)]);
    expect(found?.fullest.id).toBe('team');
    expect(found?.tightest.id).toBe('day');
    expect(found?.leftUsd).toBe(20);
  });

  it('leaves limits without a cap out, and never goes below zero', () => {
    expect(describeMyLimits([limit('day', 5, null)])).toBeNull();
    expect(describeMyLimits([limit('day', 5, null), limit('month', 300, 200)])?.leftUsd).toBe(0);
  });

  it('averages finished days with spend and leaves today out', () => {
    const days = [80, 0, 100, 60, 5].map((spendUsd) => ({ spendUsd, requests: spendUsd ? 3 : 0 }));
    expect(describeMyDays(days, { money, language: 'en' })).toBe('Average **$80** per active day.');
    expect(describeMyDays(days, { money, language: 'th' })).toBe('ค่าใช้จ่ายเฉลี่ย **$80** ต่อวันที่ใช้งาน');
    const tiny = [0.002, 0.003, 0.004, 0.001].map((spendUsd) => ({ spendUsd, requests: 1 }));
    expect(describeMyDays(tiny, { money: (u) => (u < 0.01 ? 'under $0.01' : `$${u.toFixed(2)}`), language: 'en' })).toBe(
      '**Under $0.01** per active day.',
    );
  });

  it('counts requests when there are too few days for an average', () => {
    const days = [{ spendUsd: 0, requests: 0 }, { spendUsd: 0.03, requests: 12 }, { spendUsd: 0, requests: 1 }];
    expect(describeMyDays(days, { money, language: 'en' })).toBe('**13 requests** across 2 active days.');
    expect(describeMyDays(days, { money, language: 'th' })).toBe('**13 คำขอ** ใน 2 วันที่ใช้งาน');
    expect(describeMyDays([{ spendUsd: 0, requests: 0 }], { money, language: 'en' })).toBeNull();
    expect(describeMyDays([], { money, language: 'en' })).toBeNull();
  });

  it('says how the models share the spend', () => {
    const m = (displayName: string, sharePct: number) => ({ displayName, spendUsd: sharePct, sharePct });
    expect(describeMyModels([m('A', 100)], 'en')).toBe('All spend is on **A**.');
    expect(describeMyModels([m('A', 37), m('B', 33), m('C', 30)], 'en')).toBe('Split evenly across **3 models**.');
    expect(describeMyModels([m('A', 37), m('B', 33), m('C', 30)], 'th')).toBe('กระจายตัวใกล้เคียงกันทั้ง **3 โมเดล**');
    expect(describeMyModels([m('B', 20), m('A', 80)], 'en')).toBe('**A** accounts for **80%** of your spend.');
    expect(describeMyModels([m('A', 99.9), m('B', 0.1)], 'en')).toBe('**A** accounts for **99%** of your spend.');
    expect(describeMyModels([m('A', 0)], 'en')).toBeNull();
  });

  it('compares output tokens with output cost', () => {
    expect(describeMyTokens({ outputTokens: 13, totalTokens: 100, outputUsd: 49, totalUsd: 100 }, 'en')).toBe(
      'Output accounts for **13% of tokens** but **49% of spend**.',
    );
    expect(
      describeMyTokens({ outputTokens: 13, totalTokens: 100, outputUsd: 49, totalUsd: 100, includesReasoning: true }, 'th'),
    ).toBe('เอาต์พุตและการประมวลผลเชิงเหตุผลคิดเป็น **13% ของโทเค็น** แต่คิดเป็น **49% ของค่าใช้จ่าย**');
    expect(describeMyTokens({ outputTokens: 45, totalTokens: 100, outputUsd: 49, totalUsd: 100 }, 'en')).toBeNull();
    expect(describeMyTokens({ outputTokens: 0, totalTokens: 0, outputUsd: 0, totalUsd: 0 }, 'en')).toBeNull();
  });

  it('reports the highest-impact result of the latest requests', () => {
    const none = { total: 20, stopped: 0, blocked: 0, failed: 0, cheaper: 0 };
    expect(describeMyRequests(none, 'en')).toBe('All **20** recent requests completed successfully.');
    expect(describeMyRequests({ ...none, cheaper: 4, stopped: 1 }, 'en')).toBe(
      '**1 of your last 20** requests was blocked by a budget cap.',
    );
    expect(describeMyRequests({ ...none, cheaper: 4 }, 'en')).toBe(
      '**4 of your last 20** requests were routed to a fallback model.',
    );
    expect(describeMyRequests({ ...none, cheaper: 4 }, 'th')).toBe('**4 จาก 20** คำขอล่าสุดถูกสลับไปยังโมเดลสำรอง');
    expect(describeMyRequests({ ...none, stopped: 2 }, 'th')).toBe('**2 จาก 20** คำขอล่าสุดถูกระงับเนื่องจากครบวงเงินงบประมาณ');
    expect(describeMyRequests({ ...none, total: 0 }, 'en')).toBeNull();
  });
});
