"""The Paperless-ngx parser."""

from __future__ import annotations

import logging
import shutil
import sqlite3
import subprocess
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING, Any, Self

import img2pdf
import ocrmypdf
from django.conf import settings
from documents.parsers import ParseError, make_thumbnail_from_pdf
from documents.utils import compute_checksum
from paperless.config import OCR_RESERVED_USER_ARGS, OcrConfig
from paperless.parsers.utils import (
    extract_pdf_metadata,
    get_page_count_for_pdf,
    pdf_born_digital_text,
)

from paperless_ocr_mistral import __version__, client
from paperless_ocr_mistral.client import OcrFailed, Page
from paperless_ocr_mistral.config import Config, ConfigError, load
from paperless_ocr_mistral.engine import results_for
from paperless_ocr_mistral.images import image_to_pdf
from paperless_ocr_mistral.ledger import BudgetExhausted, GivenUp, Ledger, TooSoon
from paperless_ocr_mistral.state import BLANK, BLOCKED, NOT_REQUESTED, PENDING, is_marker, marker
from paperless_ocr_mistral.text import document_text

if TYPE_CHECKING:
    import datetime
    from types import TracebackType

    from paperless.parsers import MetadataEntry, ParserContext

logger = logging.getLogger("paperless.parsing.mistral")

PDF = "application/pdf"
MIME_TYPES = {
    PDF: ".pdf",
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/tiff": ".tiff",
    "image/bmp": ".bmp",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/heic": ".heic",
}
#: Above every parser that Paperless ships.
SCORE = 30


def _stored_text(path: Path) -> list[str] | None:
    """The text Paperless has for this file, or None for a new document."""
    if not path.resolve().is_relative_to(Path(settings.ORIGINALS_DIR).resolve()):
        return None
    from documents.models import Document

    stored = Document.objects.filter(checksum=compute_checksum(path)).values_list("content")
    return [content for (content,) in stored]


def _may_replace_text(path: Path) -> bool:
    """True for a new document, and for a stored one that is still waiting for its text."""
    stored = _stored_text(path)
    return stored is None or (bool(stored) and all(is_marker(content) for content in stored))


def _still_waiting(path: Path) -> bool:
    """True for a stored document that has not received any result yet."""
    stored = _stored_text(path) or []
    return any(is_marker(content) and content.strip() != marker(BLANK) for content in stored)


class MistralDocumentParser:
    name = "Mistral OCR"
    version = __version__
    author = "beastyrabbit"
    url = "https://github.com/beastyrabbit/paperless-llm"
    #: Lets Paperless exclude this parser where remote processing is not wanted.
    uses_remote_service = True

    @classmethod
    def supported_mime_types(cls) -> dict[str, str]:
        return MIME_TYPES

    @classmethod
    def score(cls, mime_type: str, filename: str, path: Path | None = None) -> int | None:
        # Claimed even if Mistral cannot be used right now. If this parser stepped aside,
        # Paperless would read the document with Tesseract.
        return SCORE if mime_type in MIME_TYPES else None

    @property
    def can_produce_archive(self) -> bool:
        return True

    @property
    def requires_pdf_rendition(self) -> bool:
        return False

    def __init__(self, logging_group: object | None = None) -> None:
        settings.SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
        self._dir = Path(tempfile.mkdtemp(prefix="paperless-mistral-", dir=settings.SCRATCH_DIR))
        self._text = ""
        self._archive: Path | None = None

    def __enter__(self) -> Self:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: TracebackType | None,
    ) -> None:
        shutil.rmtree(self._dir, ignore_errors=True)

    def configure(self, context: ParserContext) -> None:
        pass

    def parse(self, document_path: Path, mime_type: str, *, produce_archive: bool = True) -> None:
        path = Path(document_path)
        ocr = OcrConfig()
        try:
            config = load()
            if config.on_request and _stored_text(path) is None:
                self._text = marker(PENDING, NOT_REQUESTED)
                return
            source, pages = self._recognise(path, mime_type, config, ocr)
        except ConfigError as error:
            self._postpone(path, PENDING, str(error))
            return
        except OcrFailed as error:
            self._postpone(path, BLOCKED if error.final else PENDING, error.reason)
            return
        self._text = document_text(pages)
        if not self._text:
            if not _may_replace_text(path):
                raise ParseError("Mistral found no text. The existing text stays")
            self._text = marker(BLANK)
        elif is_marker(self._text):
            # A page that prints such a line would otherwise be read and paid for every hour.
            self._text = f"> {self._text}"
        if produce_archive:
            self._build_archive(path, mime_type, source, pages, ocr)

    def _postpone(self, path: Path, state: str, reason: str) -> None:
        """Let a new document in without text. Never replace text that is already there."""
        logger.warning("Mistral OCR is %s: %s", state, reason)
        if not _may_replace_text(path):
            raise ParseError(f"Mistral OCR is {state}: {reason}")
        self._text = marker(state, reason)

    def _recognise(
        self, path: Path, mime_type: str, config: Config, ocr: OcrConfig
    ) -> tuple[Path, list[Page]]:
        """Return the PDF that belongs to the pages, and the pages. Raise OcrFailed otherwise."""
        try:
            source, count = self._prepare(path, mime_type, ocr)
            sent = source
            if ocr.pages and 0 < ocr.pages < count:
                count = ocr.pages
                sent = self._first_pages(source, count)
        except Exception as error:
            logger.warning("Could not prepare the file for Mistral (%s)", type(error).__name__)
            raise OcrFailed("the file could not be prepared", final=True) from error
        ledger = Ledger(config.ledger)
        run = self._reserve(ledger, path, count, config)
        try:
            pages = client.recognise(sent.read_bytes(), count, config)
        except OcrFailed as error:
            outcome = "uncertain" if error.billable else "failed"
            self._finish(ledger, run, outcome, error.reason, free=not error.billable)
            raise
        self._finish(ledger, run, "done")
        logger.info("Mistral recognised %d pages", len(pages))
        return source, pages

    @staticmethod
    def _reserve(ledger: Ledger, path: Path, count: int, config: Config) -> int:
        checksum = compute_checksum(path)
        try:
            if _still_waiting(path):
                ledger.mark_lost(checksum)
            return ledger.reserve(checksum, count, config.pages_per_day)
        except BudgetExhausted as error:
            raise OcrFailed(f"the daily page budget is used up ({error})") from error
        except TooSoon as error:
            raise OcrFailed(str(error)) from error
        except GivenUp as error:
            raise OcrFailed(f"{error}. Checksum {checksum}", final=True) from error
        except (sqlite3.Error, OSError) as error:
            # Without the ledger the budget cannot be enforced, so nothing is sent.
            logger.error("The page ledger %s is not usable: %s", ledger.path, error)
            raise OcrFailed("the page ledger is not usable") from error

    @staticmethod
    def _finish(
        ledger: Ledger, run: int, outcome: str, reason: str | None = None, *, free: bool = False
    ) -> None:
        try:
            ledger.finish(run, outcome, reason, free=free)
        except sqlite3.Error as error:
            # The reservation stands. A result that is already paid for must not be lost.
            logger.warning("Could not update the page ledger: %s", error)

    def _first_pages(self, source: Path, count: int) -> Path:
        """Render the pages that may be sent into a new PDF.

        Pages of one PDF can share objects, so cutting it could leave parts of the others in it.
        A failure here means that nothing is sent.
        """
        images = self._dir / "first-pages"
        images.mkdir()
        # The longer side gets 3000 pixels, about 250 dpi for A4, whatever size the page claims.
        command = ["pdftoppm", "-cropbox", "-jpeg", "-jpegopt", "quality=90", "-scale-to", "3000"]
        command += ["-f", "1", "-l", str(count), str(source), str(images / "page")]
        subprocess.run(command, check=True, capture_output=True, timeout=60 + 30 * count)
        files = sorted(images.iterdir())
        if len(files) != count:
            raise ValueError("not every page could be rendered")
        target = self._dir / "first-pages.pdf"
        with target.open("wb") as output:
            img2pdf.convert(
                [str(file) for file in files],
                layout_fun=img2pdf.get_fixed_dpi_layout_fun((250, 250)),
                outputstream=output,
            )
        return target

    def _prepare(self, path: Path, mime_type: str, ocr: OcrConfig) -> tuple[Path, int]:
        """Convert images to PDF and straighten the pages as Paperless is configured to."""
        source = path
        if mime_type == PDF:
            count = get_page_count_for_pdf(path, log=logger)
        else:
            source = self._dir / "image.pdf"
            count = image_to_pdf(path, source, ocr.image_dpi, ocr.max_image_pixel)
        if not count:
            raise ValueError("unknown page count")
        if not (ocr.deskew or ocr.rotate):
            return source, count
        straight = self._dir / "straight.pdf"
        try:
            # Mistral's coordinates refer to the file it receives, so this has to happen first.
            # Without results the engine adds no text. It only measures how the pages lie.
            with results_for(source, []):
                ocrmypdf.ocr(
                    source,
                    straight,
                    **self._common(ocr),
                    output_type="pdf",
                    mode="skip",
                    pdf_renderer="fpdf2",
                    plugins=["paperless_ocr_mistral.engine"],
                    deskew=ocr.deskew,
                    rotate_pages=ocr.rotate,
                    rotate_pages_threshold=ocr.rotate_threshold,
                )
        except Exception as error:
            logger.warning("Pages are not straightened (%s)", type(error).__name__)
            return source, count
        return straight, count

    @staticmethod
    def _common(ocr: OcrConfig) -> dict[str, Any]:
        options: dict[str, Any] = {
            "use_threads": True,
            "jobs": settings.THREADS_PER_WORKER,
            "language": ocr.language,
            "progress_bar": False,
        }
        if ocr.max_image_pixel is not None and ocr.max_image_pixel >= 0:
            options["max_image_mpixels"] = ocr.max_image_pixel / 1_000_000
        return options

    def _build_archive(
        self, path: Path, mime_type: str, source: Path, pages: list[Page], ocr: OcrConfig
    ) -> None:
        target = self._dir / "archive.pdf"
        options = self._common(ocr) | {"output_type": ocr.output_type}
        if "pdfa" in ocr.output_type:
            options["color_conversion_strategy"] = ocr.color_conversion_strategy
        options |= {
            key: value
            for key, value in (ocr.user_args or {}).items()
            if key not in OCR_RESERVED_USER_ARGS
        }
        has_text = mime_type == PDF and pdf_born_digital_text(path, log=logger)[1]
        options |= {
            # Pages with their own text keep it. On scans, "redo" also replaces the invisible
            # text of an earlier OCR run and leaves everything visible alone.
            "mode": "skip" if has_text else "redo",
            "pdf_renderer": "fpdf2",
            "plugins": ["paperless_ocr_mistral.engine"],
        }
        try:
            with results_for(source, pages):
                ocrmypdf.ocr(source, target, **options)
            self._archive = target
        except Exception as error:
            # The recognised text matters more than the archive file.
            logger.warning("No archive file (%s: %s)", type(error).__name__, error)

    def get_text(self) -> str:
        return self._text

    def get_date(self) -> datetime.datetime | None:
        return None

    def get_archive_path(self) -> Path | None:
        return self._archive

    def get_thumbnail(self, document_path: Path, mime_type: str) -> Path:
        source = self._archive or Path(document_path)
        if self._archive is None and mime_type != PDF:
            source = self._dir / "thumbnail.pdf"
            ocr = OcrConfig()
            image_to_pdf(Path(document_path), source, ocr.image_dpi, ocr.max_image_pixel)
        return make_thumbnail_from_pdf(source, self._dir)

    def get_page_count(self, document_path: Path, mime_type: str) -> int | None:
        return get_page_count_for_pdf(Path(document_path), log=logger) if mime_type == PDF else None

    def extract_metadata(self, document_path: Path, mime_type: str) -> list[MetadataEntry]:
        return extract_pdf_metadata(Path(document_path), log=logger) if mime_type == PDF else []
