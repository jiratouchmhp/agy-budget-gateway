export async function fetchDailyRates(day: string): Promise<Record<string, number>> {
  const response = await fetch(`https://rates.example.invalid/daily?date=${encodeURIComponent(day)}&base=EUR`);
  if (!response.ok) throw new Error(`Failed to fetch exchange rates: ${response.status}`);
  const payload = (await response.json()) as { rates: Record<string, number> };
  return payload.rates;
}
