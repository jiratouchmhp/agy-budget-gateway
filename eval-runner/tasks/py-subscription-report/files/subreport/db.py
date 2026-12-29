from __future__ import annotations

import sqlite3
from pathlib import Path

DB_FOLDER = Path(__file__).resolve().parent.parent / "db"


def open_database(*sql_files: str, path: str = ":memory:") -> sqlite3.Connection:
    """Open a SQLite database loaded with schema.sql and any extra SQL files in db/."""
    conn = sqlite3.connect(path)
    conn.execute("PRAGMA foreign_keys = ON")
    for name in ("schema.sql", *sql_files):
        conn.executescript((DB_FOLDER / name).read_text(encoding="utf-8"))
    return conn
