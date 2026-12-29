export interface Person {
  id: string;
  /** Decides on the requests of this person. `null` at the top of the company. */
  manager: string | null;
  /** The most that can be approved in the name of this person per month. */
  limit: number;
}

/** Looks somebody up in the HR system. Managers and limits can change at any time. */
export type People = (id: string) => Person | undefined;

export type Verdict = 'approved' | 'rejected';

export interface Decision {
  /** The person who decided. */
  by: string;
  /** The approver whose turn it was. The same person, unless a stand-in decided. */
  for: string;
  verdict: Verdict;
  /** ISO time in UTC. */
  at: string;
  /** Set when the amount was changed after this decision. */
  void?: boolean;
  /** Set when nobody was asked, because an earlier yes of this person counts here as well. */
  counted?: boolean;
  /** IDs of budgeted stand-in entries in the chain used when this decision was recorded. */
  via?: number[];
}

export interface Request {
  id: number;
  title: string;
  requester: string;
  amount: number;
  status: 'waiting' | 'approved' | 'rejected';
  /** The approver whose turn it is, never a stand-in. `null` when the request is closed. */
  waitingFor: string | null;
  /** Since when it waits for this approver, as ISO time in UTC. */
  waitingSince: string;
  /** Oldest first. */
  decisions: Decision[];
}

export interface StandInInput {
  person: string;
  standIn: string | null;
  from: string;
  to: string;
  upTo?: number;
  budget?: number;
}

/** `standIn` decides for `person` from one day to another, both included. `null` pauses delegation. */
export interface StandIn extends StandInInput {
  id: number;
  /** When `nameStandIn` created this entry, as ISO time in UTC. */
  createdAt?: string;
  /** When `cancelStandIn` ended this entry, as ISO time in UTC. */
  cancelledAt?: string;
}

export interface BudgetEvent {
  entryId: number;
  delta: number;
  /** ISO time in UTC. */
  at: string;
}

/** The content of the data file. */
export interface Data {
  nextId: number;
  requests: Request[];
  nextStandInId: number;
  /** In the order in which they were made. */
  standIns: StandIn[];
  /** Charges (+amount) and refunds (-amount) applied to budgeted stand-in entries. */
  budgetEvents: BudgetEvent[];
}
