# Pay rules for hourly staff

We agreed these rules with the staff council. Pay slips, the export for accounting and the planning
screen follow them.

All times are wall clock times at the site, in whole minutes. Nothing special happens when the clocks
change. A shift is shorter than 24 hours, and two shifts of one person never overlap.

## 1. Clock-in and clock-out

- Both are rounded to the nearest quarter of an hour: 22:07 becomes 22:00, 22:08 becomes 22:15.
- From here on the rounded times count. They decide how long a shift is, and the day, the week and the
  pay period it starts in.
- The punched times stay on the shift as they are. Staff can see them in the portal.

## 2. Breaks

- Breaks are unpaid. What is left of the rounded shift is its worked time.
- Terminals send a break as clock times without a date, such as 00:30. This means the first moment at
  or after the punched clock-in when it is 00:30.
- Breaks are not rounded. Only the part of a break inside the rounded shift counts, and time that lies
  in two breaks counts once.
- Old terminals only send the length of all breaks (`break_minutes`). These minutes come off the end:
  the last worked minutes of the shift are not paid (never below zero).
- Some people clock out for their break. When less than an hour lies between a rounded clock-out and
  the same person's next rounded clock-in, the two shifts belong together (also across a pay period
  border, and a third within less than an hour of the second joins the same group, and so on). The gap
  between them counts as a break too.
- After timed breaks and `break_minutes` are removed, only a continuous stretch of unpaid time of at
  least 15 minutes inside the shift (or, for shifts that belong together, between the group's first
  rounded clock-in and last rounded clock-out) counts toward the required break. Shorter breaks remain
  unpaid; breaks that touch or overlap — including gaps between grouped shifts and minutes taken off by
  `break_minutes` — form one stretch.
- Whoever still has more than 6 hours of worked time needs 30 minutes of qualifying break; if more than
  9 hours are still left after that check, they need 45 minutes in total. Apply the 6-hour check first,
  then the 9-hour check: if qualifying breaks are shorter, take the missing minutes off the last worked
  minutes, without dropping below that limit (6 hours, then 9 hours). Minutes removed in the 6-hour
  check count as qualifying break for the 9-hour check, even when fewer than 15. Shifts that belong
  together count as one here.

## 3. Weeks, overtime and rest

- A week starts on Monday at 00:00. A worked minute counts in the week in which it was worked, so a
  shift over Sunday midnight counts in two weeks.
- The minutes of a week count in the order in which they were worked. Once the weekly hours of the
  contract (`weekly_minutes`) are used up, every further minute of that week is weekly overtime.
- All shifts of a week count here, also those that are paid on another slip.
- Between a shift (or a group of shifts that belong together) and the next, the required rest is 11
  hours plus any unpaid rest shortfall from the gap before the previous group. Any worked minute of the
  group before that required rest has elapsed (counting from the previous group's last rounded
  clock-out) is also overtime, even before `weekly_minutes` is used up. Measuring the gap from the
  previous group's last rounded clock-out to this group's first rounded clock-in, the shortfall left
  after it is the required rest minus that gap (or 0 if the gap is at least as long as the required
  rest).
- A calendar day counts as worked if the person has at least one worked minute on that day (after
  rounding and all breaks, including required-break deductions). When a person works on 7 or more
  calendar days in a row (across all shifts in `shifts`, ignoring week and pay-period borders), every
  worked minute on the 7th and every further consecutive day is also overtime, even before
  `weekly_minutes` is used up.
- Overtime minutes caused by short rest or by a 7th or later consecutive worked day still count toward
  `weekly_minutes`, and they do not count toward the 5 hours of weekly overtime below unless they are
  already past `weekly_minutes`.

## 4. Night

- Night is from 22:00 to 06:00.
- A shift earns the night supplement only if at least 2 hours of it were worked at night. All its
  worked night minutes count for these 2 hours, whatever week they are in, and also if they are paid
  as overtime. Shifts that belong together count as one here, too.

## 5. Supplements

- The hourly rate of a shift is the one valid on the day the shift starts. It holds for the whole
  shift, even when the shift crosses midnight or belongs to a group with an earlier shift. If two
  `Rate` entries have the same `valid_from` date, the later one in `rates` counts.
- Every worked minute earns its shift's hourly rate as base pay. Night and overtime minutes earn a
  supplement on top.
- The night supplement is `night_percent` of the shift's hourly rate.
- For weekly overtime (minutes past `weekly_minutes`, even if they also fall inside a short rest or on
  a 7th or later consecutive day), the supplement is a percentage of the exact weighted-average hourly
  rate of all worked minutes in that week — each minute weighted by its own shift's hourly rate,
  including minutes of shifts that started in the previous week or another pay period. Do not round
  this average before computing line amounts. The first 5 hours of weekly overtime in a week earn
  `overtime_percent`; every further minute of weekly overtime in that week earns twice
  `overtime_percent`, even if earlier overtime minutes were paid as night instead.
- Minutes that are overtime only because of a short rest or a 7th or later consecutive worked day
  (still within `weekly_minutes`) earn `overtime_percent` of their own shift's hourly rate.
- No minute earns two supplements. A minute that qualifies for both night and overtime earns whichever
  of the two supplements pays the higher exact amount for that minute. If both pay the same exact
  amount, it is paid as overtime.
- On a line, `night_minutes` and `overtime_minutes` are the minutes that earned this supplement. All
  minutes paid as overtime count in `overtime_minutes`, and their pay goes into `overtime_cents`.

## 6. Slips

- Every employee gets a slip for every pay period, also without a shift.
- A shift is paid in full on the slip of the pay period it starts in. It always has one line there, even
  when it belongs to a group with another shift or when no worked time is left. The line shows the
  rounded start.
- Lines are in the order of clock-in.

## 7. Cents

- A line has three amounts in whole cents: base pay, night supplement and overtime supplement.
- Each of the three is rounded over the slip as a running total, so that no cent is lost or gained: add
  up the exact amounts from the first line to this one, round to the nearest cent, with half a cent
  going up, and take off what the lines before it got.
- After rounding the three columns, compare their sum with the exact total of all three across the slip
  rounded to the nearest cent (half up). If they differ by `+1` cent, add `1` cent to the column with
  the largest signed remainder (exact column total minus rounded column total; ties go to `base`, then
  `night`, then `overtime`) on the last line whose exact amount in that column is greater than zero. If
  they differ by `-1` cent, subtract `1` cent from the column with the smallest signed remainder (ties
  go to `overtime`, then `night`, then `base`) on the last line whose rounded amount in that column is
  greater than zero.

## 8. Corrections

- HR corrects shifts later: they change the `Shift` object, add a forgotten shift, or take a wrong one
  out of the list. A raise can also be entered late, or fixed by appending another `Rate` for the same
  date.
- A slip that was paid never changes. The next slip pays the difference as `correction_cents`. It can be
  negative.
- This is what all earlier pay periods with a slip in `paid` should have paid, going by the shifts and
  rates we have now, minus what those slips did pay, corrections included. If `paid` holds more than
  one slip for the same earlier pay period (for example, an advance slip and a regular slip), that
  period's owed amount is counted once while all of its slips are counted in what was paid.
- A negative correction may take back at most a quarter of the new slip's line total, rounded down to
  whole cents (so a slip with `0.00` in lines takes back nothing). Whatever is left over stays in the
  balance for later slips. Positive corrections are always paid in full.
- Only slips in `paid` for that employee that ended before the new pay period are counted. The payroll
  office runs a month several times before it pays.

## 9. Export for accounting

- `export_csv` writes a row for each line, a row for the correction if it is not 0, and a row for the
  total of the slip.
- Amounts have a point and two decimals, for example `1250.00` and `-0.40`.

## 10. Planning screen

- `planned_nights` shows how many minutes between 22:00 and 06:00 are planned for each person, so that
  nights are shared fairly. It takes the planned times as they are: nothing is rounded or taken off,
  and short nights count too.
