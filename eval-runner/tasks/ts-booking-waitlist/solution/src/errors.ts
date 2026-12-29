export class NotFoundError extends Error {}

/** The class has started or was called off. */
export class ClassClosedError extends Error {}

export class ClassFullError extends Error {}

export class AlreadyBookedError extends Error {}

export class AlreadyWaitingError extends Error {}

/** The entry has no offer that is still open. */
export class NoOfferError extends Error {}

/** The waiting list does not take new members any more. */
export class ListClosedError extends Error {}
