from __future__ import annotations

import time

import pytest

from paperless_ocr_mistral.client import Page
from paperless_ocr_mistral.config import ConfigError, load
from paperless_ocr_mistral.ledger import BudgetExhausted, Ledger
from paperless_ocr_mistral.state import BLANK, PENDING, is_marker, marker
from paperless_ocr_mistral.status import main
from paperless_ocr_mistral.text import document_text, visual_lines

KEY = {"PAPERLESS_MISTRAL_API_KEY": "k"}


def test_defaults_and_overrides() -> None:
    with pytest.raises(ConfigError, match="API_KEY"):
        load({})
    config = load(KEY)
    assert config.pages_per_day == 500
    assert str(config.ledger) == "/usr/src/paperless/data/mistral-ocr.sqlite3"
    assert "'k'" not in repr(config)
    custom = load(KEY | {"PAPERLESS_MISTRAL_ENDPOINT": "http://ocr.local:8080/v1/"})
    assert custom.endpoint == "http://ocr.local:8080"


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("ENDPOINT", "ftp://x"),
        ("ENDPOINT", "https://user:pw@x"),
        ("TIMEOUT", "0"),
        ("PAGES_PER_DAY", "-1"),
    ],
)
def test_rejects_unusable_values(name: str, value: str) -> None:
    with pytest.raises(ConfigError, match=name):
        load(KEY | {f"PAPERLESS_MISTRAL_{name}": value})


def test_text_keeps_tables_and_drops_image_references() -> None:
    pages = [
        Page(0, "# Rechnung\n\n![img-0.jpeg](img-0.jpeg)\n\n| a | b |\n| --- | --- |\n| 1 | 2 |"),
        Page(1, "  "),
        Page(2, "Ende"),
    ]
    assert document_text(pages) == "# Rechnung\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nEnde"
    table = "| **Menge** | Preis |\n| --- | ---: |\n| 1 | 2,50 |"
    assert visual_lines(table, 500, 60) == ["Menge Preis", "1 2,50"]


def test_hostile_text_is_processed_in_linear_time() -> None:
    start = time.perf_counter()
    for text in ("| " + "--|" * 100_000 + "x", "![" * 100_000, "-" * 200_000 + "x", " " * 200_000):
        visual_lines(text, 500, 60)
        document_text([Page(0, text)])
    assert time.perf_counter() - start < 5


def test_paragraph_is_split_into_its_visual_lines() -> None:
    paragraph = "Wort " * 60
    lines = visual_lines(paragraph, 1000, 100)
    assert 3 <= len(lines) <= 5
    assert " ".join(lines) == paragraph.strip()
    assert visual_lines("Kurz", 200, 30) == ["Kurz"]


def test_ledger_counts_until_released(tmp_path, monkeypatch, capsys) -> None:
    ledger = Ledger(tmp_path / "l.sqlite3")
    run = ledger.reserve("aa", 3, 4)
    with pytest.raises(BudgetExhausted, match="3 of 4"):
        ledger.reserve("bb", 2, 4)
    ledger.finish(run, "failed", "HTTP 429", free=True)
    assert ledger.used_today() == 0
    ledger.finish(ledger.reserve("bb", 4, 4), "done")
    monkeypatch.setenv("PAPERLESS_MISTRAL_LEDGER", str(ledger.path))
    assert main([]) == 0
    output = capsys.readouterr().out
    assert "counted today (UTC): 4" in output and "HTTP 429" in output and "bb" not in output
    ledger.finish(ledger.reserve("aa", 0, 4), "done")
    assert ledger.unfinished() == []
    assert main(["allow", "bb"]) == 1
    assert main(["drop"]) == 2


def test_large_document_may_use_an_untouched_day_alone(tmp_path) -> None:
    ledger = Ledger(tmp_path / "l.sqlite3")
    ledger.reserve("aa", 9, 4)
    with pytest.raises(BudgetExhausted):
        ledger.reserve("bb", 9, 4)
    with pytest.raises(BudgetExhausted):
        Ledger(tmp_path / "zero.sqlite3").reserve("aa", 1, 0)


def test_markers() -> None:
    for text in ("", None, " \n", marker(BLANK), marker(PENDING, "two\nlines")):
        assert is_marker(text)
    for text in ("Rechnung", "[OCR pending] Rechnung", "[OCR pending: x]\nRechnung"):
        assert not is_marker(text)
