"""Page budget and history. Stores checksums and page counts, never names or contents."""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path

_SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY,
  day TEXT NOT NULL,
  at TEXT NOT NULL,
  checksum TEXT NOT NULL,
  pages INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  reason TEXT
)
"""


class BudgetExhausted(Exception):
    """The document does not fit into what is left of today's pages."""


class Ledger:
    def __init__(self, path: Path) -> None:
        self.path = path

    @contextmanager
    def _open(self) -> Iterator[sqlite3.Connection]:
        connection = sqlite3.connect(self.path, timeout=30, isolation_level=None)
        try:
            connection.execute(_SCHEMA)
            connection.execute("BEGIN IMMEDIATE")
            yield connection
            connection.execute("COMMIT")
        finally:
            # Closing without COMMIT rolls back.
            connection.close()

    def reserve(self, checksum: str, pages: int, limit: int) -> int:
        """Count the pages before the paid request, so that a crash cannot hide them."""
        now = datetime.now(UTC)
        with self._open() as connection:
            used = self._used(connection, now)
            if used + pages > limit:
                raise BudgetExhausted(f"{used} of {limit} pages used today, {pages} more needed")
            cursor = connection.execute(
                "INSERT INTO runs(day,at,checksum,pages,outcome) VALUES(?,?,?,?,'started')",
                (now.date().isoformat(), now.isoformat(timespec="seconds"), checksum, pages),
            )
            return int(cursor.lastrowid or 0)

    def finish(
        self, run: int, outcome: str, reason: str | None = None, *, free: bool = False
    ) -> None:
        with self._open() as connection:
            connection.execute(
                "UPDATE runs SET outcome=?,reason=?,pages=CASE WHEN ? THEN 0 ELSE pages END "
                "WHERE id=?",
                (outcome, reason, free, run),
            )

    def note(self, checksum: str, outcome: str, reason: str) -> None:
        """Record a document that never led to a request."""
        now = datetime.now(UTC)
        at = now.isoformat(timespec="seconds")
        with self._open() as connection:
            connection.execute(
                "INSERT INTO runs(day,at,checksum,pages,outcome,reason) VALUES(?,?,?,0,?,?)",
                (
                    now.date().isoformat(),
                    at,
                    checksum,
                    outcome,
                    reason,
                ),
            )

    def used_today(self) -> int:
        with self._open() as connection:
            return self._used(connection, datetime.now(UTC))

    def not_by_mistral(self) -> list[tuple[str, str, str, str]]:
        """Return checksum, time, outcome and reason where the latest run was not Mistral's."""
        with self._open() as connection:
            return connection.execute(
                "SELECT checksum,at,outcome,coalesce(reason,'') FROM runs "
                "WHERE id IN (SELECT max(id) FROM runs GROUP BY checksum) AND outcome<>'mistral' "
                "ORDER BY id"
            ).fetchall()

    @staticmethod
    def _used(connection: sqlite3.Connection, now: datetime) -> int:
        row = connection.execute(
            "SELECT coalesce(sum(pages),0) FROM runs WHERE day=?", (now.date().isoformat(),)
        ).fetchone()
        return int(row[0])
