"""One OCR request to Mistral. Error texts never contain response bodies."""

from __future__ import annotations

import base64
import time
from dataclasses import dataclass, field
from typing import Any

import httpx

from paperless_ocr_mistral.config import Config

#: This alias always points to the newest OCR model.
MODEL = "mistral-ocr-latest"
#: Documented limit of the Mistral OCR API.
MAX_BYTES = 50_000_000
ATTEMPTS = 3
#: Mistral refuses the file itself, not the moment, the key or the account.
REJECTED = (400, 413, 415, 422)
MAX_WAIT = 30.0


class OcrFailed(Exception):
    """Mistral gave no usable result.

    ``billable`` is False only if the request certainly was not processed.
    ``final`` means that the same file would fail again.
    """

    def __init__(self, reason: str, *, billable: bool = False, final: bool = False) -> None:
        super().__init__(reason)
        self.reason = reason
        self.billable = billable
        self.final = final


@dataclass(frozen=True)
class Block:
    text: str
    left: float
    top: float
    right: float
    bottom: float


@dataclass(frozen=True)
class Page:
    index: int
    markdown: str
    width: float = 0
    height: float = 0
    blocks: list[Block] = field(default_factory=list)


def recognise(
    pdf: bytes,
    page_count: int,
    config: Config,
    transport: httpx.BaseTransport | None = None,
) -> list[Page]:
    """Send the first ``page_count`` pages and return them in order."""
    if len(pdf) > MAX_BYTES:
        raise OcrFailed("the file exceeds the 50 MB limit of Mistral", final=True)
    payload = {
        "model": MODEL,
        "document": {
            "type": "document_url",
            "document_url": "data:application/pdf;base64," + base64.b64encode(pdf).decode(),
        },
        "pages": list(range(page_count)),
        "include_blocks": True,
        "include_image_base64": False,
    }
    # Redirects stay disabled so that the key and the document only reach the configured host.
    with httpx.Client(timeout=config.timeout, transport=transport) as client:
        response = _post(client, config, payload)
    try:
        pages = [_page(entry) for entry in response.json()["pages"]]
    except (ValueError, KeyError, TypeError, AttributeError):
        raise OcrFailed("the response could not be read", billable=True) from None
    pages.sort(key=lambda page: page.index)
    if [page.index for page in pages] != list(range(page_count)):
        raise OcrFailed("the response does not contain every page", billable=True)
    return pages


def _post(client: httpx.Client, config: Config, payload: dict[str, Any]) -> httpx.Response:
    for attempt in range(1, ATTEMPTS + 1):
        wait = 2.0**attempt
        try:
            response = client.post(
                f"{config.endpoint}/v1/ocr",
                json=payload,
                headers={"Authorization": f"Bearer {config.api_key}"},
            )
        except (httpx.ConnectError, httpx.ConnectTimeout):
            failure = OcrFailed("Mistral could not be reached")
        except httpx.HTTPError as error:
            # The document may have been processed. Repeating it could be charged twice.
            raise OcrFailed(
                f"the request broke off ({type(error).__name__})", billable=True
            ) from None
        else:
            if response.is_success:
                return response
            failure = OcrFailed(
                f"Mistral answered HTTP {response.status_code}",
                billable=response.status_code >= 500,
                final=response.status_code in REJECTED,
            )
            if response.status_code != httpx.codes.TOO_MANY_REQUESTS:
                raise failure
            retry_after = response.headers.get("retry-after", "")
            wait = float(retry_after) if retry_after.isdecimal() else wait
        if attempt == ATTEMPTS or wait > MAX_WAIT:
            raise failure
        time.sleep(wait)
    raise AssertionError("unreachable")


def _page(entry: dict[str, Any]) -> Page:
    dimensions = entry.get("dimensions") or {}
    return Page(
        index=int(entry["index"]),
        markdown=str(entry["markdown"]),
        width=float(dimensions.get("width") or 0),
        height=float(dimensions.get("height") or 0),
        blocks=[block for raw in entry.get("blocks") or [] if (block := _block(raw))],
    )


def _block(raw: dict[str, Any]) -> Block | None:
    text = raw.get("content")
    corners = [
        raw.get(key) for key in ("top_left_x", "top_left_y", "bottom_right_x", "bottom_right_y")
    ]
    if not isinstance(text, str) or not text.strip():
        return None
    if not all(isinstance(corner, int | float) for corner in corners):
        return None
    left, top, right, bottom = (float(corner) for corner in corners if corner is not None)
    return Block(text, left, top, right, bottom) if right > left and bottom > top else None
