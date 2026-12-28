# Billing rules

All amounts are whole cents. Tax rates are in basis points (1900 = 19%).

## 1. Rounding

Round to the nearest cent. Exactly half a cent rounds away from zero, so 2.5 becomes 3 and
-2.5 becomes -3.

## 2. Splitting an amount

We split an amount over several lines by weight, for example a discount over invoice lines.

- Each line first gets its exact share cut to whole cents, toward zero.
- The cents left over go out one at a time to the lines that lost the largest fraction. When
  two lines lost exactly the same fraction, the earlier line goes first.
- The shares always add up to the amount.
- A line with weight 0 never gets anything, unless every weight is 0. Then all lines count
  equally.
- A negative amount is split like the positive one, with the signs turned around.

## 3. Days

A period includes its start and excludes its end. We count calendar days in UTC. The time of
day does not matter: a change at 23:59 UTC counts from the start of that day.

## 4. Seat changes

A change is charged for the days from the change to the end of the period:
price x seats x remaining days / days in the period, rounded once at the end. A change on or
before the first day costs the full price. A change on or after the end costs nothing.
Removing seats gives a negative charge by the same formula.

## 5. Invoices

- A discount is split over the lines by their amount. Adjustment lines, which have a negative
  amount, take no part in the split.
- A discount can never be larger than the sum of the lines that take part. A larger one is cut
  to that sum.
- Tax is worked out for each line on its amount after discount, and rounded for each line. The
  tax on the invoice is the sum of the line taxes.
- Tax-exempt lines take part in the discount but carry no tax.

## 6. Credit notes

- The credited amount includes tax. It is split over the invoice lines by their total (net plus
  tax). Adjustment lines take no part.
- Within a line, its share is split between net and tax by the line's net and tax.
- All amounts on a credit note are negative.
- All credit notes together can never exceed the invoice total. `creditedCents` on the invoice
  holds what was credited before.
