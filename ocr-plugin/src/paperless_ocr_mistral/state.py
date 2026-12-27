"""What a document contains while Mistral has not read it.

Paperless neither retries a failed import nor tells other services why reprocessing failed. The
document is therefore stored with one of these lines as its text. paperless-llm reads the line
and asks for another attempt.
"""

from __future__ import annotations

import re

#: Another attempt can succeed.
PENDING = "pending"
#: Another attempt is pointless until someone has a look.
BLOCKED = "blocked"
#: Mistral has read the document and found no text.
BLANK = "blank"

#: The reason for PENDING if documents are only read on request. paperless-llm knows this text.
NOT_REQUESTED = "waits for a request"

_MARKER = re.compile(r"\[OCR (?:pending|blocked|blank)(?:: [^\n]*)?\]")


def marker(state: str, reason: str = "") -> str:
    reason = " ".join(reason.split())
    return f"[OCR {state}: {reason}]" if reason else f"[OCR {state}]"


def is_marker(text: str | None) -> bool:
    return not (text or "").strip() or _MARKER.fullmatch((text or "").strip()) is not None
