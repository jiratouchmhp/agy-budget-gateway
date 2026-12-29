export interface StudioClass {
  id: string;
  title: string;
  startsAt: number;
  /** Length of the class in minutes. Defaults to 120 when omitted. */
  durationMinutes?: number;
  /** Places in the class. */
  capacity: number;
  calledOff?: boolean;
}

export interface Booking {
  id: string;
  classId: string;
  memberId: string;
  /** Missing in bookings from before we took groups. Those are for one place. */
  places?: number;
  status: 'booked' | 'cancelled';
  bookedAt: number;
  cancelledAt?: number;
  /** What the member pays for cancelling or shrinking late. */
  feeCents?: number;
}

export interface WaitlistEntry {
  id: string;
  classId: string;
  memberId: string;
  places: number;
  status: 'waiting' | 'offered';
  offerEndsAt: number | null;
}

/** An entry in the data file. */
export interface StoredEntry extends WaitlistEntry {
  offeredAt: number | null;
  /** How often somebody behind this entry got places while it was waiting and eligible. */
  passedOver: number;
}

/** One late-shrink or late-cancellation event whose fee has not yet been fully waived. */
export interface FeeLot {
  bookingId: string;
  classId: string;
  memberId: string;
  places: number;
  at: number;
  seq: number;
}

export interface Message {
  to: string;
  kind:
    | 'booked'
    | 'cancelled'
    | 'reminder'
    | 'offer'
    | 'offer_ended'
    | 'offer_withdrawn'
    | 'list_closed'
    | 'fee_lowered';
  classId: string;
  places?: number;
  feeCents?: number;
  entryId?: string;
  endsAt?: number;
}

/** Everything in the data file of a studio. */
export interface Data {
  lastId: number;
  lastFeeSeq?: number;
  classes: StudioClass[];
  bookings: Booking[];
  /** The lists of all classes. Entries of one class are in the order of its list. */
  waitlist: StoredEntry[];
  /** Unpaid late-fee events across all classes. */
  feeLots: FeeLot[];
}
