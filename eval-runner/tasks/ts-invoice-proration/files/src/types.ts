export interface Period {
  start: Date;
  end: Date;
}

export interface LineInput {
  id: string;
  amountCents: number;
  taxExempt?: boolean;
}

export interface InvoiceInput {
  lines: LineInput[];
  discountCents?: number;
  taxBps: number;
}

export interface InvoiceLine {
  id: string;
  amountCents: number;
  discountCents: number;
  netCents: number;
  taxCents: number;
}

export interface Invoice {
  lines: InvoiceLine[];
  netCents: number;
  taxCents: number;
  totalCents: number;
  /** Sum of earlier credit notes, as a positive number. */
  creditedCents: number;
}

export interface CreditNoteLine {
  id: string;
  netCents: number;
  taxCents: number;
}

export interface CreditNote {
  lines: CreditNoteLine[];
  totalCents: number;
}
