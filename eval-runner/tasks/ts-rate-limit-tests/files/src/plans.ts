export const PLANS = {
  free: { limit: 60, windowMs: 60_000 },
  team: { limit: 600, windowMs: 60_000 },
  scale: { limit: 6000, windowMs: 60_000 },
} as const;

export type PlanName = keyof typeof PLANS;
