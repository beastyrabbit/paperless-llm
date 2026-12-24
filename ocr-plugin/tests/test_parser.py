from __future__ import annotations

import base64
import io
import logging
import subprocess
from pathlib import Path

import httpx
import pikepdf
import pytest
from conftest import LINES, Mistral, draw_page
from documents.parsers import ParseError
from paperless.models import ApplicationConfiguration
from paperless.parsers import ParserContext, ParserProtocol
from paperless.parsers.registry import get_parser_registry
from paperless.parsers.tesseract import RasterisedDocumentParser
from PIL import Image

from paperless_ocr_mistral import engine, images
from paperless_ocr_mistral import parser as parser_module
from paperless_ocr_mistral.config import ledger_path
from paperless_ocr_mistral.ledger import Ledger
from paperless_ocr_mistral.parser import MIME_TYPES, PDF, MistralDocumentParser


def pdftotext(path: Path, *options: str) -> str:
    command = ["pdftotext", *options, str(path), "-"]
    return subprocess.run(command, capture_output=True, text=True, check=True).stdout


def sent_pdf(mistral: Mistral) -> bytes:
    return base64.b64decode(mistral.requests[0]["document"]["document_url"].split(",")[1])


def latest() -> list[tuple[str, str, str, str]]:
    return Ledger(ledger_path()).not_by_mistral()


def used() -> int:
    return Ledger(ledger_path()).used_today()


@pytest.fixture
def tesseract(monkeypatch: pytest.MonkeyPatch) -> list[Path]:
    """Replaces the slow engine and records its calls."""
    calls: list[Path] = []

    def parse(self, document_path, mime_type, *, produce_archive=True):
        calls.append(document_path)
        self.text = "Text von Tesseract"
        if produce_archive:
            self.archive_path = self.tempdir / "archive.pdf"
            with pikepdf.new() as pdf:
                pdf.add_blank_page()
                pdf.save(self.archive_path)

    monkeypatch.setattr(RasterisedDocumentParser, "parse", parse)
    return calls


# --- registration


def test_paperless_discovers_and_prefers_the_plugin(monkeypatch: pytest.MonkeyPatch) -> None:
    registry = get_parser_registry()
    for mime_type in MIME_TYPES:
        assert registry.get_parser_for_file(mime_type, "x") is MistralDocumentParser
        local = registry.get_parser_for_file(mime_type, "x", allow_remote=False)
        assert local is RasterisedDocumentParser
    monkeypatch.delenv("PAPERLESS_MISTRAL_API_KEY")
    assert registry.get_parser_for_file(PDF, "x") is RasterisedDocumentParser
    with MistralDocumentParser() as parser:
        assert isinstance(parser, ParserProtocol)


def test_declines_when_ocr_is_off_or_a_setting_is_wrong(
    environment: ApplicationConfiguration, monkeypatch: pytest.MonkeyPatch, caplog
) -> None:
    environment.mode = "off"
    assert MistralDocumentParser.score(PDF, "x") is None
    environment.mode = "auto"
    assert MistralDocumentParser.score(PDF, "x") == 30
    monkeypatch.setenv("PAPERLESS_MISTRAL_PAGES_PER_DAY", "many")
    with caplog.at_level(logging.ERROR):
        assert MistralDocumentParser.score(PDF, "x") is None
    assert "PAPERLESS_MISTRAL_PAGES_PER_DAY" in caplog.text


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


def test_pdf_with_text_stays_local(tmp_path: Path, scan: Path, mistral: Mistral) -> None:
    with MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        digital = tmp_path / "digital.pdf"
        digital.write_bytes(parser.get_archive_path().read_bytes())
    mistral.requests.clear()
    with MistralDocumentParser() as parser:
        parser.parse(digital, PDF, produce_archive=False)
        assert "RE-2026-0012" in parser.get_text()
        assert parser.get_archive_path() is None
    with MistralDocumentParser() as parser:
        parser.parse(digital, PDF)
        assert "RE-2026-0012" in parser.get_text()
        assert parser.get_archive_path().is_file()
    assert mistral.requests == []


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
    tesseract: list[Path],
    environment: ApplicationConfiguration,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    environment.pages = 1

    def fail(*_args: object, **_options: object) -> None:
        raise subprocess.CalledProcessError(1, "pdftoppm")

    monkeypatch.setattr(parser_module.subprocess, "run", fail)
    monkeypatch.setattr(MistralDocumentParser, "_prepare", lambda self, path, *_: (path, 2))
    monkeypatch.setattr(parser_module, "pdf_born_digital_text", lambda *_, **__: (None, False))
    with MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        assert parser.get_text() == "Text von Tesseract"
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
    ("respond", "requests", "pages", "reason"),
    [
        (unreachable, 3, 0, "could not be reached"),
        (broken, 1, 2, "ReadTimeout"),
        (lambda: httpx.Response(429), 3, 0, "HTTP 429"),
        (lambda: httpx.Response(429, headers={"retry-after": "600"}), 1, 0, "HTTP 429"),
        (lambda: httpx.Response(401, text="secret body"), 1, 0, "HTTP 401"),
        (lambda: httpx.Response(307, headers={"location": "http://evil.test"}), 1, 0, "HTTP 307"),
        (lambda: httpx.Response(503), 1, 2, "HTTP 503"),
        (lambda: httpx.Response(200, text="<html>"), 1, 2, "could not be read"),
        (lambda: httpx.Response(200, json={"pages": []}), 1, 2, "every page"),
        (lambda: Mistral.pages(LINES), 1, 2, "every page"),
        (lambda: Mistral.pages([""], [" "]), 1, 2, "no text"),
    ],
)
def test_tesseract_takes_over(
    scan: Path,
    mistral: Mistral,
    tesseract: list[Path],
    caplog,
    respond,
    requests: int,
    pages: int,
    reason: str,
) -> None:
    mistral.respond = respond
    with caplog.at_level(logging.WARNING), MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        assert parser.get_text() == "Text von Tesseract"
        assert parser.get_archive_path().is_file()
    assert tesseract == [scan]
    assert len(mistral.requests) == requests
    assert used() == pages
    [(_, _, outcome, noted)] = latest()
    assert outcome == "tesseract" and reason in noted
    assert reason in caplog.text
    assert "secret body" not in caplog.text and "not-a-key" not in caplog.text


def test_budget_is_shared_and_checked_before_sending(
    scan: Path, mistral: Mistral, tesseract: list[Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PAPERLESS_MISTRAL_PAGES_PER_DAY", "3")
    for _ in range(2):
        with MistralDocumentParser() as parser:
            parser.parse(scan, PDF)
    assert len(mistral.requests) == 1
    assert len(tesseract) == 1
    assert used() == 2
    assert "budget" in latest()[0][3]


def test_nothing_is_sent_without_a_usable_ledger(
    scan: Path, mistral: Mistral, tesseract: list[Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PAPERLESS_MISTRAL_LEDGER", "/nonexistent/ledger.sqlite3")
    with MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        assert parser.get_text() == "Text von Tesseract"
    assert mistral.requests == []


def test_abort_mode_and_double_failure_raise(
    scan: Path, mistral: Mistral, tesseract: list[Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    mistral.respond = lambda: httpx.Response(503)
    monkeypatch.setattr(RasterisedDocumentParser, "get_text", lambda self: "")
    with MistralDocumentParser() as parser, pytest.raises(ParseError, match="no text either"):
        parser.parse(scan, PDF)
    monkeypatch.setenv("PAPERLESS_MISTRAL_FALLBACK", "abort")
    tesseract.clear()
    with MistralDocumentParser() as parser, pytest.raises(ParseError, match="HTTP 503"):
        parser.parse(scan, PDF)
    assert tesseract == []


def test_paid_text_survives_a_failed_archive(
    scan: Path, tesseract: list[Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    def fail(*_args: object) -> None:
        raise RuntimeError("renderer")

    monkeypatch.setattr(engine, "page_element", fail)
    with MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        assert LINES[1] in parser.get_text()
        assert parser.get_archive_path().name == "archive-tesseract.pdf"
    assert used() == 2


def test_real_tesseract_fallback(scan: Path, mistral: Mistral) -> None:
    mistral.respond = lambda: httpx.Response(503)
    with MistralDocumentParser() as parser:
        parser.parse(scan, PDF)
        assert "1.234,56" in parser.get_text()
        assert "1.234,56" in pdftotext(parser.get_archive_path())
