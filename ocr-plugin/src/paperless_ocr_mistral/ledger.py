"""Page budget and history. Stores checksums and page counts, never names or contents."""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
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


#: Hours to wait after the first, second, ... attempt that may have been charged without a result.
UNCERTAIN_WAIT = (1, 6, 24, 24)


class BudgetExhausted(Exception):
    """The document does not fit into what is left of today's pages."""


class TooSoon(Exception):
    """An earlier attempt may have been charged, so the next one has to wait."""


class GivenUp(Exception):
    """Too many attempts may have been charged. Someone has to allow another one."""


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
            self._check_uncertain(connection, checksum, now)
            used = self._used(connection, now)
            # A document larger than the whole budget may use an untouched day alone.
            if used + pages > limit and (used or not limit):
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

    def mark_lost(self, checksum: str) -> None:
        """Count results that never reached Paperless like attempts that broke off."""
        with self._open() as connection:
            connection.execute(
                "UPDATE runs SET outcome='uncertain',reason='the text did not reach Paperless' "
                "WHERE checksum=? AND outcome='done'",
                (checksum,),
            )

    def allow(self, checksum: str) -> int:
        """Forget uncertain attempts, so that a document that was given up is tried again."""
        with self._open() as connection:
            return connection.execute(
                "UPDATE runs SET outcome='forgiven' WHERE checksum=? AND outcome IN "
                "('started','uncertain')",
                (checksum,),
            ).rowcount

    def used_today(self) -> int:
        with self._open() as connection:
            return self._used(connection, datetime.now(UTC))

    def unfinished(self) -> list[tuple[str, str, str, str]]:
        """Return checksum, time, outcome and reason where the latest attempt gave no text."""
        with self._open() as connection:
            return connection.execute(
                "SELECT checksum,at,outcome,coalesce(reason,'') FROM runs "
                "WHERE id IN (SELECT max(id) FROM runs GROUP BY checksum) AND outcome<>'done' "
                "ORDER BY id"
            ).fetchall()

    @staticmethod
    def _check_uncertain(connection: sqlite3.Connection, checksum: str, now: datetime) -> None:
        # 'started' without an outcome means that the process died during the request.
        rows = connection.execute(
            "SELECT at FROM runs WHERE checksum=? AND outcome IN ('started','uncertain') "
            "AND id>coalesce((SELECT max(id) FROM runs WHERE checksum=? AND outcome='done'),0) "
            "ORDER BY id",
            (checksum, checksum),
        ).fetchall()
        if not rows:
            return
        if len(rows) > len(UNCERTAIN_WAIT):
            raise GivenUp(f"{len(rows)} attempts broke off and may have been charged")
        hours = UNCERTAIN_WAIT[len(rows) - 1]
        allowed = datetime.fromisoformat(rows[-1][0]) + timedelta(hours=hours)
        if now < allowed:
            raise TooSoon(f"the last attempt broke off, wait until {allowed:%Y-%m-%d %H:%M} UTC")

    @staticmethod
    def _used(connection: sqlite3.Connection, now: datetime) -> int:
        row = connection.execute(
            "SELECT coalesce(sum(pages),0) FROM runs WHERE day=?", (now.date().isoformat(),)
        ).fetchone()
        return int(row[0])
