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
  /** What the member pays for cancelling late. */
  feeCents?: number;
}

export type WaitlistStatus = 'waiting' | 'offered';

export interface WaitlistEntry {
  id: string;
  classId: string;
  memberId: string;
  places: number;
  status: WaitlistStatus;
  offerEndsAt: number | null;
}

export interface StoredWaitlistEntry extends WaitlistEntry {
  passOvers?: number;
  offeredAt?: number | null;
}

export interface LateFeeEvent {
  classId: string;
  bookingId: string;
  memberId: string;
  at: number;
  places: number;
  seq: number;
  legacy?: boolean;
}

export type MessageKind =
  | 'booked'
  | 'cancelled'
  | 'reminder'
  | 'offer'
  | 'offer_ended'
  | 'offer_withdrawn'
  | 'list_closed'
  | 'fee_lowered';

export interface Message {
  to: string;
  kind: MessageKind;
  classId: string;
  places?: number;
  feeCents?: number;
  entryId?: string;
  endsAt?: number;
}

/** Everything in the data file of a studio. */
export interface Data {
  lastId: number;
  classes: StudioClass[];
  bookings: Booking[];
  waitlist?: StoredWaitlistEntry[];
  lateFeeEvents?: LateFeeEvent[];
}
