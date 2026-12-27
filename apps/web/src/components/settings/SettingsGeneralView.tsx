import { useEffect, useMemo, useState } from 'react';
import type { DeveloperAllowanceDefaultsResponse, DisplayCurrency } from '@agy/shared';
import { nextMonthlyReset } from '@agy/shared';
import { Bell, Clock, DollarSign, Globe, ShieldCheck, Target, Wallet } from 'lucide-react';
import {
  getDeveloperAllowanceDefaults,
  updateDeveloperAllowanceDefaults,
} from '../../api/budgetLimits';
import { Link } from '../../router';
import { useSession } from '../../session';
import { formatDisplayCurrency, pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { formatHumanDate, getTodayDateKeyInTz } from '../finops/finopsFormat';
import { Card, Grid } from '../ui/Card';
import { FactList } from '../ui/Page';
import { ConfigurationFileCard, SetupGuideCard } from './GeneralTools';
import { Code, Field, SettingsCard } from './SettingsCard';
import { Invalid, useSettings, useSettingsCard } from './settingsStore';
import { usageSources } from './usageSources';

const CURRENCIES: ReadonlyArray<{ code: DisplayCurrency; name: string; symbol: string; usualRate: number }> = [
  { code: 'USD', name: 'US dollars', symbol: '$', usualRate: 1 },
  { code: 'THB', name: 'Thai baht', symbol: '฿', usualRate: 35 },
  { code: 'SGD', name: 'Singapore dollars', symbol: 'S$', usualRate: 1.34 },
  { code: 'IDR', name: 'Indonesian rupiah', symbol: 'Rp', usualRate: 15800 },
  { code: 'JPY', name: 'Japanese yen', symbol: '¥', usualRate: 150 },
  { code: 'AUD', name: 'Australian dollars', symbol: 'A$', usualRate: 1.53 },
];

/**
 * Resolves the next display currency and exchange rate when changing the selector.
 * Preserves a custom non-1 rate only when keeping the same non-USD currency; switching to
 * any other currency always resets to that currency's standard rate (preventing e.g. THB 35 -> SGD 35).
 */
export function resolveCurrencySelection(
  current: { currency: string; rate: string },
  nextCode: string,
): { currency: DisplayCurrency; rate: string } {
  const next = CURRENCIES.find((c) => c.code === nextCode) ?? CURRENCIES[0];
  const now = Number(current.rate);
  const keep =
    next.code === current.currency &&
    next.code !== 'USD' &&
    Number.isFinite(now) &&
    now > 0 &&
    now !== 1;
  return { currency: next.code, rate: keep ? current.rate : String(next.usualRate) };
}

const wholeMoney = (usd: number) => formatDisplayCurrency(usd, { decimals: usd % 1 ? 2 : 0 });

function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

function TimeCard() {
  const { settings } = useSettings();
  const card = useSettingsCard('time', {
    zone: settings.defaultResetTimezone,
    day: String(settings.billingCycleStartDay ?? 1),
  });
  const { zone, day } = card.value;
  const zones = useMemo(() => {
    const base = ['UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? [])];
    return zone && !base.includes(zone) ? [zone, ...base] : base;
  }, [zone]);
  const nextReset = (zone: string, day: string) => formatHumanDate(nextMonthlyReset(getTodayDateKeyInTz(zone), Number(day)));
  return (
    <SettingsCard
      state={card}
      icon={Clock}
      title="Time and billing"
      finding={`Resets on day ${settings.billingCycleStartDay ?? 1}`}
      info="Daily and monthly budgets reset at midnight in this time zone. The billing start day also defines the monthly period in Chargeback and My usage."
      facts={[
        { label: 'Time zone', value: settings.defaultResetTimezone },
        { label: 'Next reset', value: nextReset(settings.defaultResetTimezone, String(settings.billingCycleStartDay ?? 1)) },
      ]}
      onSave={() =>
        void card.submit(() => {
          const defaultResetTimezone = zone.trim() || 'UTC';
          if (!isTimeZone(defaultResetTimezone)) throw new Invalid('Select a valid IANA time zone (e.g., Asia/Bangkok).');
          return { defaultResetTimezone, billingCycleStartDay: Number(day) };
        }, 'Time and billing saved')
      }
      form={
        <>
          <Field label="Time zone" htmlFor="ops-reset-tz">
            <select
              id="ops-reset-tz"
              value={zone}
              onChange={(e) => card.set({ zone: e.target.value })}
              className="ledger-input"
            >
              {zones.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Billing cycle start day" htmlFor="ops-billing-cycle-start-day" hint={`Next reset: ${nextReset(zone, day)}`}>
            <select
              id="ops-billing-cycle-start-day"
              data-testid="ops-billing-cycle-start-day"
              value={day}
              onChange={(e) => card.set({ day: e.target.value })}
              className="ledger-input"
            >
              {Array.from({ length: 28 }, (_, i) => String(i + 1)).map((d) => (
                <option key={d} value={d}>
                  {d === '1' ? 'Day 1 (calendar month)' : `Day ${d}`}
                </option>
              ))}
            </select>
          </Field>
        </>
      }
    />
  );
}

function CurrencyCard() {
  const { settings } = useSettings();
  const card = useSettingsCard('currency', {
    currency: (settings.displayCurrency ?? 'USD') as string,
    rate: String(settings.exchangeRateToUsd ?? 1),
  });
  const { currency, rate } = card.value;
  const saved = CURRENCIES.find((c) => c.code === settings.displayCurrency) ?? CURRENCIES[0];
  const chosen = CURRENCIES.find((c) => c.code === currency) ?? CURRENCIES[0];
  const isUsd = chosen.code === 'USD';
  const amount = isUsd ? 1 : Number(rate);
  const valid = Number.isFinite(amount) && amount > 0;

  function choose(code: string) {
    card.set(resolveCurrencySelection(card.value, code));
  }

  return (
    <SettingsCard
      state={card}
      icon={DollarSign}
      testId="ops-display-currency-card"
      title="Currency"
      info="Changes how money is shown in the console. Budgets and exports stay in US dollars."
      facts={[
        { label: 'Currency', value: saved.code },
        { label: 'Rate', value: saved.code === 'USD' ? '1.00' : `${settings.exchangeRateToUsd ?? 1} per USD` },
      ]}
      onSave={() =>
        void card.submit(() => {
          if (!valid) throw new Invalid('Enter an exchange rate above zero.');
          return { displayCurrency: chosen.code, exchangeRateToUsd: amount };
        }, `Currency set to ${chosen.code}`)
      }
      form={
        <>
          <Field label="Currency" htmlFor="ops-display-currency">
            <select
              id="ops-display-currency"
              data-testid="ops-display-currency"
              value={currency}
              onChange={(e) => choose(e.target.value)}
              className="ledger-input"
            >
              {CURRENCIES.map((c) => (
                <option key={c.code} value={c.code}>
                  {`${c.code} (${c.symbol}), ${c.name}`}
                </option>
              ))}
            </select>
          </Field>
          <Field
            label={`Exchange rate (${chosen.code} per USD)`}
            htmlFor="ops-exchange-rate"
            hint={valid ? `$100 is shown as ${formatDisplayCurrency(100, { currency: chosen.code, rate: amount })}` : 'Enter a rate above zero.'}
          >
            <input
              id="ops-exchange-rate"
              data-testid="ops-exchange-rate"
              type="number"
              min="0.0001"
              max="100000"
              step="any"
              disabled={isUsd}
              value={isUsd ? '1' : rate}
              onChange={(e) => card.set({ rate: e.target.value })}
              className="ledger-input font-mono-tabular"
            />
          </Field>
        </>
      }
    />
  );
}

function NewPeopleCard() {
  const { settings, reload } = useSettings();
  const { pushToast } = useToast();
  const [liveDefaults, setLiveDefaults] = useState<DeveloperAllowanceDefaultsResponse | null>(null);
  const [savingDefaults, setSavingDefaults] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    getDeveloperAllowanceDefaults(controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setLiveDefaults(res);
      })
      .catch(() => {
        // Fall back quietly to settings values when endpoint is unavailable.
      });
    return () => controller.abort();
  }, [settings.updatedAt]);

  const monthlyUncappedSaved = liveDefaults?.monthlyUncapped ?? false;
  const month = liveDefaults?.monthlyUsdLimit ?? settings.defaultUserMonthlyUsdLimit ?? 200;
  const day = liveDefaults !== null ? liveDefaults.dailyUsdLimit : (settings.defaultUserDailyUsdLimit ?? null);

  const card = useSettingsCard('new-people', {
    month: String(month),
    day: day === null ? '' : String(day),
    uncapped: monthlyUncappedSaved,
  });

  async function saveDefaults() {
    if (!card.canEdit || savingDefaults) return;
    setSaveError(null);
    const uncapped = Boolean(card.value.uncapped);
    const monthly = uncapped ? 0 : Number(card.value.month);
    const daily = card.value.day.trim() === '' ? null : Number(card.value.day);
    if ((!uncapped && (card.value.month.trim() === '' || !(monthly >= 0))) || (daily !== null && !(daily >= 0))) {
      setSaveError('Enter non-negative amounts.');
      return;
    }
    setSavingDefaults(true);
    try {
      const updated = await updateDeveloperAllowanceDefaults({
        dailyUsdLimit: daily,
        monthlyUsdLimit: monthly,
        monthlyUncapped: uncapped,
        dryRun: false,
      });
      setLiveDefaults(updated);
      await reload();
      card.cancel();
      pushToast({
        variant: 'success',
        title: 'Company default allowance saved',
        description: `Updated ${pluralize(updated.affectedCount, 'inheriting developer', 'inheriting developers')}; custom overrides stayed unchanged.`,
      });
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not save default budget.');
    } finally {
      setSavingDefaults(false);
    }
  }

  return (
    <SettingsCard
      state={{ ...card, saving: savingDefaults || card.saving, error: saveError ?? card.error }}
      icon={Wallet}
      testId="settings-default-budget-card"
      title="Default budget"
      info="Company-wide default for inheriting developers and new hires. Saving here updates all inheriting developers while leaving custom overrides unchanged."
      facts={[
        { label: 'Daily', value: day === null ? 'No daily cap' : wholeMoney(day) },
        { label: 'Monthly', value: monthlyUncappedSaved ? 'Uncapped' : wholeMoney(month) },
        ...(liveDefaults
          ? [
              {
                label: 'Following default',
                value: `${liveDefaults.inheritingCompanyCount} of ${liveDefaults.totalActiveUsers} active`,
              },
            ]
          : []),
      ]}
      onSave={() => void saveDefaults()}
      form={
        <>
          <Field label="Daily limit (USD)" htmlFor="ops-default-user-daily" hint="Leave blank for no daily limit.">
            <input
              id="ops-default-user-daily"
              type="number"
              min="0"
              step="1"
              placeholder="No daily cap"
              value={card.value.day}
              onChange={(e) => {
                setSaveError(null);
                card.set({ day: e.target.value });
              }}
              className="ledger-input font-mono-tabular"
            />
          </Field>
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label htmlFor="ops-default-user-monthly" className="text-caption font-medium text-mid">
                Monthly limit (USD)
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-caption font-medium text-mid">
                <input
                  id="ops-default-user-monthly-uncapped"
                  type="checkbox"
                  checked={Boolean(card.value.uncapped)}
                  onChange={(e) => {
                    setSaveError(null);
                    card.set({ uncapped: e.target.checked });
                  }}
                  className="rounded border-line accent-plot"
                />
                Uncapped
              </label>
            </div>
            <input
              id="ops-default-user-monthly"
              type="number"
              min="0"
              step="1"
              disabled={Boolean(card.value.uncapped)}
              placeholder={card.value.uncapped ? 'Uncapped' : '200'}
              value={card.value.uncapped ? '' : card.value.month}
              onChange={(e) => {
                setSaveError(null);
                card.set({ month: e.target.value });
              }}
              className="ledger-input font-mono-tabular disabled:bg-well disabled:text-muted"
            />
            <p className="ledger-hint">
              Updates inheriting developers across the company immediately.
            </p>
          </div>
        </>
      }
    >
      <div className="order-1 pt-1">
        <Link
          to={{ page: 'budgets' }}
          data-testid="settings-manage-defaults-link"
          className="inline-flex items-center gap-1 text-small font-medium text-plot underline-offset-2 hover:underline"
        >
          Manage on Budgets →
        </Link>
      </div>
    </SettingsCard>
  );
}

function SavingsGoalCard() {
  const { settings } = useSettings();
  const seat = settings.seatPriceConfirmed && (settings.seatBenchmarkUsdPerUser ?? 0) > 0 ? settings.seatBenchmarkUsdPerUser! : null;
  const card = useSettingsCard('savings-goal', {
    cache: String(settings.cacheTargetPct ?? 70),
    compare: seat !== null,
    price: seat === null ? '' : String(seat),
  });
  const { cache, compare, price } = card.value;
  return (
    <SettingsCard
      state={card}
      icon={Target}
      title="Savings goal"
      info="The cache target estimates potential savings from higher prompt cache reuse. The benchmark seat price compares actual usage spend against fixed seat licenses on Adoption and value. Only active users are counted, and the comparison remains hidden until you enter a price."
      facts={[
        { label: 'Cache target', value: `${settings.cacheTargetPct ?? 70}%` },
        { label: 'Benchmark seat price', value: seat === null ? 'Not configured' : `${formatDisplayCurrency(seat, { decimals: 2 })} / month` },
      ]}
      onSave={() =>
        void card.submit(() => {
          const goal = Number(cache);
          if (cache.trim() === '' || !(goal >= 10 && goal <= 95)) throw new Invalid('Enter a cache target from 10% to 95%.');
          const amount = Number(price);
          if (compare && !(amount > 0 && amount <= 1000)) throw new Invalid('Enter a seat price from $1 to $1,000, or disable the comparison.');
          return {
            cacheTargetPct: Math.round(goal),
            seatBenchmarkUsdPerUser: compare ? amount : 0,
            seatPriceConfirmed: compare,
          };
        }, 'Savings goal saved')
      }
      form={
        <>
          <Field label="Cache target (%)" htmlFor="ops-cache-target">
            <input
              id="ops-cache-target"
              data-testid="ops-cache-target"
              type="number"
              min="10"
              max="95"
              step="5"
              value={cache}
              onChange={(e) => card.set({ cache: e.target.value })}
              className="ledger-input font-mono-tabular"
            />
          </Field>
          <label className="flex min-h-8 cursor-pointer items-center gap-2.5 text-small text-ink">
            <input
              id="ops-seat-price-confirmed"
              data-testid="ops-seat-price-confirmed"
              type="checkbox"
              checked={compare}
              onChange={(e) => card.set({ compare: e.target.checked, price: e.target.checked ? price || '30' : seat === null ? '' : String(seat) })}
              className="size-4 shrink-0"
            />
            Compare with a fixed seat price
          </label>
          {compare ? (
            <Field label="Monthly seat price (USD / user)" htmlFor="ops-seat-benchmark">
              <input
                id="ops-seat-benchmark"
                data-testid="ops-seat-benchmark"
                type="number"
                min="1"
                max="1000"
                step="any"
                placeholder="e.g., 30"
                value={price}
                onChange={(e) => card.set({ price: e.target.value })}
                className="ledger-input font-mono-tabular"
              />
            </Field>
          ) : null}
        </>
      }
    />
  );
}

function AddressesCard() {
  const { settings } = useSettings();
  const card = useSettingsCard('addresses', { console: settings.controlPlaneHost, gateway: settings.gatewayPublicHost });
  return (
    <SettingsCard
      state={card}
      icon={Globe}
      title="Service URLs"
      info="The console URL is used in alert emails and budget notifications. The gateway URL is embedded in workstation configuration bundles."
      facts={[
        {
          label: 'Console',
          stacked: Boolean(settings.controlPlaneHost),
          value: settings.controlPlaneHost ? <Code truncate>{settings.controlPlaneHost}</Code> : 'Not configured',
        },
        {
          label: 'Gateway',
          stacked: Boolean(settings.gatewayPublicHost),
          value: settings.gatewayPublicHost ? <Code truncate>{settings.gatewayPublicHost}</Code> : 'Not configured',
        },
      ]}
      onSave={() =>
        void card.submit(() => {
          const controlPlaneHost = card.value.console.trim();
          const gatewayPublicHost = card.value.gateway.trim();
          if (!controlPlaneHost || !gatewayPublicHost) throw new Invalid('Enter both service URLs.');
          return { controlPlaneHost, gatewayPublicHost };
        }, 'Service URLs saved')
      }
      form={
        <>
          <Field label="Console" htmlFor="ops-control-plane-host">
            <input
              id="ops-control-plane-host"
              type="url"
              value={card.value.console}
              onChange={(e) => card.set({ console: e.target.value })}
              placeholder="https://ai-console.example.com"
              className="ledger-input font-code"
            />
          </Field>
          <Field label="Gateway" htmlFor="ops-gateway-host">
            <input
              id="ops-gateway-host"
              type="url"
              value={card.value.gateway}
              onChange={(e) => card.set({ gateway: e.target.value })}
              placeholder="https://ai-gateway.example.com"
              className="ledger-input font-code"
            />
          </Field>
        </>
      }
    />
  );
}

export function SettingsGeneralView({ onImported }: { onImported: () => Promise<void> }) {
  const { settings, canEdit, setOpen } = useSettings();
  const { capabilities } = useSession();
  const chat = [settings.slackWebhookUrl && 'Slack', settings.teamsWebhookUrl && 'Teams'].filter(Boolean);
  const sources = usageSources(settings, capabilities);
  const email = capabilities.emailTransport;
  return (
    <Grid>
      <TimeCard />
      <CurrencyCard />
      <NewPeopleCard />
      <SavingsGoalCard />
      <Card
        span={4}
        icon={Bell}
        title="Alerts"
        finding={chat.length === 0 ? 'Chat webhooks off' : chat.join(' & ')}
        action={
          <Link
            to={{ page: 'settings', view: 'notifications' }}
            aria-label={canEdit ? 'Edit Alerts' : 'View Alerts'}
            onClick={() => canEdit && setOpen('email', true)}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            {canEdit ? 'Edit' : 'View'}
          </Link>
        }
      >
        <FactList
          className="-my-2"
          items={[
            { label: 'Email', value: email === undefined ? 'Unknown' : email === 'none' ? 'Not configured' : 'Configured' },
            { label: 'Recipients', value: settings.alertEmailRecipients.length },
          ]}
        />
      </Card>
      <Card
        span={4}
        icon={ShieldCheck}
        title="Usage & audit records"
        action={
          <Link to={{ page: 'settings', view: 'data' }} aria-label="View Usage & audit records" className="ledger-btn-secondary ledger-btn-sm">
            View
          </Link>
        }
      >
        <FactList
          className="-my-2"
          items={[
            { label: 'Retention period', value: `${capabilities.deployedPromptAuditRetentionDays ?? settings.promptAuditRetentionDays} days` },
            { label: 'Sources', value: `${sources.filter((s) => s.setUp).length} of ${sources.length} configured` },
          ]}
        />
      </Card>
      <AddressesCard />
      {canEdit ? <SetupGuideCard /> : null}
      {canEdit ? <ConfigurationFileCard onImported={onImported} /> : null}
    </Grid>
  );
}
