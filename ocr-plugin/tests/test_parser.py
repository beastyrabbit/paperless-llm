from __future__ import annotations

import base64
import io
import logging
import subprocess
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
import pikepdf
import pytest
from conftest import LINES, Mistral, draw_page
from documents.parsers import ParseError
from ocrmypdf.builtin_plugins import tesseract_ocr
from paperless.models import ApplicationConfiguration
from paperless.parsers import ParserContext, ParserProtocol
from paperless.parsers.registry import get_parser_registry
from paperless.parsers.tesseract import RasterisedDocumentParser
from PIL import Image

from paperless_ocr_mistral import engine, images
from paperless_ocr_mistral import ledger as ledger_module
from paperless_ocr_mistral import parser as parser_module
from paperless_ocr_mistral.config import ledger_path
from paperless_ocr_mistral.ledger import Ledger
from paperless_ocr_mistral.parser import MIME_TYPES, PDF, MistralDocumentParser
from paperless_ocr_mistral.state import is_marker
from paperless_ocr_mistral.status import main


def pdftotext(path: Path, *options: str) -> str:
    command = ["pdftotext", *options, str(path), "-"]
    return subprocess.run(command, capture_output=True, text=True, check=True).stdout


def sent_pdf(mistral: Mistral) -> bytes:
    return base64.b64decode(mistral.requests[0]["document"]["document_url"].split(",")[1])


def latest() -> list[tuple[str, str, str, str]]:
    return Ledger(ledger_path()).unfinished()


def used() -> int:
    return Ledger(ledger_path()).used_today()


@pytest.fixture(autouse=True)
def no_tesseract(monkeypatch: pytest.MonkeyPatch) -> None:
    """Fails every test in which Paperless' own OCR would run."""

    def refuse(*_args: object, **_options: object) -> None:
        pytest.fail("Tesseract was used")

    monkeypatch.setattr(RasterisedDocumentParser, "parse", refuse)
    monkeypatch.setattr(tesseract_ocr.TesseractOcrEngine, "generate_hocr", staticmethod(refuse))
    monkeypatch.setattr(tesseract_ocr.TesseractOcrEngine, "generate_pdf", staticmethod(refuse))


@pytest.fixture
def stored(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Callable[[Path, str], Path]:
    """Puts a file where Paperless keeps its originals and gives the document a text."""

    def store(source: Path, content: str) -> Path:
        originals = tmp_path / "originals"
        originals.mkdir(exist_ok=True)
        monkeypatch.setattr(parser_module.settings, "ORIGINALS_DIR", originals)
        path = originals / "0000001.pdf"
        path.write_bytes(source.read_bytes())

        class Documents:
            @staticmethod
            def filter(checksum: str):
                assert checksum == parser_module.compute_checksum(path)
                return Documents

            @staticmethod
            def values_list(_field: str):
                return [(content,)]

        monkeypatch.setattr("documents.models.Document.objects", Documents)
        return path

    return store


# --- registration


def test_paperless_discovers_and_prefers_the_plugin(monkeypatch: pytest.MonkeyPatch) -> None:
    registry = get_parser_registry()
    for mime_type in MIME_TYPES:
        assert registry.get_parser_for_file(mime_type, "x") is MistralDocumentParser
        local = registry.get_parser_for_file(mime_type, "x", allow_remote=False)
        assert local is RasterisedDocumentParser
    # Without a key the plugin must not leave the document to Tesseract.
    monkeypatch.delenv("PAPERLESS_MISTRAL_API_KEY")
    assert registry.get_parser_for_file(PDF, "x") is MistralDocumentParser
    with MistralDocumentParser() as parser:
        assert isinstance(parser, ParserProtocol)


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("API_KEY", ""),
        ("PAGES_PER_DAY", "many"),
        ("ENDPOINT", "ftp://x"),
        ("ON_REQUEST", "yes"),
        ("ON_REQUEST", " "),
    ],
)
def test_document_waits_while_settings_are_unusable(
    scan: Path, mistral: Mistral, monkeypatch: pytest.MonkeyPatch, name: str, value: str
) -> None:
    monkeypatch.setenv(f"PAPERLESS_MISTRAL_{name}", value)
    with MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        assert parser.get_text().startswith(f"[OCR pending: PAPERLESS_MISTRAL_{name}")
        assert parser.get_thumbnail(scan, PDF).is_file()
    assert mistral.requests == []


# --- recognition


def test_scan_gets_text_and_a_searchable_archive_with_its_original_images(
    scan: Path, mistral: Mistral
) -> None:
    with MistralDocumentParser() as parser:
        parser.configure(ParserContext())
        parser.parse(scan, PDF)
        assert parser.get_text() == "\n\n".join([*LINES, "Seite zwei"])
        archive = parser.get_archive_path()
        assert archive is not None
        layer = pdftotext(archive, "-layout")
        for line in [*LINES, "Seite zwei"]:
            assert line in " ".join(layer.split())
        assert parser.get_page_count(scan, PDF) == 2
        thumbnail = parser.get_thumbnail(scan, PDF)
        with Image.open(thumbnail) as image:
            assert image.format == "WEBP"
        # The second page's words are on the second page, near the place Mistral reported.
        boxes = pdftotext(archive, "-bbox", "-f", "2", "-l", "2")
        assert "zwei" in boxes and "Rechnungsnummer" not in boxes
        with pikepdf.open(archive) as pdf:
            sizes = [(int(i.Width), int(i.Height)) for p in pdf.pages for i in p.images.values()]
        directory = archive.parent
    assert sizes == [(1240, 1754), (1240, 1754)]
    assert not directory.exists()
    request = mistral.requests[0]
    assert mistral.urls == ["https://api.mistral.ai/v1/ocr"]
    assert request["pages"] == [0, 1]
    assert request["document"]["document_url"].startswith("data:application/pdf;base64,")
    assert used() == 2
    assert latest() == []
    assert engine._results == {}


def test_text_layer_position_matches_the_scan(scan: Path) -> None:
    with MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        boxes = pdftotext(parser.get_archive_path(), "-bbox", "-l", "1")
    row = next(line for line in boxes.splitlines() if "Stadtwerke" in line)
    values = {part.split("=")[0]: part.split('"')[1] for part in row.split() if "=" in part}
    # 160/1654 of the page width and 200/2339 of its height, in points of a page at 150 dpi.
    assert float(values["xMin"]) == pytest.approx(160 / 1654 * 595.2, abs=6)
    assert float(values["yMin"]) == pytest.approx(200 / 2339 * 841.9, abs=20)


def test_pdf_with_text_is_read_by_mistral_and_keeps_its_own_text_layer(
    tmp_path: Path, scan: Path, mistral: Mistral
) -> None:
    with MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        digital = tmp_path / "digital.pdf"
        digital.write_bytes(parser.get_archive_path().read_bytes())
    mistral.respond = lambda: mistral.pages(["Neu gelesen"], ["Seite zwei"])
    with MistralDocumentParser() as parser:
        parser.parse(digital, PDF)
        assert parser.get_text() == "Neu gelesen\n\nSeite zwei"
        assert "RE-2026-0012" in pdftotext(parser.get_archive_path())
    assert len(mistral.requests) == 2


def test_scan_is_recognised_even_without_an_archive(scan: Path, mistral: Mistral) -> None:
    with MistralDocumentParser() as parser:
        parser.parse(scan, PDF, produce_archive=False)
        assert LINES[1] in parser.get_text()
        assert parser.get_archive_path() is None
    assert len(mistral.requests) == 1


def test_pages_beyond_the_limit_of_paperless_are_not_sent(
    tmp_path: Path, scan: Path, mistral: Mistral, environment: ApplicationConfiguration
) -> None:
    environment.pages = 1
    mistral.respond = lambda: mistral.pages(LINES)
    linked = tmp_path / "linked.pdf"
    with pikepdf.open(scan) as pdf:
        link = pikepdf.Dictionary(
            Type=pikepdf.Name.Annot,
            Subtype=pikepdf.Name.Link,
            Rect=[0, 0, 9, 9],
            Dest=[pdf.pages[1].obj, pikepdf.Name.Fit],
        )
        pdf.pages[0].Annots = pdf.make_indirect([link])
        pdf.save(linked)
    with MistralDocumentParser() as parser:
        parser.parse(linked, PDF)
        assert "Seite zwei" not in parser.get_text()
        with pikepdf.open(parser.get_archive_path()) as pdf:
            assert len(pdf.pages) == 2
    assert mistral.requests[0]["pages"] == [0]
    with pikepdf.open(io.BytesIO(sent_pdf(mistral))) as pdf:
        assert len(pdf.pages) == 1
        images = [o for o in pdf.objects if isinstance(o, pikepdf.Stream) and "/Width" in o]
        assert len(images) == 1


def test_limited_request_carries_no_object_of_the_original(
    tmp_path: Path, mistral: Mistral, environment: ApplicationConfiguration
) -> None:
    """Shared images, patterns and soft masks, and content that cannot be parsed."""
    path = tmp_path / "shared.pdf"
    with pikepdf.new() as pdf:
        secret = pdf.make_stream(b"SECRET" * 40)
        shared = pdf.make_indirect(
            pikepdf.Dictionary(
                {f"/{kind}": {"/Hidden": secret} for kind in ("XObject", "Pattern", "ExtGState")}
            )
        )
        for content in (b"0 0 9 9 re f ( <broken", b"/Hidden Do"):
            page = pdf.add_blank_page(page_size=(595, 842))
            page.obj.Resources = shared
            page.obj.Contents = pdf.make_stream(content)
        pdf.docinfo["/Title"] = "SECRET"
        pdf.save(path)
    environment.pages = 1
    environment.deskew = environment.rotate_pages = False
    mistral.respond = lambda: mistral.pages(LINES)
    with MistralDocumentParser() as parser:
        parser.parse(path, PDF)
    with pikepdf.open(io.BytesIO(sent_pdf(mistral))) as pdf:
        assert len(pdf.pages) == 1
        _, _, width, height = pdf.pages[0].mediabox
        assert float(width / height) == pytest.approx(595 / 842, rel=0.01)
        assert list(pdf.pages[0].Resources.keys()) in (["/XObject"], ["/ProcSet", "/XObject"])
        streams = [o.read_raw_bytes() for o in pdf.objects if isinstance(o, pikepdf.Stream)]
    # The page image, its placement and the cross-reference table of the new file.
    assert len(streams) == 3
    assert b"SECRET" not in b"".join(streams) + sent_pdf(mistral)


def test_nothing_is_sent_if_the_limit_cannot_be_applied(
    scan: Path,
    mistral: Mistral,
    environment: ApplicationConfiguration,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    environment.pages = 1

    def fail(*_args: object, **_options: object) -> None:
        raise subprocess.CalledProcessError(1, "pdftoppm")

    monkeypatch.setattr(parser_module.subprocess, "run", fail)
    monkeypatch.setattr(MistralDocumentParser, "_prepare", lambda self, path, *_: (path, 2))
    with MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        assert parser.get_text() == "[OCR blocked: the file could not be prepared]"
    assert mistral.requests == []


def test_sideways_scan_is_sent_upright(
    tmp_path: Path, mistral: Mistral, environment: ApplicationConfiguration
) -> None:
    environment.rotate_pages_threshold = 5
    lines = [f"{LINES[index % 3]} in der Zeile {index}" for index in range(16)]
    page = draw_page(tmp_path / "page.png", lines)
    with Image.open(page) as image:
        image.rotate(90, expand=True).save(tmp_path / "side.png", dpi=(150, 150))
    import img2pdf

    source = tmp_path / "side.pdf"
    source.write_bytes(img2pdf.convert(str(tmp_path / "side.png")))
    mistral.respond = lambda: mistral.pages(LINES)
    with MistralDocumentParser() as parser:
        parser.parse(source, PDF)
        thumbnail = parser.get_thumbnail(source, PDF)
        with Image.open(thumbnail) as image:
            assert image.height > image.width
    sent = tmp_path / "sent.pdf"
    sent.write_bytes(sent_pdf(mistral))
    with pikepdf.open(sent) as pdf:
        _, _, width, height = pdf.pages[0].mediabox
        upright = height > width
        assert upright != (int(pdf.pages[0].get("/Rotate", 0)) % 180 == 90)


@pytest.mark.parametrize(
    ("name", "mime_type", "options"),
    [
        ("a.png", "image/png", {}),
        ("a.jpg", "image/jpeg", {}),
        ("a.tiff", "image/tiff", {}),
        ("a.bmp", "image/bmp", {}),
        ("a.gif", "image/gif", {}),
        ("a.webp", "image/webp", {}),
        ("a.heic", "image/heic", {}),
    ],
)
def test_images(tmp_path: Path, mistral: Mistral, name: str, mime_type: str, options) -> None:
    from pillow_heif import register_heif_opener

    register_heif_opener()
    path = draw_page(tmp_path / name, **options)
    mistral.respond = lambda: mistral.pages(LINES)
    with MistralDocumentParser() as parser:
        assert parser.get_thumbnail(path, mime_type).is_file()
        parser.parse(path, mime_type)
        assert "Gesamtbetrag 1.234,56 EUR" in pdftotext(parser.get_archive_path(), "-layout")
        assert parser.extract_metadata(path, mime_type) == []


def test_tiff_with_pages_and_transparent_png(tmp_path: Path, mistral: Mistral) -> None:
    first = Image.new("RGB", (600, 800), "white")
    path = tmp_path / "pages.tiff"
    first.save(path, save_all=True, append_images=[first], dpi=(100, 100))
    with MistralDocumentParser() as parser:
        parser.parse(path, "image/tiff")
        with pikepdf.open(parser.get_archive_path()) as pdf:
            assert len(pdf.pages) == 2
    path = tmp_path / "clear.png"
    Image.new("RGBA", (600, 800), (0, 0, 0, 0)).save(path)
    mistral.respond = lambda: mistral.pages(LINES)
    with MistralDocumentParser() as parser:
        parser.parse(path, "image/png")
        assert parser.get_archive_path().is_file()


def test_oversized_images_are_refused_before_decoding(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "pages.tiff"
    first = Image.new("RGB", (100, 100), "white")
    first.save(path, save_all=True, append_images=[first] * 2)
    target = tmp_path / "out.pdf"
    assert images.image_to_pdf(path, target, None, 10_000) == 3
    monkeypatch.setattr(images, "_flatten", lambda _image: pytest.fail("decoded"))
    with pytest.raises(ValueError, match="too large"):
        images.image_to_pdf(path, target, None, 9_999)
    monkeypatch.undo()
    for name, value in (("MAX_FRAMES", 2), ("TOTAL_FACTOR", 2)):
        with monkeypatch.context() as patch, pytest.raises(ValueError, match="too large"):
            patch.setattr(images, name, value)
            images.image_to_pdf(path, target, None, 10_000)


# --- failures


def broken() -> httpx.Response:
    raise httpx.ReadTimeout("slow")


def unreachable() -> httpx.Response:
    raise httpx.ConnectError("down")


@pytest.mark.parametrize(
    ("respond", "requests", "pages", "state", "reason"),
    [
        (unreachable, 3, 0, "pending", "could not be reached"),
        (broken, 1, 2, "pending", "ReadTimeout"),
        (lambda: httpx.Response(429), 3, 0, "pending", "HTTP 429"),
        (lambda: httpx.Response(429, headers={"retry-after": "600"}), 1, 0, "pending", "HTTP 429"),
        (lambda: httpx.Response(401, text="secret body"), 1, 0, "pending", "HTTP 401"),
        (
            lambda: httpx.Response(307, headers={"location": "http://evil.test"}),
            1,
            0,
            "pending",
            "HTTP 307",
        ),
        (lambda: httpx.Response(422), 1, 0, "blocked", "HTTP 422"),
        (lambda: httpx.Response(503), 1, 2, "pending", "HTTP 503"),
        (lambda: httpx.Response(200, text="<html>"), 1, 2, "pending", "could not be read"),
        (lambda: httpx.Response(200, json={"pages": []}), 1, 2, "pending", "every page"),
        (lambda: Mistral.pages(LINES), 1, 2, "pending", "every page"),
    ],
)
def test_new_document_is_stored_and_waits(
    scan: Path,
    mistral: Mistral,
    caplog,
    respond,
    requests: int,
    pages: int,
    state: str,
    reason: str,
) -> None:
    mistral.respond = respond
    with caplog.at_level(logging.WARNING), MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        assert parser.get_text().startswith(f"[OCR {state}: ")
        assert reason in parser.get_text()
        assert is_marker(parser.get_text())
        assert parser.get_archive_path() is None
    assert len(mistral.requests) == requests
    assert used() == pages
    [(_, _, outcome, noted)] = latest()
    assert outcome == ("uncertain" if pages else "failed") and reason in noted
    assert "secret body" not in caplog.text and "not-a-key" not in caplog.text


def test_new_document_waits_for_a_request_if_told_to(
    scan: Path,
    mistral: Mistral,
    monkeypatch: pytest.MonkeyPatch,
    stored: Callable[[Path, str], Path],
) -> None:
    monkeypatch.setenv("PAPERLESS_MISTRAL_ON_REQUEST", "true")
    with MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        text = parser.get_text()
        assert parser.get_thumbnail(scan, PDF).is_file()
    assert text == "[OCR pending: waits for a request]"
    assert mistral.requests == []
    # The request is that Paperless processes the stored document again.
    with MistralDocumentParser() as parser:
        parser.parse(stored(scan, text), PDF)
        assert parser.get_text() == "\n\n".join([*LINES, "Seite zwei"])
    assert len(mistral.requests) == 1


def test_blank_document_is_finished(scan: Path, mistral: Mistral) -> None:
    mistral.respond = lambda: mistral.pages([""], [" "])
    with MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        assert parser.get_text() == "[OCR blank]"
    assert latest() == []


@pytest.mark.parametrize("respond", [unreachable, lambda: Mistral.pages([""], [""])])
def test_reprocessing_never_replaces_text_with_a_marker(
    scan: Path, mistral: Mistral, stored, respond
) -> None:
    mistral.respond = respond
    path = stored(scan, "Vorhandener Text")
    with MistralDocumentParser() as parser, pytest.raises(ParseError):
        parser.parse(path, PDF)


@pytest.mark.parametrize("content", ["", "[OCR pending: gestern]", "[OCR blank]"])
def test_reprocessing_finishes_or_updates_a_waiting_document(
    scan: Path, mistral: Mistral, stored, content: str
) -> None:
    path = stored(scan, content)
    ready = mistral.respond
    mistral.respond = unreachable
    with MistralDocumentParser() as parser:
        parser.parse(path, PDF)
        assert parser.get_text() == "[OCR pending: Mistral could not be reached]"
    mistral.respond = ready
    with MistralDocumentParser() as parser:
        parser.parse(path, PDF)
        assert LINES[1] in parser.get_text()


def test_result_that_never_reached_paperless_is_not_paid_for_every_hour(
    scan: Path, mistral: Mistral, stored
) -> None:
    path = stored(scan, "[OCR pending: gestern]")
    for expected in (LINES[1], "the last attempt broke off"):
        # Paperless fails while saving, so the marker is still there the next time.
        with MistralDocumentParser() as parser:
            parser.parse(path, PDF)
            assert expected in parser.get_text()
    assert len(mistral.requests) == 1


def test_document_that_looks_like_a_marker_is_finished(scan: Path, mistral: Mistral) -> None:
    mistral.respond = lambda: mistral.pages(["[OCR pending: x]"], [""])
    with MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        assert parser.get_text() == "> [OCR pending: x]"


def test_possibly_charged_attempts_wait_longer_and_end(
    scan: Path, mistral: Mistral, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = [datetime(2026, 12, 1, tzinfo=UTC)]

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return clock[0]

    monkeypatch.setattr(ledger_module, "datetime", Clock)
    mistral.respond = broken

    def attempt() -> str:
        with MistralDocumentParser() as parser:
            parser.parse(scan, PDF)
            return parser.get_text()

    for number, hours in enumerate(ledger_module.UNCERTAIN_WAIT, start=1):
        assert "ReadTimeout" in attempt()
        assert "wait until" in attempt()
        assert len(mistral.requests) == number
        clock[0] += timedelta(hours=hours)
    assert "ReadTimeout" in attempt()
    clock[0] += timedelta(days=30)
    text = attempt()
    assert text.startswith("[OCR blocked: 5 attempts") and "Checksum" in text
    assert len(mistral.requests) == 5
    assert main(["allow", text.split()[-1].rstrip("]")]) == 0
    mistral.respond = lambda: mistral.pages(LINES, ["Seite zwei"])
    assert LINES[1] in attempt()


def test_budget_is_shared_and_checked_before_sending(
    scan: Path, mistral: Mistral, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PAPERLESS_MISTRAL_PAGES_PER_DAY", "3")
    texts = []
    for _ in range(2):
        with MistralDocumentParser() as parser:
            parser.parse(scan, PDF)
            texts.append(parser.get_text())
    assert len(mistral.requests) == 1
    assert used() == 2
    assert "budget is used up" in texts[1]


def test_nothing_is_sent_without_a_usable_ledger(
    scan: Path, mistral: Mistral, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PAPERLESS_MISTRAL_LEDGER", "/nonexistent/ledger.sqlite3")
    with MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        assert parser.get_text() == "[OCR pending: the page ledger is not usable]"
    assert mistral.requests == []


def test_paid_text_survives_a_failed_archive(scan: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def fail(*_args: object) -> None:
        raise RuntimeError("renderer")

    monkeypatch.setattr(engine, "page_element", fail)
    with MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        assert LINES[1] in parser.get_text()
        assert parser.get_archive_path() is None
        assert parser.get_thumbnail(scan, PDF).is_file()
    assert used() == 2


def test_files_mistral_cannot_get_are_blocked(tmp_path: Path, mistral: Mistral) -> None:
    path = tmp_path / "broken.pdf"
    path.write_bytes(b"%PDF-1.4 broken")
    with MistralDocumentParser() as parser:
        parser.parse(path, PDF)
        assert parser.get_text() == "[OCR blocked: the file could not be prepared]"
    assert mistral.requests == []
