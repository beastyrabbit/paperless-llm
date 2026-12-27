"""Command line view of the ledger. Needs neither Django nor the API key."""

from __future__ import annotations

import sys

from paperless_ocr_mistral.config import ledger_path
from paperless_ocr_mistral.ledger import Ledger

USAGE = "Usage: paperless-ocr-mistral [allow <checksum>]"


def main(arguments: list[str] | None = None) -> int:
    arguments = sys.argv[1:] if arguments is None else arguments
    path = ledger_path()
    if arguments and (len(arguments) != 2 or arguments[0] != "allow"):
        print(USAGE)
        return 2
    if not path.is_file():
        print(f"No documents recorded yet ({path})")
        return 0
    ledger = Ledger(path)
    if arguments:
        found = ledger.allow(arguments[1])
        print("Another attempt is allowed" if found else "No broken-off attempt for this checksum")
        return 0 if found else 1
    print(f"Pages counted today (UTC): {ledger.used_today()}")
    rows = ledger.unfinished()
    print(f"Documents without text from Mistral: {len(rows)}")
    for checksum, at, outcome, reason in rows:
        print(f"{at}  {checksum}  {outcome}  {reason}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
