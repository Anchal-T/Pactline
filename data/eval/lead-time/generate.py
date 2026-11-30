#!/usr/bin/env python3
"""Generate deterministic synthetic supplier lead-time calibration cohorts."""

import csv
import random
from datetime import date, timedelta
from pathlib import Path


HERE = Path(__file__).resolve().parent
SEED = 74031


def make_rows(rng, count, start, prefix):
    rows = []
    for i in range(count):
        # Weekly observations preserve chronology within the cohort.
        observed = start + timedelta(days=7 * i)
        promised = rng.randint(7, 42)
        # A deliberately simple synthetic error process: early and late outcomes,
        # with a modest positive-delay skew. Actual lead time remains positive.
        error = rng.choices(
            population=[-14, -7, -3, 0, 3, 7, 14, 21],
            weights=[5, 10, 12, 20, 16, 16, 13, 8],
            k=1,
        )[0]
        actual = max(1, promised + error)
        rows.append({
            "record_id": f"{prefix}-{i + 1:03d}",
            "label": "SYNTHETIC",
            "observed_date": observed.isoformat(),
            "promised_lead_days": promised,
            "actual_lead_days": actual,
            "error_days_actual_minus_promise": actual - promised,
        })
    return rows


def write_csv(path, rows):
    with path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=list(rows[0]), lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def main():
    rng = random.Random(SEED)
    calibration = make_rows(rng, 80, date(2024, 1, 1), "CAL")
    heldout = make_rows(rng, 40, date(2025, 8, 1), "HOLD")
    write_csv(HERE / "calibration.csv", calibration)
    write_csv(HERE / "heldout.csv", heldout)


if __name__ == "__main__":
    main()
