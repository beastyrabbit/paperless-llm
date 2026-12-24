"""Command line summary of the ledger. Needs neither Django nor the API key."""

from __future__ import annotations

import sys

from paperless_ocr_mistral.config import ledger_path
from paperless_ocr_mistral.ledger import Ledger


def main() -> int:
    path = ledger_path()
    if not path.is_file():
        print(f"No documents recorded yet ({path})")
        return 0
    ledger = Ledger(path)
    print(f"Pages counted today (UTC): {ledger.used_today()}")
    rows = ledger.not_by_mistral()
    print(f"Documents whose latest run did not use Mistral: {len(rows)}")
    for checksum, at, outcome, reason in rows:
        print(f"{at}  {checksum}  {outcome}  {reason}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
