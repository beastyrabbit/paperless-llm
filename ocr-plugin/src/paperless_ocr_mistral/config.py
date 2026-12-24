"""Settings, read from the environment for every document."""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

PREFIX = "PAPERLESS_MISTRAL_"


class ConfigError(ValueError):
    """A setting has an unusable value."""


@dataclass(frozen=True)
class Config:
    api_key: str = field(repr=False)
    endpoint: str
    model: str
    timeout: float
    pages_per_day: int
    fallback: str
    ledger: Path


def _number(env: Mapping[str, str], name: str, default: int, minimum: int) -> int:
    raw = env.get(PREFIX + name, "").strip()
    if not raw:
        return default
    if not raw.isdecimal() or int(raw) < minimum:
        raise ConfigError(f"{PREFIX}{name} must be a whole number of at least {minimum}")
    return int(raw)


def ledger_path(env: Mapping[str, str] = os.environ) -> Path:
    if path := env.get(PREFIX + "LEDGER", "").strip():
        return Path(path)
    return Path(env.get("PAPERLESS_DATA_DIR") or "/usr/src/paperless/data") / "mistral-ocr.sqlite3"


def load(env: Mapping[str, str] = os.environ) -> Config | None:
    """Return the settings, or None without an API key. Raise ConfigError for bad values."""
    api_key = env.get(PREFIX + "API_KEY", "").strip()
    if not api_key:
        return None
    endpoint = env.get(PREFIX + "ENDPOINT", "").strip() or "https://api.mistral.ai"
    parts = urlsplit(endpoint)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username:
        raise ConfigError(f"{PREFIX}ENDPOINT must be an http(s) URL without credentials")
    fallback = env.get(PREFIX + "FALLBACK", "").strip().lower() or "tesseract"
    if fallback not in ("tesseract", "abort"):
        raise ConfigError(f"{PREFIX}FALLBACK must be tesseract or abort")
    return Config(
        api_key=api_key,
        endpoint=endpoint.rstrip("/").removesuffix("/v1"),
        model=env.get(PREFIX + "MODEL", "").strip() or "mistral-ocr-latest",
        timeout=_number(env, "TIMEOUT", 300, 1),
        pages_per_day=_number(env, "PAGES_PER_DAY", 100, 0),
        fallback=fallback,
        ledger=ledger_path(env),
    )
