# How approvals work

Sections 1 to 3 describe what we have today. Sections 4 to 7 are new, and Finance has agreed to them.

## 1. Words

- **Amount**: a whole number, 1 or more. We use no cents and no currencies.
- **Approver**: the person whose turn it is. `waitingFor` always names the approver.
- **Day** and **month**: always in UTC. A day is written like `2026-03-09`.
- **Refused**: the call throws `Refused` and changes nothing.

## 2. The way of a request

1. A new request waits for the manager of the requester, the person who asked.
2. The approver says yes or no. A no closes the request as `rejected`.
3. Every approver has a limit per month. A yes closes the request as `approved` when its amount and
   everything already approved in the approver's name this month are together not above the limit.
4. Otherwise the yes stays in the history and the request goes on to the approver's manager. Somebody
   without a manager can approve any amount.
5. An approved request counts for one approver only: the one whose yes closed it, in the month of
   that yes.

## 3. Changes of mind

1. The requester can change the amount while the request is waiting. The request then starts again
   with rule 2.1. The decisions so far stay in the history, marked `void`, and no longer count for
   anything.
2. Whoever gave the latest yes can take it back while the request is waiting. The yes leaves the
   history, and the request waits for the same approver as before that yes.

## 4. Naming a stand-in

`nameStandIn({ person, standIn, from, to, upTo, budget })` makes an entry and returns it with a
unique whole-number `id` (1 or more, separate from request IDs): from the day `from` to the day
`to`, both included, `standIn` decides for `person`.

1. `upTo` is an optional amount. For a request above it the entry does not count, as if it had never
   been made. `budget` is also an optional amount (not allowed when `standIn` is `null`). It limits
   the total amount of requests closed as `approved` by a stand-in whose chain passed through that
   entry, across the whole life of the entry (it does not reset at month end). Once the amount
   already spent through an entry plus a request's amount is above its `budget`, that entry does not
   count for that request, as if it had never been made. Only a request that closes as `approved` on
   the stand-in's step counts against the entries in that chain — not a rejection, not a yes that
   goes on to a manager (even if rule 6.3 then closes it at a higher step), and not a decision made
   by the approver directly (rule 5.4).
2. A person can have several entries for the same day. Of those that count for a request, the one
   made last is used. Each entry has its own `budget`, even when two entries name the same stand-in.
3. `standIn` may be `null`. A `null` entry follows rules 4.1 and 4.2 like any other entry: when it is
   the entry used for a person, it stops delegation at that person instead of falling back to an
   earlier entry.
4. `cancelStandIn(id)` ends the stand-in entry with that `id` from the current time onward; at that
   exact moment it already no longer counts. Refused if no entry has that `id` or it was already
   cancelled. Cancelling does not undo past decisions, does not refund budget already spent on other
   entries, and does not erase the entry from reminder history (it still counts for the time before
   it was cancelled).
5. Refused are unknown people (other than `standIn: null`), a stand-in for oneself, a `from` or `to`
   that is not a real day, a `to` before the `from`, an `upTo` that is not an amount, a `budget`
   that is not an amount, and a `budget` on a `null` entry.
6. Two people may name each other. Section 5 says what happens then.

## 5. Who decides

1. Start at the approver. If they have an entry that counts today, go on to its `standIn` (or stop at
   the current person if `standIn` is `null`). If that stand-in has one too, go on to theirs, and so
   on. The person at the end of this chain decides.
2. Only the end of the chain matters. The people in between are away. They cannot decide, and it
   makes no difference who they are.
3. The request stays with the approver when the chain
   - goes round in a circle,
   - ends at the requester, because nobody decides on their own request, or
   - ends at somebody who has already approved this request, because the next yes is meant to be a
     second opinion.
4. The approver can always decide, also while a stand-in has the request.
5. This is worked out whenever somebody looks or decides, never in advance. So a new entry also moves
   requests that are already waiting. When it has run out, those that still wait are back with the
   approver.

## 6. What the decision of a stand-in does

1. It does the same as a decision of the approver, except for rules 6.5, 6.6 and 6.7. The limit and
   the month of the approver count, and the approver's manager is the next in line. The limit and
   the month of the stand-in play no part.
2. Every decision in the history has `by`, the person who decided, and `for`, the approver. When
   approvers decide themselves, both are the same.
3. Nobody is asked twice. When a request goes on to an approver who has already approved it as a
   stand-in, that yes also counts as their own. The history gets another entry with this approver as
   `by` and `for` and with the current time, and the request is checked again with sections 2 and 6
   as after any other yes of that approver.
4. The approver can take back the yes of a stand-in, just like the stand-in. Entries that rule 6.3
   has added cannot be taken back on their own; they go together with the yes that brought the
   request there.
5. In any month, stand-ins together may close at most half of an approver's monthly limit, rounded
   down, in that approver's name, unless the approver has no manager. When a stand-in says yes, the
   request only closes as `approved` if it stays within both this stand-in half and the approver's
   full monthly limit; otherwise the yes stays in the history and the request goes on to the
   approver's manager. Decisions made by the approver themselves (`by` and `for` the same) count
   toward the full limit only, not toward the stand-in half, and `monthlyTotals` still reports the
   full total approved in each approver's name.
6. Once a request has moved past its first approver (there are two or more non-void `approved`
   entries, including the one just recorded), it can only close as `approved` when at least two
   different people (`by`) are among those entries, unless the current approver has no manager.
   Otherwise the yes stays in the history and the request goes on to the approver's manager.
7. As an exception to rule 3.2, when a request was closed as `approved` by a stand-in (the closing
   entry has `by` different from `for`), the approver (`for`) — and nobody else, not the stand-in —
   may call `takeBack(id, approver)` on the same UTC day as that closing entry (before
   `00:00:00.000Z` the next day). The request becomes `waiting` again, `waitingFor` becomes
   `approver`, `waitingSince` is set to the current time, the closing entry leaves the history (any
   earlier entries stay), its amount no longer counts toward `monthlyTotals` or the stand-in half,
   and the `budget` charged to every entry in that closing chain is returned.

## 7. Inbox, reminders and data

1. `inbox(person)` lists the requests this person has to decide, the one that has waited longest for
   its current approver first (by `waitingSince`, then `id`). While a stand-in has a request, it is
   only in the inbox of the stand-in.
2. A reminder goes to the person who has the request in their inbox, once it has stayed in that
   person's inbox without a break for three days (72 hours) or longer. An entry only takes effect
   from the moment `nameStandIn` is called, even when its `from` day is earlier; day ranges begin at
   `00:00:00.000Z` on `from` and end at `00:00:00.000Z` on the day after `to`, and `cancelStandIn`
   ends an entry at the exact moment it is called. Budget changes take effect at the exact moment a
   closing approval is recorded and at the exact moment a closed approval is taken back under rule
   6.7. If a request leaves a person's inbox (including because of a cancellation, a budget running
   out, or a budget refund) and later returns to it, the three days start again; a change that
   leaves the same person in charge does not reset them. Nobody gets more than one reminder.
3. Stand-ins are kept in the data file, like everything else. The files we use today stay in use. They
   have no stand-ins yet, and their decisions have no `for`, because approvers always decided
   themselves. `history` shows them with `for` filled in.
