export type Currency = 'EUR' | 'USD' | 'GBP';

export type SaleStatus = 'paid' | 'pending' | 'cancelled';

export interface CurrencyMeta {
  code: Currency;
  symbol: string;
  minorUnits: number;
}

export interface ReportFilter {
  from: string;
  to: string;
  region?: string;
  currency?: 'EUR';
}

export interface SalesReportRow {
  region: string;
  currency: Currency;
  saleCount: number;
  grossMinor: number;
  refundMinor: number;
  netMinor: number;
}

export interface SalesReport {
  from: string;
  to: string;
  rows: SalesReportRow[];
}
