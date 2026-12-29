/** A UTC day, such as 2026-04-30. */
export type Day = string;
/** A UTC month, such as 2026-04. */
export type Month = string;

export interface Tier {
  /** Number of the last unit in this tier. Null in the last tier, which has no end. */
  upTo: number | null;
  centsPer1000: number;
}

export interface Meter {
  name: string;
  tiers: Tier[];
  /** Free units added to the contract's monthly pool for each active seat. */
  includedPerSeat?: number;
  /** How many following calendar months unused included units stay available. */
  rolloverMonths?: number;
  /** New price tiers taking effect from `from` (included) onward. */
  priceChanges?: { from: Day; tiers: Tier[] }[];
  /** Maximum charge for this meter in a month, in whole cents. */
  capCents?: number;
  /** False when this meter does not count toward the monthly minimum. */
  countsTowardMinimum?: boolean;
  /** In basis points, 1900 is 19%. */
  taxBps?: number;
}

export interface Seat {
  id: string;
  from: Day;
  /** Last day. Missing as long as the seat is in use. */
  to?: Day;
}

export interface Contract {
  id: string;
  customerId: string;
  seats: Seat[];
  meters: Meter[];
  seatMinimumCents: number;
  /** Maximum total usage charges for a month before top-ups, credits and tax. */
  capCents?: number;
  taxBps: number;
}

export interface UsageRecord {
  id: string;
  contractId: string;
  seatId: string;
  /** Name of the meter. */
  meter: string;
  units: number;
  /** Time with the offset of the data centre, such as 2026-04-30T21:15:00-05:00. */
  at: string;
}

export interface Credit {
  /** Unique within a customer; two customers may have the same id. */
  id: string;
  customerId: string;
  remainingCents: number;
  /** First day the credit can pay for. Missing when there is no start limit. */
  firstDay?: Day;
  /** Null when the credit never runs out. */
  lastDay: Day | null;
  /** Maximum total cents this credit can pay across a customer's invoices for one month. */
  monthlyCapCents?: number;
}

export interface InvoiceLine {
  seatId: string;
  /** Name of the meter, or `minimum` for a top-up. */
  item: string;
  units: number;
  amountCents: number;
  /** The part of the amount that credits paid. */
  creditCents: number;
  /** Amount minus credits. */
  netCents: number;
  taxCents: number;
}

export interface Invoice {
  contractId: string;
  month: Month;
  lines: InvoiceLine[];
  /** Credits that paid for something, in the order in which they were used. */
  creditsUsed: { creditId: string; cents: number }[];
  /** The usage records that are on this invoice. */
  recordIds: string[];
  netCents: number;
  taxCents: number;
  totalCents: number;
  /** True when Finance voided this invoice and kept it only for audit history. */
  voided?: boolean;
}

/** All data of the billing service. */
export interface Books {
  contracts: Contract[];
  /** In the order in which we received them. */
  usage: UsageRecord[];
  credits: Credit[];
  invoices: Invoice[];
}

export interface CloseResult {
  /** The invoices of the month, in the order of the contracts. */
  invoices: Invoice[];
  failed: { contractId: string; reason: string }[];
}
