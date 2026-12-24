"""OCRmyPDF engine that places text Mistral has already returned.

OCRmyPDF keeps the original page contents and adds only the invisible text, so pages are not
rasterised again.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING

from ocrmypdf import BoundingBox, OcrClass, OcrElement, hookimpl
from ocrmypdf.builtin_plugins.tesseract_ocr import TesseractOcrEngine
from ocrmypdf.pluginspec import OcrEngine, OrientationConfidence
from PIL import Image

from paperless_ocr_mistral import __version__
from paperless_ocr_mistral.client import Block, Page
from paperless_ocr_mistral.text import visual_lines

if TYPE_CHECKING:
    from ocrmypdf._options import OcrOptions

#: Results by input file. OCRmyPDF runs its pages in threads of this process.
_results: dict[str, dict[int, Page]] = {}


@contextmanager
def results_for(source: Path, pages: list[Page]) -> Iterator[None]:
    _results[str(source)] = {page.index: page for page in pages}
    try:
        yield
    finally:
        del _results[str(source)]


def page_element(page: Page | None, width: int, height: int, dpi: float, number: int) -> OcrElement:
    root = OcrElement(
        ocr_class=OcrClass.PAGE,
        bbox=BoundingBox(0, 0, width, height),
        dpi=dpi,
        page_number=number,
    )
    if page is None:
        return root
    scale_x = width / page.width if page.width else 1.0
    scale_y = height / page.height if page.height else 1.0
    blocks = page.blocks or [Block(page.markdown, 0, 0, width / scale_x, height / scale_y)]
    for block in blocks:
        left, right = (min(max(x * scale_x, 0), width) for x in (block.left, block.right))
        top, bottom = (min(max(y * scale_y, 0), height) for y in (block.top, block.bottom))
        if right - left < 1 or bottom - top < 1:
            continue
        lines = visual_lines(block.text, right - left, bottom - top)
        step = (bottom - top) / max(len(lines), 1)
        for index, line in enumerate(lines):
            line_top = top + index * step
            root.children.append(_line(line, left, line_top, right, line_top + step))
    return root


def _line(text: str, left: float, top: float, right: float, bottom: float) -> OcrElement:
    unit = (right - left) / len(text)
    words, position = [], 0
    for word in text.split(" "):
        start = left + position * unit
        box = BoundingBox(start, top, start + len(word) * unit, bottom)
        words.append(OcrElement(ocr_class=OcrClass.WORD, bbox=box, text=word))
        position += len(word) + 1
    return OcrElement(
        ocr_class=OcrClass.LINE, bbox=BoundingBox(left, top, right, bottom), children=words
    )


class MistralEngine(OcrEngine):
    @staticmethod
    def version() -> str:
        return __version__

    @staticmethod
    def creator_tag(options: OcrOptions) -> str:
        return f"Mistral OCR via paperless-ocr-mistral {__version__}"

    def __str__(self) -> str:
        return f"Mistral OCR {__version__}"

    @staticmethod
    def languages(options: OcrOptions) -> set[str]:
        # Mistral detects languages itself, so any configured language is acceptable.
        return set(options.languages)

    @staticmethod
    def get_orientation(input_file: Path, options: OcrOptions) -> OrientationConfidence:
        # Measures how a page lies. This is the only use of Tesseract, and it reads no text.
        return TesseractOcrEngine.get_orientation(input_file, options)

    @staticmethod
    def get_deskew(input_file: Path, options: OcrOptions) -> float:
        return TesseractOcrEngine.get_deskew(input_file, options)

    @staticmethod
    def supports_generate_ocr() -> bool:
        return True

    @staticmethod
    def generate_ocr(
        input_file: Path, options: OcrOptions, page_number: int = 0
    ) -> tuple[OcrElement, str]:
        with Image.open(input_file) as image:
            width, height = image.size
            dpi = float(image.info.get("dpi", (300, 300))[0])
        page = _results[str(options.input_file)].get(page_number)
        return page_element(page, width, height, dpi, page_number), page.markdown if page else ""

    @staticmethod
    def generate_hocr(
        input_file: Path, output_hocr: Path, output_text: Path, options: OcrOptions
    ) -> None:
        raise NotImplementedError

    @staticmethod
    def generate_pdf(
        input_file: Path, output_pdf: Path, output_text: Path, options: OcrOptions
    ) -> None:
        raise NotImplementedError


@hookimpl
def get_ocr_engine(options: OcrOptions | None) -> OcrEngine | None:
    """Serve only files with results. Every other OCRmyPDF call keeps its own engine."""
    if options is not None and str(options.input_file) in _results:
        return MistralEngine()
    return None
