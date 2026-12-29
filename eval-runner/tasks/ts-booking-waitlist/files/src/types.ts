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

export interface Message {
  to: string;
  kind: 'booked' | 'cancelled' | 'reminder';
  classId: string;
  places?: number;
  feeCents?: number;
}

/** Everything in the data file of a studio. */
export interface Data {
  lastId: number;
  classes: StudioClass[];
  bookings: Booking[];
}
