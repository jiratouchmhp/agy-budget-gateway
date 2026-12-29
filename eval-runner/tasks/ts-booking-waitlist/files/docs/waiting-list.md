# Waiting list

Popular classes are full within a day, and places that a member gives back often stay empty. With a
waiting list, the next member hears about the place and gets some time to take it. We agreed on these
rules with the studio managers.

## Functions

They belong to the object that `createBookings` returns.

- `joinWaitlist(classId, memberId, places = 1)` puts a member at the end of the list and returns the
  entry. `places` is 1 to 4, as in `book`. This also works while places are free. The member may then
  get an offer at once.
- `acceptOffer(entryId, places?)` turns an open offer into a booking and returns the booking.
- `leaveWaitlist(entryId)` takes a member off the list, with or without an open offer. It does nothing
  when the entry does not exist or the member is not on the list any more.
- `changePlaces(bookingId, places)` changes the number of places on an active booking and returns the
  booking. `places` must be a whole number from 1 to 4 (otherwise `RangeError`). An unknown booking is
  `NotFoundError`. It throws `ClassClosedError` when the booking is cancelled, the class was called off,
  or the class has already started. A legacy booking without `places` counts as having 1 place.
  - When `places` is unchanged, nothing changes (no fee and no pass-overs).
  - When `places` increases, the extra places count as a direct booking at the end of the list (rule 5):
    throw `ClassFullError` when the extra places do not fit or free places are kept; otherwise pass over
    waiting entries and increase `booking.places`. Increasing a booking does not lower late fees.
  - When `places` decreases, lower `booking.places`. If the class starts in less than 12 hours, add the
    late fee for the dropped places to `booking.feeCents` (rule 12).
- `waitlist(classId)` returns the saved list from front to back at the current `clock()` time, leaving
  out any offer that has reached `offerEndsAt`, and returns `[]` once the list has closed. It does not
  change the saved data, write to the store, send messages, or turn `waiting` entries into `offered`
  entries.
- `tick()` brings every class up to date. The server calls it once a minute.

An entry has `id`, `classId`, `memberId`, `places`, `status` (`waiting` or `offered`) and `offerEndsAt`
(a time, or `null` without an offer). As today, callers get copies. A returned entry or booking shows
the state after the last step of the call.

A member can be on the list of a class only once, and not while they have a booking for it.
`joinWaitlist` then throws `AlreadyWaitingError` or `AlreadyBookedError`, and `book` throws
`AlreadyWaitingError` for a member on the list. `acceptOffer` throws `NoOfferError` when the entry has
no open offer, including when the entry is not on the list any more or does not exist. `src/index.ts`
exports the new errors.

## Who gets an offer

1. Bookings and open offers take up places. What is left of the capacity is free. When there are more
   bookings than the capacity allows, nothing is free.
2. Free places are offered from the front of the list. Whoever needs no more places than are still
   free gets an offer for all of them. Whoever needs more keeps the position and waits on.
3. Groups would wait forever this way, so a waiting entry can be passed over three times at most. Each
   offer to somebody behind it counts once, also when several go out together. After the third time
   the free places are kept: nobody behind it gets one until there are enough for this entry, or until
   it has left the list.
4. This does not hold for an entry that needs more places than the whole class has. It never holds up
   the others, and it is not counted as passed over while the class is too small for it (neither by
   offers behind it nor by direct bookings). Any pass-overs it already had from when it could fit are
   kept, so if the class later grows to fit it again, it holds up the others right away when it has
   already been passed over three or more times.
5. A direct booking counts as somebody at the end of the list. It passes over everybody who is waiting
   (except entries excluded by rules 4 and 13), and `book` throws `ClassFullError` when the free places
   are too few or are kept.
6. The website shows `freePlaces`. It is `0` when the class was called off or has started. Otherwise it
   is the exact number of places that a member who is not on the list can book right now at the current
   `clock()` time: it takes into account steps 1 and 2 for this class at that time (including expired
   offers, a closed list, offers that would go out, and places that would be kept), without changing
   the saved data, writing to the store, or sending messages.

## Offers

7. An offer lasts four hours of daytime from the moment it is made, counting only between `08:00` and
   `22:00` UTC each day. Overnight hours from `22:00` to `08:00` UTC pause the offer clock, so an offer
   made during the night starts counting at `08:00` UTC, and an offer whose four hours finish right at
   `22:00` UTC ends at `22:00` UTC rather than the next morning. An offer still always ends no later
   than when the list closes in real time (rule 10), even if the list closes overnight.
8. An offer is over as soon as the clock reaches `offerEndsAt`, whether or not `tick` has run. The
   member is then off the list. When another class checks whether that member already holds an open
   offer (rule 13), such an expired offer no longer counts as open, even before `tick` runs; checking
   it does not change that other class or send `offer_ended` for it.
9. `acceptOffer` takes all places of the offer, or only as many as `places` says. The others are free
   again, and the member leaves the list either way. A number below 1 or above the offer is a
   `RangeError`, and the offer stays open.
10. The list closes two hours before the class starts, or at once when the studio calls off the class.
    Everybody who is still on it is taken off and told. From then on `joinWaitlist` throws
    `ListClosedError`, nobody gets an offer, and free places go to whoever books first.
11. `setCapacity` never cancels a booking. When a class gets smaller, the open offers are checked in the
    order in which they were made, and those from the same moment in the order of the list. An offer
    stays when its places fit next to the bookings and the offers that stay before it. Otherwise it is
    taken back, and the member waits again at the same position, keeping the pass-over count they had
    before receiving the offer. Its earlier offer time is cleared, so if they later get a new offer,
    that new offer counts as having been made at the later time.

## Late cancellations

12. Cancelling or shrinking a booking less than 12 hours before the class costs the late fee for each
    dropped place. Each such late shrink or late cancellation adds its fee to `booking.feeCents`
    (instead of replacing an earlier fee on that booking) and records a late-fee event for those dropped
    places. When `cancel` runs after an earlier late shrink, the `cancelled` message carries the
    booking's new total `feeCents`.

    When the list fills places, we only waive late fees once the class's other empty places are filled
    too. After an accepted booking is added, let `empty` be the unbooked places left (`capacity` minus
    active bookings, ignoring open offers, minimum `0`) and `unpaid` be the total number of
    late-dropped places in this class whose fee has not yet been waived (across all bookings, active or
    cancelled, and across all members including the member who just accepted). Lower the fees of
    `unpaid - empty` places (at least `0`, and at most the number of places just accepted), by the fee
    for one place each, across the earliest unpaid late-fee events first. When two events happened at
    the same time, the one recorded first goes first (and this order survives a restart); a cancelled
    booking from an older data file without recorded events counts as one event at `cancelledAt`, ahead
    of newer events at the same time, following `bookings` order for ties. A member's own accepted
    places never lower their own late fee: skip events belonging to their own bookings and use the
    remaining reduction on the next earliest unpaid event by someone else. Send one `fee_lowered`
    message per booking whose `feeCents` went down (with its final new `feeCents`), ordered by the
    earliest event of that booking that was lowered in this call.

    When the studio calls off a class, every remaining unpaid late fee on that class — including any
    earlier late-shrink fee on a booking that was just cancelled — is set to `0`, and one `fee_lowered`
    message (with `feeCents` of `0`) goes out per booking whose fee was above `0`, ordered by each
    booking's earliest remaining unpaid late-fee event.

## Across classes

Members often join the waiting list of several classes and take the first one that opens up, so we keep
one person from tying up places across the whole studio at once or being booked into two rooms at the
same time.

13. A member can hold at most one open offer at a time across all classes. They may still join the
    waiting list of other classes (starting as `waiting` even when places are free) and `book` other
    non-overlapping classes directly when they are not booked or waiting there. When offering places,
    skip a waiting entry whose member already holds an open offer in another class. It keeps its
    position, is not counted as passed over while that other offer is open (neither by offers behind it
    nor by direct bookings), and does not hold up the list or direct bookings, even if it was already
    passed over three or more times.
14. Whenever a call changes a member's open-offer status in a class — either they stop holding an open
    offer (it ran out, was accepted, was taken back by `setCapacity`, the member left via
    `leaveWaitlist`, it was removed by rule 15, or the list closed) or they receive a new open offer —
    mark every other open class where that member is currently `waiting`. Also mark any other open class
    from which a waiting-list entry was removed by rule 15. After the current class finishes its steps,
    repeatedly pick the earliest-added open class that is marked, clear its mark, and run step 4
    (offering free places) on it; whenever a member receives a new offer there, mark every other open
    class where that member is currently `waiting` (including the class that started the call, if they
    are `waiting` there). Stop when no marked open class remains. Only step 4 runs on a marked class
    (steps 1 and 2 do not run there, so any expired offers waiting in that class stay and continue to
    hold their places until `tick` or a call for that class).
15. A class runs from `startsAt` until `startsAt + durationMinutes` (`120` minutes when omitted). Two
    classes overlap when their intervals share any time; a class that ends right when another begins
    does not overlap. A member cannot `book` or `joinWaitlist` for a class that overlaps another class
    where they already have an active (`booked`) booking (`AlreadyBookedError`). Whenever a member gets
    a booking via `book` or `acceptOffer` (after all checks succeed), silently remove their entry from
    every other open class that overlaps the booked class when that entry is `waiting` or holds an
    unexpired open offer (leaving expired offers and closed classes untouched for `tick` or a call on
    that class). No message is sent for removing those conflicting entries, and rule 14 applies to the
    removed entries before follow-up offers run.

## Steps

`book`, `cancel`, `changePlaces`, `setCapacity`, `joinWaitlist`, `acceptOffer` and `leaveWaitlist` take
these steps for their class:

1. All offers that have run out end.
2. Free places are offered. When the list has closed, it is emptied instead.
3. The call does its own work.
4. Free places are offered again.

Then the rule 14 follow-up loop runs across marked open classes.

`tick` runs step 1 for every class first (in the order the classes were added), and then step 2 for
every class (in the same order, clearing each class's mark as it is visited and marking other open
classes where any member who just received an offer is `waiting`), and finally runs the rule 14
follow-up loop until no marked open class remains.

`callOff` takes only steps 1 and 3, so that nobody gets an offer for a class that will not happen
(the rule 14 follow-up loop still runs on other classes that are still open). In step 3 of `callOff`,
active bookings are cancelled first without adding a fee (sending `cancelled` with `feeCents` of `0`),
then every remaining unpaid late fee on that class is set to `0` (rule 12), then the class is marked
called off and its waiting list is emptied.

When step 3 ends with an error, the changes of steps 1 and 2 — together with the rule 14 follow-up loop
triggered by status changes from steps 1 and 2 — stay and their messages go out.

## Messages

`booked` and `cancelled` go out as today, and `booked` also after `acceptOffer`. The new ones all have
`to`, `kind` and `classId`. Joining, leaving, changing places, and removing conflicting entries send
nothing by themselves.

| `kind` | Goes to a member | Also has |
| --- | --- | --- |
| `offer` | who gets an offer | `entryId`, `places`, `endsAt` |
| `offer_ended` | whose offer has run out | |
| `offer_withdrawn` | whose offer is taken back | |
| `list_closed` | who is on the list when it closes | |
| `fee_lowered` | who pays less for a late fee | `feeCents`, the new total fee of the booking |

- Messages go out in the order of the steps (followed by any rule 14 follow-up offers, in the order
  those classes are visited), and within a step in the order of the list. In step 3, `booked` and
  `cancelled` come first, then `fee_lowered` (in the order set by rule 12) or `offer_withdrawn` (in list
  order), then `list_closed` (in list order).
- All steps of a call, including conflicting-entry removals and the rule 14 follow-up loop, are saved
  together before its first message goes out. The screen at the front desk reads the classes again on
  every message and must not show something half done.
- `notify` may call these functions itself, for example to accept an offer for a member who asked us to.
  The messages of such a call go out after the ones that are already waiting.
- When `notify` throws, nothing is undone. The other messages still go out, and the caller gets the
  normal result.
- When saving fails, the call throws, nothing has changed, and no message goes out.

## Data

- The list, late-fee events and their order are part of the data file. A restart of the server changes
  nothing.
- The data files of our studios have no list or late-fee events yet, and some of their bookings are
  older than group bookings. These files must open as they are.
- The evening reminder is for members with a booking, not for those who wait.
