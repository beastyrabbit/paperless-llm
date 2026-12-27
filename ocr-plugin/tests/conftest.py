"""Runs inside the Paperless-ngx image. No test reaches the network or a database server."""

from __future__ import annotations

import os
import tempfile
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest

_data = tempfile.mkdtemp(prefix="paperless-test-")
os.environ.update(
    DJANGO_SETTINGS_MODULE="paperless.settings",
    PAPERLESS_DATA_DIR=_data,
    PAPERLESS_MEDIA_ROOT=_data,
    PAPERLESS_CONSUMPTION_DIR=_data,
    PAPERLESS_SCRATCH_DIR=_data,
    PAPERLESS_OCR_LANGUAGE="deu",
    PAPERLESS_SECRET_KEY="test-only",
)

import django  # noqa: E402

django.setup()

import img2pdf  # noqa: E402
from paperless.config import BaseConfig  # noqa: E402
from paperless.models import ApplicationConfiguration  # noqa: E402
from PIL import Image, ImageDraw, ImageFont  # noqa: E402

from paperless_ocr_mistral import client  # noqa: E402

LINES = ["Stadtwerke Müller GmbH", "Rechnungsnummer RE-2026-0012", "Gesamtbetrag 1.234,56 EUR"]


@pytest.fixture(autouse=True)
def environment(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> ApplicationConfiguration:
    """Paperless settings without a database, and a key that is not one."""
    settings = ApplicationConfiguration()
    monkeypatch.setattr(BaseConfig, "_get_config_instance", staticmethod(lambda: settings))
    for name in list(os.environ):
        if name.startswith("PAPERLESS_MISTRAL_"):
            monkeypatch.delenv(name)
    monkeypatch.setenv("PAPERLESS_MISTRAL_API_KEY", "not-a-key")
    monkeypatch.setenv("PAPERLESS_MISTRAL_LEDGER", str(tmp_path / "ledger.sqlite3"))
    monkeypatch.setattr(client.time, "sleep", lambda _seconds: None)
    return settings


def draw_page(path: Path, lines: list[str] = LINES, **save: Any) -> Path:
    image = Image.new("RGB", (1240, 1754), "white")
    draw = ImageDraw.Draw(image)
    for index, line in enumerate(lines):
        draw.text((120, 150 + index * 90), line, "black", ImageFont.load_default(44))
    image.save(path, dpi=(150, 150), **save)
    return path


@pytest.fixture
def scan(tmp_path: Path) -> Path:
    """Two scanned pages without any text layer."""
    pages = [draw_page(tmp_path / "one.png"), draw_page(tmp_path / "two.png", ["Seite zwei"])]
    path = tmp_path / "scan.pdf"
    path.write_bytes(img2pdf.convert([str(page) for page in pages]))
    return path


def page_json(index: int, lines: list[str]) -> dict[str, Any]:
    """A page as Mistral returns it, at another resolution than the scan."""
    blocks = [
        {
            "type": "text",
            "content": line,
            "top_left_x": 160,
            "top_left_y": 200 + row * 120,
            "bottom_right_x": 1100,
            "bottom_right_y": 270 + row * 120,
        }
        for row, line in enumerate(lines)
    ]
    return {
        "index": index,
        "markdown": "\n\n".join(lines),
        "dimensions": {"dpi": 200, "width": 1654, "height": 2339},
        "blocks": blocks,
    }


class Mistral:
    """Stands in for the API and records every request."""

    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self.urls: list[str] = []
        self.respond: Callable[[], httpx.Response] = lambda: self.pages(LINES, ["Seite zwei"])

    @staticmethod
    def pages(*pages: list[str]) -> httpx.Response:
        body = {"pages": [page_json(index, lines) for index, lines in enumerate(pages)]}
        return httpx.Response(200, json=body)

    def handle(self, request: httpx.Request) -> httpx.Response:
        import json

        self.urls.append(str(request.url))
        self.requests.append(json.loads(request.content))
        return self.respond()


@pytest.fixture(autouse=True)
def mistral(monkeypatch: pytest.MonkeyPatch) -> Iterator[Mistral]:
    server = Mistral()
    real = client.recognise
    transport = httpx.MockTransport(server.handle)
    monkeypatch.setattr(
        client, "recognise", lambda pdf, count, config: real(pdf, count, config, transport)
    )
    yield server
