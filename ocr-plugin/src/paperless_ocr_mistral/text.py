"""Turns Mistral's Markdown into document text and into lines for the text layer."""

from __future__ import annotations

import math
import re
import textwrap

from paperless_ocr_mistral.client import Page

# Bounded, so that text full of brackets cannot make the search quadratic.
_IMAGE = re.compile(r"!\[[^\]\n]{0,300}\]\([^)\n]{0,300}\)")
_MARKERS = re.compile(r"^\s{0,3}(?:#{1,6}|>)\s+|\*\*|__|`", re.MULTILINE)


def document_text(pages: list[Page]) -> str:
    """Join the pages. Tables stay Markdown tables, references to page images disappear."""
    parts = (re.sub(r"\n{3,}", "\n\n", _IMAGE.sub("", page.markdown)).strip() for page in pages)
    return "\n\n".join(part for part in parts if part)


def _is_table_rule(line: str) -> bool:
    """Recognise the ``| --- | ---: |`` line below a table header."""
    return "--" in line and not line.strip("|:- \t")


def visual_lines(markdown: str, width: float, height: float) -> list[str]:
    """Split a block into about as many lines as it has on the page.

    Mistral returns one box per paragraph and does not say where its lines break.
    """
    text = _MARKERS.sub("", _IMAGE.sub("", markdown))
    lines = [
        " ".join(line.replace("|", " ").split())
        for line in text.splitlines()
        if not _is_table_rule(line)
    ]
    lines = [line for line in lines if line]
    if len(lines) != 1 or width <= 0:
        return lines
    # A character is about half as wide as its line is high.
    count = max(1, round(math.sqrt(0.5 * len(lines[0]) * height / width)))
    return textwrap.wrap(lines[0], math.ceil(len(lines[0]) / count) + 5) if count > 1 else lines
