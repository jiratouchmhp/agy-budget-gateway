import itertools
import unittest
from datetime import date, datetime

from shiftpay import Employee, Rate, Shift, Slip, export_csv, planned_nights, run_payroll

MARCH = (date(2026, 3, 1), date(2026, 3, 31))
APRIL = (date(2026, 4, 1), date(2026, 4, 30))
MAY = (date(2026, 5, 1), date(2026, 5, 31))
JUNE = (date(2026, 6, 1), date(2026, 6, 30))
JULY = (date(2026, 7, 1), date(2026, 7, 31))
AUGUST = (date(2026, 8, 1), date(2026, 8, 31))
NOON = ("12:00", "12:30")
ids = itertools.count(1)


def shift(start, end, *breaks, break_minutes=0, who="e1"):
    """A shift in 2026, such as shift("03-02 08:00", "03-02 16:30", NOON)."""
    clock_in, clock_out = (datetime.fromisoformat(f"2026-{text}") for text in (start, end))
    return Shift(f"s{next(ids)}", who, clock_in, clock_out, breaks=list(breaks), break_minutes=break_minutes)


def days(*dates, end="16:30"):
    """Day shifts from 08:00 with half an hour of break. They have 8 hours unless `end` says otherwise."""
    return [shift(f"{day} 08:00", f"{day} {end}", NOON) for day in dates]


def person(who="e1", cents=1200, rates=None, weekly_minutes=2400, **percents):
    """40 hours a week by default. 12.00/h is 20 cents a minute, so most tests need no rounding."""
    return Employee(who, weekly_minutes=weekly_minutes, rates=rates or [Rate(date(2026, 1, 1), cents)], **percents)


def run(shifts, period=MARCH, employee=None, paid=()):
    """The slip of one person."""
    [slip] = run_payroll([employee or person()], shifts, *period, paid=list(paid))
    return slip


def minutes(slip):
    """Worked, night and overtime minutes of every line."""
    return [(line.minutes, line.night_minutes, line.overtime_minutes) for line in slip.lines]


def cents_cols(slip):
    """Base, night and overtime cents of every line."""
    return [(line.base_cents, line.night_cents, line.overtime_cents) for line in slip.lines]


def facts(slip):
    """Everything a slip says, as plain values."""
    lines = [
        (line.shift_id, line.start, line.base_cents, line.night_cents, line.overtime_cents, line.total_cents)
        for line in slip.lines
    ]
    return lines, minutes(slip), slip.correction_cents, slip.total_cents, export_csv([slip])


class WorkedTimeRules(unittest.TestCase):
    def test_rounded_start_decides_day_week_and_period(self):
        raised = person(rates=[Rate(date(2026, 1, 1), 1200), Rate(date(2026, 4, 1), 1500)])
        late = shift("03-31 23:53", "04-01 04:08")
        self.assertEqual(minutes(run([late], MARCH, raised)), [])
        [line] = run([late], APRIL, raised).lines
        self.assertEqual((line.start, line.minutes, line.base_cents), (datetime(2026, 4, 1), 255, 255 * 25))
        # Rounded to Monday, so the 40 hours of the week before do not matter.
        week = days("03-02", "03-03", "03-04", "03-05", "03-06")
        slip = run([*week, shift("03-08 23:55", "03-09 04:00")])
        self.assertEqual(minutes(slip)[-1], (240, 240, 0))

    def test_break_times_count_from_the_punched_clock_in(self):
        after_midnight = shift("03-02 22:00", "03-03 04:00", ("01:00", "01:30"))
        over_midnight = shift("03-03 22:00", "03-04 04:00", ("23:45", "00:15"))
        # Begins after the punched clock-in and before the rounded one. 10 minutes are inside.
        at_the_start = shift("03-04 21:53", "03-05 02:00", ("21:55", "22:10"))
        slip = run([after_midnight, over_midnight, at_the_start])
        self.assertEqual(minutes(slip), [(330, 330, 0), (330, 330, 0), (230, 230, 0)])

    def test_breaks_merge_clip_and_need_fifteen_minutes(self):
        shifts = [
            # Overlapping breaks count once; break past rounded end is clipped.
            shift("03-02 08:00", "03-02 13:00", ("10:00", "10:30"), ("10:20", "10:45")),
            shift("03-03 08:00", "03-03 13:05", ("12:50", "13:05")),
            # Two separate 10-minute breaks remain unpaid but neither reaches 15 minutes.
            shift("03-04 08:00", "03-04 16:30", ("10:00", "10:10"), ("11:00", "11:10")),
            # Two overlapping 10-minute breaks merge into one 15-minute qualifying stretch.
            shift("03-05 08:00", "03-05 16:30", ("10:00", "10:10"), ("10:05", "10:15")),
            # 15 minutes punched, only 10 inside the rounded shift: unpaid, not qualifying.
            shift("03-06 07:53", "03-06 16:30", ("07:55", "08:10")),
            # 10 minutes via break_minutes: unpaid, not qualifying.
            shift("03-09 08:00", "03-09 16:30", break_minutes=10),
            # 10-minute break touching a 15-minute group gap forms one 25-minute qualifying stretch.
            shift("03-10 08:00", "03-10 12:00", ("11:50", "12:00")),
            shift("03-10 12:15", "03-10 16:15"),
            # 10 minutes trimmed off the end by break_minutes also merge with the 15-minute gap.
            shift("03-11 08:00", "03-11 12:00", break_minutes=10),
            shift("03-11 12:15", "03-11 16:15"),
            # Non-qualifying breaks still do not push the 6-hour check below 6 hours.
            shift("03-12 08:00", "03-12 14:30", ("12:00", "12:10"), ("13:00", "13:10")),
            # Over 9 hours before 6-hour check, with only a 10-minute non-qualifying break: 545 - 30 = 515.
            shift("03-13 08:00", "03-13 17:15", ("12:00", "12:10")),
        ]
        self.assertEqual(
            [line.minutes for line in run(shifts).lines],
            [255, 290, 460, 480, 470, 470, 230, 235, 230, 235, 360, 515],
        )

    def test_unscheduled_breaks_come_off_the_last_worked_minutes(self):
        self.assertEqual(minutes(run([shift("03-02 18:00", "03-03 01:00", break_minutes=60)])), [(360, 120, 0)])
        # Work ends at 23:45 on Sunday. Nothing spills into the next week, and too little night remains.
        week = days("03-02", "03-03", "03-04", "03-05", "03-06")
        sunday = shift("03-08 18:00", "03-09 00:30", break_minutes=45)
        next_week = [shift("03-09 12:00", "03-09 20:30", ("16:00", "16:30")), *days("03-10", "03-11", "03-12", "03-13")]
        self.assertEqual(minutes(run([*week, sunday, *next_week]))[5:], [(345, 0, 345)] + [(480, 0, 0)] * 5)
        # Missing break skips a timed break at the very end and comes off the work before it.
        slip = run([
            shift("03-02 14:00", "03-02 22:00", ("21:45", "22:00")),
            shift("03-03 17:00", "03-04 01:00", ("00:45", "01:00")),
        ])
        self.assertEqual(minutes(slip), [(450, 0, 0), (450, 150, 0)])

    def test_required_break_at_six_and_nine_hours(self):
        shifts = [
            shift("03-02 08:00", "03-02 14:00"),
            shift("03-03 08:00", "03-03 14:15"),
            shift("03-04 08:00", "03-04 14:45"),
            shift("03-05 08:00", "03-05 16:30"),
            shift("03-09 08:00", "03-09 16:30", ("12:00", "12:20")),
            shift("03-10 08:00", "03-10 14:30", ("12:00", "12:20")),
            shift("03-11 08:00", "03-11 16:30", break_minutes=20),
            # 6-hour check runs first: 555 - 30 = 525 (not clamped to 540).
            shift("03-12 08:00", "03-12 17:15"),
            shift("03-16 08:00", "03-16 17:30"),
            shift("03-17 08:00", "03-17 17:45"),
            shift("03-18 08:00", "03-18 18:00", ("12:00", "12:30")),
            # 10 removed in the 6-hour check count toward the 45 needed at 9 hours (15 more removed).
            shift("03-19 08:00", "03-19 18:00", ("12:00", "12:20")),
            shift("03-23 08:00", "03-23 18:00", ("12:00", "12:45")),
            shift("03-24 08:00", "03-24 17:15", ("12:00", "12:15")),
            # 10-minute non-qualifying break leaves 575; 6h takes 30 -> 545, 9h clamps to 540 (not 530).
            shift("03-25 08:00", "03-25 17:45", ("12:00", "12:10")),
        ]
        worked = [line.minutes for line in run(shifts).lines]
        self.assertEqual(worked, [360, 360, 375, 480, 480, 360, 480, 525, 540, 540, 555, 555, 555, 525, 540])

    def test_split_shifts_share_the_break_rule(self):
        shifts = [
            # 30-minute gap already covers the required break.
            shift("03-02 08:00", "03-02 12:00"),
            shift("03-02 12:30", "03-02 16:30"),
            # 15-minute gap (passed out of order): 15 minutes come off the second shift.
            shift("03-03 12:15", "03-03 16:15"),
            shift("03-03 08:00", "03-03 12:00"),
            # Missing break stops at 6 hours remaining across the group.
            shift("03-04 08:00", "03-04 12:00"),
            shift("03-04 12:15", "03-04 14:30"),
            # Deduction empties the short second shift, which still keeps its line.
            shift("03-05 08:00", "03-05 14:00"),
            shift("03-05 14:15", "03-05 14:30"),
            # Three shifts chained by two 15-minute gaps meet the 30-minute break.
            shift("03-09 08:00", "03-09 10:30"),
            shift("03-09 10:45", "03-09 13:00"),
            shift("03-09 13:15", "03-09 15:00"),
            # 15-minute deduction trims the end of the second shift below 2 night hours.
            shift("03-10 17:00", "03-10 21:45"),
            shift("03-10 22:00", "03-11 00:00"),
            # Timed break inside the first shift adds to the gap.
            shift("03-12 08:00", "03-12 12:00", ("10:00", "10:15")),
            shift("03-12 12:15", "03-12 16:15"),
            # Zero rounded gap: 30-minute deduction empties the second shift and takes 15 off the first.
            shift("03-13 08:00", "03-13 14:34"),
            shift("03-13 14:35", "03-13 14:45"),
            # Split group over 9 hours needs 45 minutes in total: 15 gap + 30 deducted off the end.
            shift("03-16 08:00", "03-16 12:00"),
            shift("03-16 12:15", "03-16 18:00"),
        ]
        self.assertEqual(
            minutes(run(shifts)),
            [
                (240, 0, 0), (240, 0, 0),
                (240, 0, 0), (225, 0, 0),
                (240, 0, 0), (120, 0, 0),
                (360, 0, 0), (0, 0, 0),
                (150, 0, 0), (135, 0, 0), (105, 0, 0),
                (285, 0, 0), (105, 0, 0),
                (225, 0, 0), (240, 0, 0),
                (375, 0, 0), (0, 0, 0),
                (240, 0, 0), (315, 0, 0),
            ],
        )


class OvertimeAndNightRules(unittest.TestCase):
    def test_overtime_order_and_sunday_midnight(self):
        monday, tuesday, wednesday, thursday, friday = days("03-02", "03-03", "03-04", "03-05", "03-06", end="17:30")
        saturday = shift("03-07 09:00", "03-07 12:00")
        slip = run([saturday, friday, monday, thursday, tuesday, wednesday])
        self.assertEqual([line.overtime_minutes for line in slip.lines], [0, 0, 0, 0, 300, 180])

        week = days("03-02", "03-03", "03-04", "03-05", "03-06")
        sunday = shift("03-08 22:00", "03-09 04:00")
        # Starts at 15:00 (exact 11h rest after 04:00); 90 night minutes are below the 2-hour minimum.
        next_week = [
            shift(f"{day} 15:00", f"{day} 23:30", ("19:00", "19:30"))
            for day in ("03-09", "03-10", "03-11", "03-12", "03-13")
        ]
        slip = run([*week, sunday, *next_week])
        self.assertEqual(minutes(slip)[5:], [(360, 240, 120)] + [(480, 0, 0)] * 4 + [(480, 0, 240)])

    def test_shifts_on_the_slip_before_count_for_the_week(self):
        sunday = shift("03-29 23:00", "03-30 05:00")
        monday = shift("03-30 16:00", "03-30 21:00")
        slip = run([sunday, monday, *days("03-31", "04-01", "04-02", "04-03")], APRIL)
        self.assertEqual(minutes(slip), [(480, 0, 0), (480, 0, 0), (480, 0, 120)])

    def test_short_rest_and_carried_rest_debt(self):
        slip = run([
            shift("03-02 08:00", "03-02 12:00"),
            # Exact 11h rest with no debt: no short-rest overtime.
            shift("03-02 23:00", "03-03 03:00"),
            shift("03-04 14:00", "03-04 22:00", ("17:00", "17:30")),
            # 9h rest -> required 11h runs until 09:00 across both shifts of the group; 2h debt remains.
            shift("03-05 07:00", "03-05 08:00"),
            shift("03-05 08:30", "03-05 13:00"),
            # Exact 11h rest does not pay down the 2h debt: required 13h -> 2h overtime, 2h debt kept.
            shift("03-06 00:00", "03-06 04:00"),
            # 12h rest pays down 1h of the 2h debt: required 13h -> 1h overtime, 1h debt left.
            shift("03-06 16:00", "03-06 20:00"),
            # 15h rest clears the remaining 1h debt (required 12h): 0 overtime, debt 0.
            shift("03-07 11:00", "03-07 15:00"),
            # Rest counts from rounded clock-out (22:00), not last worked minute (21:00).
            shift("03-09 14:00", "03-09 22:00", break_minutes=60),
            shift("03-10 08:00", "03-10 12:00"),
        ])
        self.assertEqual(
            minutes(slip),
            [
                (240, 0, 0),
                (240, 240, 0),
                (450, 0, 0),
                (60, 0, 60),
                (270, 0, 30),
                (240, 120, 120),
                (240, 0, 60),
                (240, 0, 0),
                (420, 0, 0),
                (240, 0, 60),
            ],
        )
        # Across a month border: night beats short-rest when higher, and short-rest counts toward weekly_minutes.
        employee = person(weekly_minutes=600, night_percent=40, overtime_percent=30)
        border = [
            shift("03-31 18:00", "03-31 23:00"),
            shift("04-01 03:00", "04-01 09:00"),
            shift("04-02 08:00", "04-02 12:00"),
        ]
        april = run(border, APRIL, employee)
        self.assertEqual(minutes(april), [(360, 180, 180), (240, 0, 240)])
        self.assertEqual((april.lines[0].night_cents, april.lines[0].overtime_cents), (180 * 8, 180 * 6))

    def test_seventh_consecutive_worked_day_is_overtime(self):
        short_week = [shift(f"03-0{d} 08:00", f"03-0{d} 12:00") for d in range(2, 7)]
        slip = run([
            *short_week,
            # Crosses midnight from day 6 (03-07) into day 7 (03-08); only 03-08 minutes are overtime.
            shift("03-07 22:00", "03-08 02:00"),
            # Day 8 (03-09) stays overtime even in a new week; 03-10 off resets the streak.
            shift("03-09 14:00", "03-09 18:00"),
            shift("03-11 08:00", "03-11 12:00"),
        ])
        self.assertEqual(minutes(slip)[5:], [(240, 120, 120), (240, 0, 240), (240, 0, 0)])
        # Required break trims past midnight off 03-08, and a 0-minute shift on 03-08 does not bridge the gap.
        trimmed = run([
            *[shift(f"03-0{d} 08:00", f"03-0{d} 12:00") for d in range(2, 7)],
            shift("03-07 17:45", "03-08 00:15"),
            shift("03-08 12:01", "03-08 12:05"),
            shift("03-09 08:00", "03-09 12:00"),
        ])
        self.assertEqual(minutes(trimmed)[5:], [(360, 0, 0), (0, 0, 0), (240, 0, 0)])
        # Across a month border within weekly_minutes: 7th day uses its own shift rate (1800), not week average (1400).
        raised = person(rates=[Rate(date(2026, 1, 1), 1200), Rate(date(2026, 4, 1), 1800)])
        run_shifts = [shift(f"03-{d} 08:00", f"03-{d} 12:00") for d in range(26, 32)]
        run_shifts.append(shift("04-01 08:00", "04-01 12:00"))
        [apr_line] = run(run_shifts, APRIL, raised).lines
        self.assertEqual((apr_line.minutes, apr_line.overtime_minutes, apr_line.overtime_cents), (240, 240, 4 * 900))
        # Day 7 crosses weekly_minutes (780) and the 5-hour band: 1h at own rate (1800), then 5h 1x + 2h 2x
        # at the week average (12*1200 + 8*1800) / 20 = 1440. Day 8 starts a new week within weekly_minutes,
        # consuming 480 of 780 minutes without advancing the 5-hour band.
        combo_emp = person(weekly_minutes=780, rates=[Rate(date(2026, 1, 1), 1200), Rate(date(2026, 3, 8), 1800)])
        combo = [
            *[shift(f"03-0{d} 08:00", f"03-0{d} 10:00") for d in range(2, 8)],
            shift("03-08 08:00", "03-08 16:30", NOON),
            shift("03-09 08:00", "03-09 16:30", NOON),
            shift("03-11 08:00", "03-11 16:30", NOON),
            shift("03-12 08:00", "03-12 12:00"),
        ]
        combo_slip = run(combo, employee=combo_emp)
        self.assertEqual(
            [(line.overtime_minutes, line.overtime_cents) for line in combo_slip.lines[6:]],
            [(480, 900 + 5 * 720 + 2 * 1440), (480, 8 * 900), (180, 3 * 900), (240, 2 * 900 + 2 * 1800)],
        )

    def test_higher_supplement_and_double_overtime(self):
        # 40 hours are reached at 04:45, so 75 minutes are night and overtime (all within the first 5 OT hours).
        week = days("03-02", "03-03", "03-04", "03-05", end="17:00")
        overlap = [*week, shift("03-06 22:00", "03-07 08:00", ("23:00", "23:45"))]
        default = run(overlap).lines[-1]
        self.assertEqual((default.minutes, default.night_minutes, default.overtime_minutes), (555, 360, 195))
        self.assertEqual((default.base_cents, default.night_cents, default.overtime_cents), (555 * 20, 360 * 5, 195 * 10))
        higher = run(overlap, employee=person(night_percent=40, overtime_percent=30)).lines[-1]
        self.assertEqual((higher.minutes, higher.night_minutes, higher.overtime_minutes), (555, 435, 120))
        self.assertEqual((higher.night_cents, higher.overtime_cents), (435 * 8, 120 * 6))
        equal = run(overlap, employee=person(night_percent=30, overtime_percent=30)).lines[-1]
        self.assertEqual((equal.minutes, equal.night_minutes, equal.overtime_minutes), (555, 360, 195))

        long_week = days("03-02", "03-03", "03-04", "03-05", "03-06", end="17:30")
        saturday = shift("03-07 09:00", "03-07 12:00")
        slip = run([*long_week, saturday])
        self.assertEqual((slip.lines[-2].overtime_minutes, slip.lines[-2].overtime_cents), (300, 300 * 10))
        self.assertEqual((slip.lines[-1].overtime_minutes, slip.lines[-1].overtime_cents), (180, 180 * 20))

        # Short-rest does not advance the 5-hour band, while weekly OT paid as night does.
        shifts = [
            shift("03-02 18:00", "03-02 22:00"),
            shift("03-03 07:00", "03-03 11:00"),
            shift("03-04 22:00", "03-05 06:00", ("01:00", "01:30")),
            shift("03-08 23:00", "03-09 01:00"),
        ]
        between = run(shifts, employee=person(weekly_minutes=600, night_percent=50, overtime_percent=30))
        wed, sun = between.lines[2], between.lines[3]
        self.assertEqual((wed.minutes, wed.night_minutes, wed.overtime_minutes), (450, 420, 30))
        self.assertEqual((wed.night_cents, wed.overtime_cents), (420 * 10, 30 * 12))
        self.assertEqual((sun.minutes, sun.night_minutes, sun.overtime_minutes), (120, 60, 60))
        self.assertEqual((sun.night_cents, sun.overtime_cents), (60 * 10, 60 * 12))
        tie = run(shifts, employee=person(weekly_minutes=600, night_percent=60, overtime_percent=30))
        self.assertEqual(minutes(tie)[2], (450, 420, 30))
        above = run(shifts, employee=person(weekly_minutes=600, night_percent=70, overtime_percent=30))
        self.assertEqual(minutes(above)[2], (450, 450, 0))

    def test_weekly_overtime_uses_weighted_average_rate(self):
        # Sunday-midnight shift carries Sunday's rate (1200) into Monday's week: (4*1200 + 8*1800)/12 = 1600.
        emp = person(weekly_minutes=600, rates=[Rate(date(2026, 1, 1), 1200), Rate(date(2026, 3, 2), 1800)])
        slip = run([
            shift("03-01 22:00", "03-02 04:00"),
            shift("03-02 15:00", "03-02 21:00"),
            shift("03-03 08:00", "03-03 10:00"),
        ], employee=emp)
        self.assertEqual((slip.lines[2].base_cents, slip.lines[2].overtime_cents), (3600, 1600))

        # Night vs weekly overtime compares exact amounts, not percentages.
        pair = [shift("03-02 08:00", "03-02 16:30", NOON), shift("03-06 22:00", "03-07 02:00")]
        emp_a = person(weekly_minutes=480, rates=[Rate(date(2026, 1, 1), 1200), Rate(date(2026, 3, 6), 1800)], night_percent=30, overtime_percent=30)
        line_a = run(pair, employee=emp_a).lines[1]
        self.assertEqual((line_a.night_minutes, line_a.overtime_minutes, line_a.night_cents), (240, 0, 4 * 540))
        emp_b = person(weekly_minutes=480, rates=[Rate(date(2026, 1, 1), 1800), Rate(date(2026, 3, 6), 1200)], night_percent=35, overtime_percent=30)
        line_b = run(pair, employee=emp_b).lines[1]
        self.assertEqual((line_b.night_minutes, line_b.overtime_minutes, line_b.overtime_cents), (0, 240, 4 * 480))
        emp_c = person(weekly_minutes=480, rates=[Rate(date(2026, 1, 1), 1800), Rate(date(2026, 3, 6), 1200)], night_percent=40, overtime_percent=30)
        line_c = run(pair, employee=emp_c).lines[1]
        self.assertEqual((line_c.night_minutes, line_c.overtime_minutes, line_c.overtime_cents), (0, 240, 4 * 480))

        # Single shift switches from short-rest-only (shift rate 1800) to weekly OT (week average 1500).
        rest_pair = [shift("03-02 15:00", "03-02 21:00"), shift("03-03 06:00", "03-03 12:00")]
        emp_s = person(weekly_minutes=480, rates=[Rate(date(2026, 1, 1), 1200), Rate(date(2026, 3, 3), 1800)])
        self.assertEqual(run(rest_pair, employee=emp_s).lines[1].overtime_cents, 1800 + 3000)
        # Once past weekly_minutes, short-rest minutes also use the week's average rate (5h 1x + 1h 2x at 1500).
        emp_o = person(weekly_minutes=360, rates=[Rate(date(2026, 1, 1), 1200), Rate(date(2026, 3, 3), 1800)])
        self.assertEqual(run(rest_pair, employee=emp_o).lines[1].overtime_cents, 5 * 750 + 1500)

        # April shift changes the March 30 - April 5 average from 1200 to 1400, creating a +700 correction.
        emp_m = person(weekly_minutes=600, rates=[Rate(date(2026, 1, 1), 1200), Rate(date(2026, 4, 1), 1800)])
        mar_shifts = days("03-30", "03-31")
        march = run(mar_shifts, MARCH, emp_m)
        april = run([*mar_shifts, *days("04-01")], APRIL, emp_m, paid=[march])
        self.assertEqual(april.correction_cents, 700)
        self.assertEqual((april.lines[0].base_cents, april.lines[0].overtime_cents), (14400, 11200))

        # Non-integer weekly averages are not rounded before computing line amounts.
        # (8*1200 + 4*1300) / 12 = 3700/3 -> 4h at 50% = 7400/3 -> 2467 (round and floor give 2466).
        frac_shifts = [shift("03-02 08:00", "03-02 16:30", NOON), shift("03-03 08:00", "03-03 12:00")]
        emp_up = person(weekly_minutes=480, rates=[Rate(date(2026, 1, 1), 1200), Rate(date(2026, 3, 3), 1300)])
        self.assertEqual(run(frac_shifts, employee=emp_up).lines[1].overtime_cents, 2467)
        # (8*1300 + 4*1200) / 12 = 3800/3 -> 4h at 50% = 7600/3 -> 2533 (round gives 2534, floor 2532).
        emp_down = person(weekly_minutes=480, rates=[Rate(date(2026, 1, 1), 1300), Rate(date(2026, 3, 3), 1200)])
        self.assertEqual(run(frac_shifts, employee=emp_down).lines[1].overtime_cents, 2533)
        # Exact half-cent boundaries sensitive to float division of the weekly average.
        # (13*1200 + 1*1300) / 14 = 8450/7 -> 1h at 35% = 845/2 = 422.5 -> 423.
        emp_f1 = person(
            weekly_minutes=780,
            rates=[Rate(date(2026, 1, 1), 1200), Rate(date(2026, 3, 4), 1300)],
            overtime_percent=35,
        )
        f1_shifts = [
            shift("03-02 08:00", "03-02 16:30", NOON),
            shift("03-03 08:00", "03-03 13:00"),
            shift("03-04 08:00", "03-04 09:00"),
        ]
        self.assertEqual(run(f1_shifts, employee=emp_f1).lines[2].overtime_cents, 423)
        # (15*1500 + 3*1400) / 18 = 4450/3 -> 3h at 25% = 2225/2 = 1112.5 -> 1113.
        emp_f2 = person(
            weekly_minutes=900,
            rates=[Rate(date(2026, 1, 1), 1500), Rate(date(2026, 3, 4), 1400)],
            overtime_percent=25,
        )
        f2_shifts = [
            shift("03-02 08:00", "03-02 16:30", NOON),
            shift("03-03 08:00", "03-03 15:30", NOON),
            shift("03-04 08:00", "03-04 11:00"),
        ]
        self.assertEqual(run(f2_shifts, employee=emp_f2).lines[2].overtime_cents, 1113)

    def test_night_window_and_two_hour_threshold(self):
        slip = run([
            shift("03-02 18:00", "03-03 00:00"),
            shift("03-03 17:45", "03-03 23:45"),
            shift("03-04 18:00", "03-05 00:15", ("22:00", "22:30")),
            shift("03-08 23:00", "03-09 01:00"),
        ])
        self.assertEqual([line.night_minutes for line in slip.lines], [120, 0, 0, 120])
        after = run([
            shift("03-02 02:00", "03-02 08:00"),
            shift("03-03 00:00", "03-03 06:00"),
            shift("03-04 04:00", "03-04 10:00"),
        ])
        self.assertEqual([line.night_minutes for line in after.lines], [240, 360, 120])
        # 35 hours, then 40 hours are reached at 23:00; the OT night hour still counts toward 2 hours.
        week = days("03-02", "03-03", "03-04", "03-05", "03-06", end="15:30")
        self.assertEqual(minutes(run([*week, shift("03-07 18:00", "03-08 00:00")]))[-1], (360, 60, 60))

    def test_split_shifts_share_the_night_minimum(self):
        slip = run([
            # 60 + 60 worked night minutes across a 30-minute gap: both qualify.
            shift("03-02 20:00", "03-02 23:00"),
            shift("03-02 23:30", "03-03 00:30"),
            # 60 + 45 worked night minutes: the unpaid gap does not count as worked night time.
            shift("03-03 20:30", "03-03 23:00"),
            shift("03-03 23:30", "03-04 00:15"),
            # Exactly one hour apart: separate groups, neither qualifies, and 1h rest is short-rest OT.
            shift("03-04 20:00", "03-04 23:00"),
            shift("03-05 00:00", "03-05 01:00"),
            # After clearing the 10h rest debt: 48 punched minutes apart, 60 rounded minutes apart.
            shift("03-09 20:00", "03-09 23:07"),
            shift("03-09 23:55", "03-10 01:00"),
        ])
        self.assertEqual(
            minutes(slip),
            [
                (180, 60, 0), (60, 60, 0),
                (150, 0, 0), (45, 0, 0),
                (180, 0, 0), (60, 0, 60),
                (180, 0, 0), (60, 0, 60),
            ],
        )
        # Across a month border with a raise: grouped for night pay, each keeps its own slip and rate.
        raised = person(rates=[Rate(date(2026, 1, 1), 1200), Rate(date(2026, 4, 1), 1600)])
        border = [shift("03-31 20:00", "03-31 23:30"), shift("04-01 00:00", "04-01 01:00")]
        [mar] = run(border, MARCH, raised).lines
        [apr] = run(border, APRIL, raised).lines
        self.assertEqual((mar.minutes, mar.night_minutes, mar.base_cents, mar.night_cents), (210, 90, 4200, 450))
        self.assertEqual((apr.minutes, apr.night_minutes, apr.base_cents, apr.night_cents), (60, 60, 1600, 400))


class SlipRules(unittest.TestCase):
    def test_cents_are_rounded_as_a_running_total(self):
        # 20 minutes at 10.00 are 333.33 cents.
        short = [shift(f"{day} 08:00", f"{day} 08:30", ("08:10", "08:20")) for day in ("03-02", "03-03", "03-04")]
        slip = run(short, employee=person(cents=1000))
        self.assertEqual([line.base_cents for line in slip.lines], [333, 334, 333])
        # 2 hours at 10.01 are 2002 cents, and a quarter of that is 500.5.
        nights = [shift("03-02 22:00", "03-03 00:00"), shift("03-03 22:00", "03-04 00:00")]
        slip = run(nights, employee=person(cents=1001))
        self.assertEqual([(line.base_cents, line.night_cents) for line in slip.lines], [(2002, 501), (2002, 500)])

    def test_slip_columns_reconcile_to_rounded_exact_total(self):
        # +1 goes to night (remainder 2/5 > 1/5 > 0) on line 1, skipping the trailing day shift.
        emp1 = person(weekly_minutes=120, cents=1004, night_percent=30, overtime_percent=30)
        slip1 = run([shift("03-02 22:00", "03-03 01:00"), shift("03-09 08:00", "03-09 09:00")], employee=emp1)
        self.assertEqual(cents_cols(slip1), [(3012, 603, 301), (1004, 0, 0)])
        # +1 tie (base == night == 1/3): base wins.
        emp2 = person(cents=1000, night_percent=25)
        slip2 = run([shift("03-02 22:00", "03-03 00:30", ("23:00", "23:10"))], employee=emp2)
        self.assertEqual(cents_cols(slip2), [(2334, 583, 0)])
        # -1 tie (night == overtime == -1/2): overtime wins, skipping the trailing day shift.
        emp3 = person(weekly_minutes=120, cents=1001, night_percent=25, overtime_percent=50)
        slip3 = run([shift("03-02 22:00", "03-03 01:00"), shift("03-09 08:00", "03-09 09:00")], employee=emp3)
        self.assertEqual(cents_cols(slip3), [(3003, 501, 500), (1001, 0, 0)])
        # -1 tie (base == night == -1/2): night wins.
        slip4 = run([shift("03-02 22:00", "03-03 00:30")], employee=emp3)
        self.assertEqual(cents_cols(slip4), [(2503, 500, 250)])
        # Negative correction cap uses the reconciled line total (3916 // 4 = 979, not 3915 // 4 = 978).
        march = Slip("e1", *MARCH, lines=[], correction_cents=5000)
        april = run([shift("04-02 22:00", "04-03 01:00")], APRIL, emp1, paid=[march])
        self.assertEqual(april.correction_cents, -979)
        # +1 tie (night == overtime == 2/5 > base 0): night wins.
        emp5 = person(weekly_minutes=120, cents=1001, night_percent=20, overtime_percent=20)
        slip5 = run([shift("03-02 22:00", "03-03 02:00")], employee=emp5)
        self.assertEqual(cents_cols(slip5), [(4004, 401, 400)])
        # +1 with two positive rounded lines and a trailing line where 0 < exact < 0.5 (rounded 0):
        # overtime remainder 48/125 > base 1/5 > night 0; +1 lands on line 3, skipping line 4 (exact 0).
        emp6 = person(weekly_minutes=60, cents=1002, overtime_percent=2)
        reconcile_shifts = [
            shift("03-02 08:00", "03-02 10:00"),
            shift("03-03 08:00", "03-03 08:15"),
            shift("03-04 08:00", "03-04 08:15", break_minutes=14),
            shift("03-09 08:00", "03-09 09:00"),
        ]
        self.assertEqual(
            cents_cols(run(reconcile_shifts, employee=emp6)),
            [(2004, 0, 20), (251, 0, 5), (16, 0, 1), (1002, 0, 0)],
        )
        # -1 on the same shape (overtime remainder -106/375 < base -4/15 < night 0):
        # -1 lands on line 2 (last rounded > 0), skipping line 3 (exact > 0, rounded 0) and line 4.
        emp7 = person(weekly_minutes=60, cents=1004, overtime_percent=1)
        self.assertEqual(
            cents_cols(run(reconcile_shifts, employee=emp7)),
            [(2008, 0, 10), (251, 0, 2), (17, 0, 0), (1004, 0, 0)],
        )

    def test_every_employee_has_a_slip_and_every_shift_a_line(self):
        shifts = [
            shift("03-02 08:01", "03-02 08:05"),
            shift("03-03 08:00", "03-03 08:30", break_minutes=60),
        ]
        slips = run_payroll([person("e1"), person("e2")], shifts, *MARCH)
        said = {slip.employee_id: (minutes(slip), slip.total_cents) for slip in slips}
        self.assertEqual(said, {"e1": ([(0, 0, 0), (0, 0, 0)], 0), "e2": ([], 0)})

    def test_a_run_leaves_the_punched_times_alone(self):
        night = shift("03-02 21:53", "03-03 02:07", ("21:55", "22:10"))
        punched = (night.clock_in, night.clock_out, list(night.breaks), night.break_minutes)
        first = run([night])
        self.assertEqual((night.clock_in, night.clock_out, list(night.breaks), night.break_minutes), punched)
        self.assertEqual(first.lines[0].start, datetime(2026, 3, 2, 22))
        self.assertEqual(facts(run([night])), facts(first))


class CorrectionRules(unittest.TestCase):
    def test_correction_recomputes_shifts_and_late_rates(self):
        week = days("03-02", "03-03", "03-04", "03-05", "03-06")
        march = run(week)
        # One more hour on Monday turns the last hour of Friday into overtime.
        week[0].clock_out = datetime(2026, 3, 2, 17, 34)
        april = run([*week, *days("04-07")], APRIL, paid=[march])
        self.assertEqual((april.correction_cents, april.total_cents), (1200 + 600, 9600 + 1800))
        # Added and removed shifts (enough April pay so the full clawback fits inside a quarter).
        fresh = days("03-02", "03-03", "03-04", "03-05", "03-06")
        saturday = shift("03-07 08:00", "03-07 12:00")
        later = days("04-06", "04-07", "04-08", "04-09", "04-10")
        added = run([*fresh, saturday, *later], APRIL, paid=[run(fresh)])
        self.assertEqual(added.correction_cents, 4 * 1800)
        paid = run([*fresh, saturday])
        removed = run([fresh[0], *fresh[2:], saturday, *later], APRIL, paid=[paid])
        self.assertEqual(removed.correction_cents, -8 * 1200 - 4 * 600)
        # Late raise updates base and night supplement; appending a second Rate for the same date replaces it.
        employee = person(rates=[Rate(date(2026, 1, 1), 1200), Rate(date(2026, 4, 1), 1500)])
        shifts = [shift("03-16 22:00", "03-17 02:00"), *days("04-07")]
        march_night = run(shifts, MARCH, employee)
        employee.rates.append(Rate(date(2026, 3, 1), 1400))
        first_april = run(shifts, APRIL, employee, paid=[march_night])
        self.assertEqual((first_april.correction_cents, first_april.lines[0].base_cents), (1000, 8 * 1500))
        employee.rates.append(Rate(date(2026, 3, 1), 1600))
        second_april = run(shifts, APRIL, employee, paid=[march_night])
        self.assertEqual(second_april.correction_cents, 2000)

    def test_a_correction_is_paid_once(self):
        shifts = [shift("03-16 08:00", "03-16 14:30", NOON), *days("04-07", "05-12")]
        march = run(shifts, MARCH)
        shifts[0].clock_out = datetime(2026, 3, 16, 15, 30)
        # A slip for the same pay period is not an earlier slip.
        self.assertEqual(run(shifts, MARCH, paid=[march]).correction_cents, 0)
        april = run(shifts, APRIL, paid=[march])
        self.assertEqual(april.correction_cents, 1200)
        self.assertEqual(run(shifts, MAY, paid=[april, march]).correction_cents, 0)
        shifts[0].clock_out = datetime(2026, 3, 16, 16, 0)
        self.assertEqual(run(shifts, MAY, paid=[april, march]).correction_cents, 600)
        # Two slips for the same earlier period: owed is counted once (9000), both payments summed (8200).
        advance = Slip("e1", *MARCH, lines=[], correction_cents=1000)
        self.assertEqual(run(shifts, APRIL, paid=[advance, march]).correction_cents, 800)
        # Slips of another employee and slips of future pay periods are ignored.
        e2_shift = shift("03-16 08:00", "03-16 10:00", who="e2")
        other = run([e2_shift], MARCH, person("e2"))
        self.assertEqual(run(shifts, APRIL, paid=[march, other]).correction_cents, 1800)
        [apr_e1, apr_e2] = run_payroll([person("e1"), person("e2")], [*shifts, e2_shift], *APRIL, paid=[march, other])
        self.assertEqual((apr_e1.correction_cents, apr_e2.correction_cents), (1800, 0))
        future = run(shifts, MAY, paid=[april, march])
        self.assertEqual(run(shifts, APRIL, paid=[march, future]).correction_cents, 1800)

    def test_negative_correction_is_capped_and_carried(self):
        employee = person(cents=1003)
        mar_shift = shift("03-02 08:00", "03-02 09:00")
        march = run([mar_shift], MARCH, employee)
        # Removing the March shift creates -1003. A quarter of 1003 rounds down to 250 (not 251).
        apr_shift = shift("04-07 08:00", "04-07 09:00")
        april = run([apr_shift], APRIL, employee, paid=[march])
        self.assertEqual((april.correction_cents, april.total_cents), (-250, 753))
        # Empty slip takes back nothing.
        may = run([apr_shift], MAY, employee, paid=[april, march])
        self.assertEqual((may.correction_cents, may.total_cents), (0, 0))
        # Remaining -753 is capped at 3009 // 4 = 752; the last cent comes off July.
        jun_shift = shift("06-02 08:00", "06-02 11:00")
        june = run([apr_shift, jun_shift], JUNE, employee, paid=[march, april, may])
        self.assertEqual((june.correction_cents, june.total_cents), (-752, 2257))
        jul_shift = shift("07-07 08:00", "07-07 09:00")
        july = run([apr_shift, jun_shift, jul_shift], JULY, employee, paid=[march, april, may, june])
        self.assertEqual((july.correction_cents, july.total_cents), (-1, 1002))
        # Positive corrections are paid in full even on an empty slip.
        august = run([mar_shift, apr_shift, jun_shift, jul_shift], AUGUST, employee, paid=[march, april, may, june, july])
        self.assertEqual((august.correction_cents, august.total_cents), (1003, 1003))

    def test_a_paid_slip_never_changes(self):
        shifts = days("03-16", "04-07")
        march = run(shifts, MARCH)
        before = facts(march)
        shifts[0].clock_in = datetime(2026, 3, 16, 10, 0)
        shifts[0].clock_out = datetime(2026, 3, 16, 23, 4)
        shifts[0].breaks = [("18:00", "19:00")]
        self.assertEqual(facts(march), before)
        run(shifts, APRIL, paid=[march])
        self.assertEqual(facts(march), before)


class OtherReaders(unittest.TestCase):
    def test_export_of_negative_amounts(self):
        slips = [Slip(who, *MARCH, lines=[], correction_cents=cents) for who, cents in (("e1", -40), ("e2", -12345))]
        rows = export_csv(slips).splitlines()[1:]
        self.assertEqual(rows, [
            "e1;correction;;;;;;-0.40",
            "e1;total;;;;;;-0.40",
            "e2;correction;;;;;;-123.45",
            "e2;total;;;;;;-123.45",
        ])

    def test_planning_screen_counts_every_night_minute(self):
        plan = [
            shift("03-02 14:00", "03-02 23:00"),
            shift("03-03 21:00", "03-04 06:00"),
            shift("03-05 02:08", "03-05 10:00", who="e2"),
        ]
        self.assertEqual(planned_nights(plan), {"e1": 60 + 480, "e2": 232})
