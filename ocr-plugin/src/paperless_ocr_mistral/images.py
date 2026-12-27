"""Wraps image files in a PDF, so that everything after this step handles one format."""

from __future__ import annotations

from pathlib import Path

import img2pdf
from PIL import Image, ImageOps, ImageSequence

A4_WIDTH_INCHES = 21 / 2.54
#: Mistral accepts no more pages than this.
MAX_FRAMES = 1000
#: Used unless Paperless sets PAPERLESS_OCR_MAX_IMAGE_PIXELS. Pillow refuses larger images too.
MAX_PIXELS = 178_956_970
#: All frames together may have this many times the pixels of the largest allowed image.
TOTAL_FACTOR = 20


def image_to_pdf(
    source: Path, target: Path, default_dpi: int | None, max_pixels: float | None = None
) -> int:
    """Write ``source`` as a PDF and return the number of pages.

    Raise ValueError for oversized images, before their pixels are decoded.
    """
    limit = max_pixels if max_pixels and max_pixels > 0 else MAX_PIXELS
    total = 0
    try:
        from pillow_heif import register_heif_opener

        register_heif_opener()
    except ImportError:
        pass
    pages: list[str] = []
    with Image.open(source) as image:
        dpi = _dpi(image, default_dpi)
        # Only TIFF stores document pages as frames. Elsewhere frames are an animation.
        frames = ImageSequence.Iterator(image) if image.format == "TIFF" else [image]
        for index, frame in enumerate(frames):
            pixels = frame.width * frame.height
            total += pixels
            if index >= MAX_FRAMES or pixels > limit or total > limit * TOTAL_FACTOR:
                raise ValueError("the image is too large")
            upright = ImageOps.exif_transpose(frame)
            if (
                image.format == "JPEG"
                and upright.size == frame.size
                and frame.mode in ("L", "RGB")
                and not frame.getexif().get(0x0112, 1) > 1
            ):
                pages.append(str(source))
                continue
            page = target.with_name(f"{target.stem}-{index}.png")
            _flatten(upright).save(page, "PNG")
            pages.append(str(page))
    layout = img2pdf.get_fixed_dpi_layout_fun((dpi, dpi))
    with target.open("wb") as output:
        img2pdf.convert(pages, layout_fun=layout, outputstream=output)
    return len(pages)


def _dpi(image: Image.Image, default: int | None) -> float:
    stored = image.info.get("dpi", (0, 0))[0]
    if stored >= 70:
        return float(stored)
    return float(default or max(70, round(image.width / A4_WIDTH_INCHES)))


def _flatten(image: Image.Image) -> Image.Image:
    if image.mode in ("1", "L", "RGB"):
        return image
    if "A" not in image.getbands() and "transparency" not in image.info:
        return image.convert("RGB")
    rgba = image.convert("RGBA")
    page = Image.new("RGB", image.size, "white")
    page.paste(rgba, mask=rgba.getchannel("A"))
    return page
