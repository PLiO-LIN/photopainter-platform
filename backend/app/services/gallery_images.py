"""Compact, aspect-preserving images used by the album photo wall.

Gallery pages show many photos at once, often over a slow connection. Serving
full previews there makes a wall of tall portraits needlessly large. These
derivatives are rendered from an already-normalised preview, keep its exact
ratio, and stay sharp at the largest wall column on a 2x display.

The cache is per-process and bounded by bytes. Its key includes the immutable
stored-preview id and checksum, so replacing a preview can never reuse an old
derivative. HTTP clients may cache a derivative privately for one day.
"""
from __future__ import annotations

import io
import threading
from collections import OrderedDict
from collections.abc import Callable

from PIL import Image

GALLERY_MAX_EDGE = 960
GALLERY_WEBP_QUALITY = 78
GALLERY_CACHE_MAX_BYTES = 32 * 1024 * 1024

_cache: OrderedDict[tuple[str, str], bytes] = OrderedDict()
_cache_bytes = 0
_cache_lock = threading.Lock()


def _cached(key: tuple[str, str]) -> bytes | None:
    with _cache_lock:
        value = _cache.get(key)
        if value is not None:
            _cache.move_to_end(key)
        return value


def _remember(key: tuple[str, str], value: bytes) -> None:
    global _cache_bytes
    if len(value) > GALLERY_CACHE_MAX_BYTES:
        return
    with _cache_lock:
        previous = _cache.get(key)
        if previous is not None:
            _cache_bytes -= len(previous)
        _cache[key] = value
        _cache.move_to_end(key)
        _cache_bytes += len(value)
        while _cache_bytes > GALLERY_CACHE_MAX_BYTES:
            _, discarded = _cache.popitem(last=False)
            _cache_bytes -= len(discarded)


def clear_gallery_cache() -> None:
    """Reset the process cache. Intended for tests."""
    global _cache_bytes
    with _cache_lock:
        _cache.clear()
        _cache_bytes = 0


def render_gallery_variant(raw: bytes) -> bytes:
    """Fit a stored preview inside 960px without cropping, then encode as WebP."""
    with Image.open(io.BytesIO(raw)) as source:
        image = source.convert("RGB")
    image.thumbnail((GALLERY_MAX_EDGE, GALLERY_MAX_EDGE), Image.Resampling.LANCZOS)
    output = io.BytesIO()
    image.save(output, "WEBP", quality=GALLERY_WEBP_QUALITY, method=4)
    return output.getvalue()


def get_gallery_variant(object_id: str, sha256: str, raw_loader: Callable[[], bytes]) -> bytes:
    """Return a cached derivative, rendering it from the stored preview on a miss."""
    key = (object_id, sha256)
    cached = _cached(key)
    if cached is not None:
        return cached
    value = render_gallery_variant(raw_loader())
    _remember(key, value)
    return value
