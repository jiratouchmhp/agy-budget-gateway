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
  /** The approver whose turn it was. */
  for?: string;
  verdict: Verdict;
  /** ISO time in UTC. */
  at: string;
  /** Set when the amount was changed after this decision. */
  void?: boolean;
}

export interface Request {
  id: number;
  title: string;
  requester: string;
  amount: number;
  status: 'waiting' | 'approved' | 'rejected';
  /** The approver whose turn it is. `null` when the request is closed. */
  waitingFor: string | null;
  /** Since when it waits for this approver, as ISO time in UTC. */
  waitingSince: string;
  /** Oldest first. */
  decisions: Decision[];
}

export interface NameStandInOptions {
  person: string;
  standIn: string | null;
  from: string;
  to: string;
  upTo?: number;
  budget?: number;
}

export interface StandIn {
  id: number;
  person: string;
  standIn: string | null;
  from: string;
  to: string;
  upTo?: number;
  budget?: number;
  /** ISO time in UTC when this entry was created. */
  createdAt: string;
  /** ISO time in UTC when this entry was cancelled, if cancelled. */
  cancelledAt?: string;
}

export interface BudgetEvent {
  requestId: number;
  standInId: number;
  /** Positive when charged on closing approval, negative when returned on takeBack. */
  delta: number;
  /** ISO time in UTC. */
  at: string;
}

/** The content of the data file. */
export interface Data {
  nextId: number;
  requests: Request[];
  nextStandInId?: number;
  standIns?: StandIn[];
  budgetEvents?: BudgetEvent[];
}
