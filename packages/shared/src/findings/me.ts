import { formatBlockReason, type BlockCategory } from '../blockReason.js';
import { countOf, wholePercent, type Finding } from './format.js';

/** My usage speaks English and Thai, so its findings do too. */
export type MyLanguage = 'en' | 'th';
type Money = (usd: number) => string;

export type MyLimitId = 'day' | 'month' | 'team' | 'unit';
export type MyLimitState = 'ok' | 'near' | 'cheaper' | 'stopped';

export interface MyLimit {
  id: MyLimitId;
  usedUsd: number;
  /** `null` when there is no cap. */
  capUsd: number | null;
  usedPct: number;
  state: MyLimitState;
}

/** The limit that is fullest, and the one that leaves the least money. They can be two different ones. */
export function describeMyLimits<T extends MyLimit>(limits: readonly T[]): { fullest: T; tightest: T; leftUsd: number } | null {
  const capped = limits.filter((l) => l.capUsd !== null);
  if (capped.length === 0) return null;
  const left = (l: T) => Math.max(0, (l.capUsd ?? 0) - l.usedUsd);
  const fullest = capped.reduce((a, b) => (b.usedPct > a.usedPct ? b : a));
  const tightest = capped.reduce((a, b) => (left(b) < left(a) ? b : a));
  return { fullest, tightest, leftUsd: left(tightest) };
}

/** What a day costs. `days` runs up to today, which is not over yet and is left out of the average. */
export function describeMyDays(
  days: ReadonlyArray<{ spendUsd: number; requests: number }>,
  { money, language }: { money: Money; language: MyLanguage },
): Finding {
  const used = days.filter((d) => d.requests > 0);
  const requests = used.reduce((sum, d) => sum + d.requests, 0);
  if (requests === 0) return null;
  const full = days.slice(0, -1).filter((d) => d.spendUsd > 0);
  if (full.length >= 3) {
    const average = money(full.reduce((sum, d) => sum + d.spendUsd, 0) / full.length);
    if (language === 'th') return `ค่าใช้จ่ายเฉลี่ย **${average}** ต่อวันที่ใช้งาน`;
    if (/^(?:under|less than)\b/i.test(average)) {
      return `**${average.charAt(0).toUpperCase()}${average.slice(1)}** per active day.`;
    }
    return `Average **${average}** per active day.`;
  }
  return language === 'th'
    ? `**${requests.toLocaleString('en-US')} คำขอ** ใน ${used.length} วันที่ใช้งาน`
    : `**${countOf(requests, 'request', 'requests')}** across ${countOf(used.length, 'active day', 'active days')}.`;
}

/** Which models account for most of your spend. `sharePct` is the share shown beside each bar. */
export function describeMyModels(
  models: ReadonlyArray<{ displayName: string; spendUsd: number; sharePct: number }>,
  language: MyLanguage,
): Finding {
  const paid = models.filter((m) => m.spendUsd > 0).sort((a, b) => b.spendUsd - a.spendUsd);
  if (paid.length === 0) return null;
  const top = paid[0];
  if (paid.length === 1) return language === 'th' ? `ใช้ **${top.displayName}** เพียงโมเดลเดียว` : `All spend is on **${top.displayName}**.`;
  if (top.sharePct - paid[paid.length - 1].sharePct <= 10) {
    return language === 'th' ? `กระจายตัวใกล้เคียงกันทั้ง **${paid.length} โมเดล**` : `Split evenly across **${paid.length} models**.`;
  }
  const share = `${Math.min(99, Math.round(top.sharePct))}%`;
  return language === 'th'
    ? `**${top.displayName}** คิดเป็น **${share}** ของค่าใช้จ่าย`
    : `**${top.displayName}** accounts for **${share}** of your spend.`;
}

/** Whether output (and optionally reasoning) weighs more in spend than in tokens. */
export function describeMyTokens(
  t: { outputTokens: number; totalTokens: number; outputUsd: number; totalUsd: number; includesReasoning?: boolean },
  language: MyLanguage,
): Finding {
  const tokens = wholePercent(t.outputTokens, t.totalTokens);
  const cost = wholePercent(t.outputUsd, t.totalUsd);
  if (tokens === null || cost === null || cost - tokens < 10) return null;
  if (t.includesReasoning) {
    return language === 'th'
      ? `เอาต์พุตและการประมวลผลเชิงเหตุผลคิดเป็น **${tokens}% ของโทเค็น** แต่คิดเป็น **${cost}% ของค่าใช้จ่าย**`
      : `Output and reasoning account for **${tokens}% of tokens** but **${cost}% of spend**.`;
  }
  return language === 'th'
    ? `เอาต์พุตคิดเป็น **${tokens}% ของโทเค็น** แต่คิดเป็น **${cost}% ของค่าใช้จ่าย**`
    : `Output accounts for **${tokens}% of tokens** but **${cost}% of spend**.`;
}

export interface MyRequestSummaryItem {
  budgetAction?: string | null;
  blockCategory?: BlockCategory | null;
  errorCode?: string | null;
  triggeredScope?: string | null;
  httpStatus?: number | null;
  requestedModel?: string | null;
  servedModel?: string | null;
}

export interface MyRequestOutcomeCounts {
  total: number;
  /** Budget cap stops (daily allowance or shared monthly pool). */
  stopped: number;
  /** Model Armor / content guardrail blocks. */
  blocked: number;
  /** Transient concurrency / RPM / TPM rate limits. */
  rateLimited?: number;
  /** Model allowlist or tool policy blocks. */
  policyBlocked?: number;
  /** Gateway or upstream system failures. */
  failed: number;
  /** Auto-downgraded requests routed to an economy fallback model. */
  cheaper: number;
  /**
   * Optional raw recent request entries. When supplied, every non-allowed call is
   * classified via `formatBlockReason` so rate limits, Model Armor, and model/tool
   * policy blocks are never mislabeled as hitting a budget cap.
   */
  requests?: ReadonlyArray<MyRequestSummaryItem>;
}

/** Counts recent personal requests by true root-cause category. */
export function countMyRequestOutcomes(
  requests: ReadonlyArray<MyRequestSummaryItem>,
): Required<Omit<MyRequestOutcomeCounts, 'requests'>> {
  let stopped = 0;
  let blocked = 0;
  let rateLimited = 0;
  let policyBlocked = 0;
  let failed = 0;
  let cheaper = 0;

  for (const req of requests) {
    const action = (req.budgetAction ?? '').trim().toLowerCase();
    const status =
      typeof req.httpStatus === 'number' && Number.isFinite(req.httpStatus)
        ? req.httpStatus
        : null;
    const hasErrorCode = Boolean(req.errorCode && req.errorCode.trim().length > 0);
    const isRejected =
      action === 'blocked' ||
      action === 'block' ||
      action === 'failed' ||
      action === 'error' ||
      hasErrorCode ||
      (status !== null && status >= 400);

    if (isRejected) {
      const category: BlockCategory =
        req.blockCategory ??
        formatBlockReason({
          errorCode: req.errorCode,
          triggeredScope: req.triggeredScope,
          httpStatus: status,
          budgetAction: req.budgetAction,
        }).category;
      if (category === 'budget') stopped += 1;
      else if (category === 'guardrail') blocked += 1;
      else if (category === 'rate_limit') rateLimited += 1;
      else if (category === 'model_policy' || category === 'tool_policy') policyBlocked += 1;
      else failed += 1;
      continue;
    }

    if (
      action === 'downgraded' ||
      action === 'downgrade' ||
      (req.servedModel && req.requestedModel && req.servedModel !== req.requestedModel)
    ) {
      cheaper += 1;
    }
  }

  return {
    total: requests.length,
    stopped,
    blocked,
    rateLimited,
    policyBlocked,
    failed,
    cheaper,
  };
}

/** What happened to the latest requests, highest-impact outcome first. */
export function describeMyRequests(
  r: MyRequestOutcomeCounts,
  language: MyLanguage,
): Finding {
  const counts = r.requests ? countMyRequestOutcomes(r.requests) : {
    total: r.total,
    stopped: r.stopped,
    blocked: r.blocked,
    rateLimited: r.rateLimited ?? 0,
    policyBlocked: r.policyBlocked ?? 0,
    failed: r.failed,
    cheaper: r.cheaper,
  };
  if (counts.total === 0) return null;
  const th = language === 'th';
  const of = (n: number, en: string, thai: string) =>
    th
      ? `**${n} จาก ${counts.total}** คำขอล่าสุด${thai}`
      : counts.total === 1
        ? `Your latest request ${en.replace('were ', 'was ')}.`
        : `**${n} of your last ${counts.total}** requests ${n === 1 ? en.replace('were ', 'was ') : en}.`;
  if (counts.stopped > 0) return of(counts.stopped, 'were blocked by a budget cap', 'ถูกระงับเนื่องจากครบวงเงินงบประมาณ');
  if (counts.blocked > 0) return of(counts.blocked, 'were blocked by Model Armor', 'ถูกบล็อกโดย Model Armor');
  if (counts.rateLimited > 0) return of(counts.rateLimited, 'hit a rate or concurrency limit', 'ติดข้อจำกัดอัตราหรือจำนวนคำขอพร้อมกัน');
  if (counts.policyBlocked > 0) return of(counts.policyBlocked, 'were blocked by a model or tool policy', 'ถูกบล็อกโดยนโยบายโมเดลหรือเครื่องมือ');
  if (counts.failed > 0) return of(counts.failed, 'failed', 'เกิดข้อผิดพลาด');
  if (counts.cheaper > 0) return of(counts.cheaper, 'were routed to a fallback model', 'ถูกสลับไปยังโมเดลสำรอง');
  return th
    ? `ตอบกลับสำเร็จทั้ง **${counts.total}** คำขอล่าสุด`
    : counts.total === 1
      ? 'Your latest request completed successfully.'
      : `All **${counts.total}** recent requests completed successfully.`;
}
