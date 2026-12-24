import { useMemo } from 'react';
import type { DisplayCurrency } from '@agy/shared';
import { nextMonthlyReset } from '@agy/shared';
import { Bell, Clock, DollarSign, Globe, ShieldCheck, Target, Wallet } from 'lucide-react';
import { Link } from '../../router';
import { useSession } from '../../session';
import { formatDisplayCurrency } from '../../utils/format';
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
    new Intl.DateTimeFormat('en-GB', { timeZone: name });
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
      finding={`Starts day ${settings.billingCycleStartDay ?? 1}`}
      info="Daily and monthly budgets start again at midnight in this time zone. The start day also sets the month in Chargeback and My usage."
      facts={[
        { label: 'Time zone', value: settings.defaultResetTimezone },
        { label: 'Next reset', value: nextReset(settings.defaultResetTimezone, String(settings.billingCycleStartDay ?? 1)) },
      ]}
      onSave={() =>
        void card.submit(() => {
          const defaultResetTimezone = zone.trim() || 'UTC';
          if (!isTimeZone(defaultResetTimezone)) throw new Invalid('Choose a time zone from the list, for example Asia/Bangkok.');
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
          <Field label="Month starts on" htmlFor="ops-billing-cycle-start-day" hint={`Next reset: ${nextReset(zone, day)}`}>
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
        { label: 'Rate', value: saved.code === 'USD' ? '1.00' : `${settings.exchangeRateToUsd ?? 1} per $1` },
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
            label={`${chosen.code} for 1 US dollar`}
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
  const { settings } = useSettings();
  const month = settings.defaultUserMonthlyUsdLimit ?? 200;
  const day = settings.defaultUserDailyUsdLimit ?? null;
  const card = useSettingsCard('new-people', { month: String(month), day: day === null ? '' : String(day) });
  return (
    <SettingsCard
      state={card}
      icon={Wallet}
      title="Default budget"
      info="Applies to people added by directory sync or by their first sign-in. Budgets people already have do not change."
      facts={[
        { label: 'Monthly', value: wholeMoney(month) },
        { label: 'Daily', value: day === null ? 'No cap' : wholeMoney(day) },
      ]}
      onSave={() =>
        void card.submit(() => {
          const monthly = Number(card.value.month);
          const daily = card.value.day.trim() === '' ? null : Number(card.value.day);
          if (card.value.month.trim() === '' || !(monthly >= 0) || (daily !== null && !(daily >= 0)))
            throw new Invalid('Enter amounts of zero or more.');
          return { defaultUserMonthlyUsdLimit: monthly, defaultUserDailyUsdLimit: daily };
        }, 'Budget for new people saved')
      }
      form={
        <>
          <Field label="Each month (USD)" htmlFor="ops-default-user-monthly">
            <input
              id="ops-default-user-monthly"
              type="number"
              min="0"
              step="1"
              value={card.value.month}
              onChange={(e) => card.set({ month: e.target.value })}
              className="ledger-input font-mono-tabular"
            />
          </Field>
          <Field label="Each day (USD)" htmlFor="ops-default-user-daily" hint="Leave empty for no daily cap.">
            <input
              id="ops-default-user-daily"
              type="number"
              min="0"
              step="1"
              placeholder="No daily cap"
              value={card.value.day}
              onChange={(e) => card.set({ day: e.target.value })}
              className="ledger-input font-mono-tabular"
            />
          </Field>
        </>
      }
    />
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
      info="The cache goal estimates what you save when more prompts are reused. The seat price compares your spend with fixed licenses on Adoption and value. It counts active people only and stays hidden until you enter your own price."
      facts={[
        { label: 'Cache goal', value: `${settings.cacheTargetPct ?? 70}%` },
        { label: 'Seat price to compare', value: seat === null ? 'Not set' : `${formatDisplayCurrency(seat, { decimals: 2 })} a month` },
      ]}
      onSave={() =>
        void card.submit(() => {
          const goal = Number(cache);
          if (cache.trim() === '' || !(goal >= 10 && goal <= 95)) throw new Invalid('Enter a cache goal from 10% to 95%.');
          const amount = Number(price);
          if (compare && !(amount > 0 && amount <= 1000)) throw new Invalid('Enter a seat price from $1 to $1,000, or turn the comparison off.');
          return {
            cacheTargetPct: Math.round(goal),
            seatBenchmarkUsdPerUser: compare ? amount : 0,
            seatPriceConfirmed: compare,
          };
        }, 'Savings goal saved')
      }
      form={
        <>
          <Field label="Cache goal (%)" htmlFor="ops-cache-target">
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
            <Field label="Seat price (USD per person, each month)" htmlFor="ops-seat-benchmark">
              <input
                id="ops-seat-benchmark"
                data-testid="ops-seat-benchmark"
                type="number"
                min="1"
                max="1000"
                step="any"
                placeholder="For example 30"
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
      title="Web addresses"
      info="The console address is used for links in alert emails and budget messages. The gateway address is written into the files that set up laptops."
      facts={[
        { label: 'Console', value: settings.controlPlaneHost ? <Code>{settings.controlPlaneHost}</Code> : 'Not set' },
        { label: 'Gateway', value: settings.gatewayPublicHost ? <Code>{settings.gatewayPublicHost}</Code> : 'Not set' },
      ]}
      onSave={() =>
        void card.submit(() => {
          const controlPlaneHost = card.value.console.trim();
          const gatewayPublicHost = card.value.gateway.trim();
          if (!controlPlaneHost || !gatewayPublicHost) throw new Invalid('Enter both addresses.');
          return { controlPlaneHost, gatewayPublicHost };
        }, 'Web addresses saved')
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
        finding={chat.length === 0 ? 'Chat off' : chat.join(' & ')}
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
            { label: 'Email', value: email === undefined ? 'Unknown' : email === 'none' ? 'Not set up' : 'Set up' },
            { label: 'People to tell', value: settings.alertEmailRecipients.length },
          ]}
        />
      </Card>
      <Card
        span={4}
        icon={ShieldCheck}
        title="Records"
        action={
          <Link to={{ page: 'settings', view: 'data' }} aria-label="View Records" className="ledger-btn-secondary ledger-btn-sm">
            View
          </Link>
        }
      >
        <FactList
          className="-my-2"
          items={[
            { label: 'Kept for', value: `${capabilities.deployedPromptAuditRetentionDays ?? settings.promptAuditRetentionDays} days` },
            { label: 'Sources', value: `${sources.filter((s) => s.setUp).length} of ${sources.length} set up` },
          ]}
        />
      </Card>
      <AddressesCard />
      {canEdit ? <SetupGuideCard /> : null}
      {canEdit ? <ConfigurationFileCard onImported={onImported} /> : null}
    </Grid>
  );
}
