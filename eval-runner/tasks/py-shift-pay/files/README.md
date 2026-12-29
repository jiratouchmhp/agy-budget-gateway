# shiftpay

Works out the pay slips of our hourly staff from the shifts that the terminals recorded.

```python
from datetime import date, datetime

from shiftpay import Employee, Rate, Shift, export_csv, run_payroll

staff = [Employee("e17", weekly_minutes=2400, rates=[Rate(date(2026, 1, 1), 1850)])]
shifts = [
    Shift("s1", "e17", datetime(2026, 3, 2, 21, 56), datetime(2026, 3, 3, 6, 4), breaks=[("01:00", "01:30")]),
]
march = run_payroll(staff, shifts, date(2026, 3, 1), date(2026, 3, 31))
print(export_csv(march))

# `shifts` holds every shift we know, also from other months. `paid` holds the slips paid so far.
april = run_payroll(staff, shifts, date(2026, 4, 1), date(2026, 4, 30), paid=march)
```

`docs/pay-rules.md` has the rules. Run the tests with `python3 -m unittest`.
