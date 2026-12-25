"""Bounded, thread-safe process-local caches for the render preview pipeline.

Three layers, each with a correctness-first key:

1. ``image_cache`` -- decoded source images keyed by immutable storage object
   identity (object id + sha256 + size).  Storage objects are write-once; a
   re-upload/replace creates a new object id, so a source change can never hit
   a stale entry.
2. ``image_cache`` also stores fully edited source images keyed by the source
   fingerprint + the complete (canonicalised) edit recipe.  Different brightness,
   crop, flip, rotate, orientation or auto-enhance values are different keys.
3. ``result_cache`` -- complete render results keyed by a digest of everything
   that affects the output: template + template params + edit recipe + dither +
   strength + palette + auto-enhance + orientation + canvas + asset/extra source
   fingerprints + the entire render context (date/time, weather, environment,
   special date, voice, content item, messages, ...).

The preview's ``include_original`` flag is not part of the result key: one entry
holds the base result (frame + preview + histogram) plus an optional original
PNG.  A Studio "save" after preview reuses the base instantly; a preview after
save only computes the missing original PNG.

Budgets are byte-based (``Settings.render_image_cache_bytes`` etc.), so a
single huge photo cannot grow memory without bound.  All public helpers are
safe to call from FastAPI's sync-handler thread pool.
"""
from __future__ import annotations

import hashlib
import json
import threading
from collections import OrderedDict
from datetime import date, datetime, time, timedelta
from typing import Any, Callable

from ..config import settings

RESULT_CACHE_SCHEMA = 3
MISSING = object()


def _json_default(value: Any):
    if isinstance(value, (datetime, date, time)):
        return value.isoformat()
    if isinstance(value, (set, frozenset, tuple)):
        return list(value)
    return str(value)


def canonical_digest(value: Any) -> str:
    raw = json.dumps(
        value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=_json_default,
    )
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def canonical_context(ctx: dict) -> dict:
    """A copy of a render context suitable for hashing.

    ``now`` only contributes its minute: templates consume calendar attributes
    (year/month/day) and the already-derived date/time/weekday fields, never sub
    minute precision.  Any actual time/date change still changes those fields or
    the minute stamp.  Everything else is included verbatim.
    """
    out = dict(ctx)
    now = out.get("now")
    if isinstance(now, datetime):
        out["now"] = now.strftime("%Y-%m-%dT%H:%M")
    return out


def asset_fingerprint(asset, obj) -> dict:
    """Identity of the pixels + metadata that determine a rendered asset."""
    if asset is None:
        return {}
    return {
        "asset_id": getattr(asset, "id", None),
        "object_id": getattr(obj, "id", None),
        "sha256": getattr(obj, "sha256", None),
        "size_bytes": getattr(obj, "size_bytes", None),
    }


def result_cache_key(payload: dict) -> str:
    return canonical_digest({"schema": RESULT_CACHE_SCHEMA, **payload})


class ByteLRU:
    """Tiny thread-safe LRU bounded by bytes and optionally item count."""

    def __init__(self, max_bytes: int, max_items: int | None = None):
        self.max_bytes = max(0, int(max_bytes))
        self.max_items = int(max_items) if max_items is not None else None
        self._lock = threading.RLock()
        self._data: OrderedDict[Any, tuple[int, Any]] = OrderedDict()
        self._bytes = 0
        self.hits = 0
        self.misses = 0
        self.evictions = 0

    # -- helpers that require the lock ---------------------------------
    def _evict_locked(self) -> None:
        while self._data and (
            self._bytes > self.max_bytes
            or (self.max_items is not None and len(self._data) > self.max_items)
        ):
            _key, (size, _value) = self._data.popitem(last=False)
            self._bytes -= size
            self.evictions += 1

    def _store_locked(self, key: Any, value: Any, size: int) -> None:
        size = int(max(0, size))
        existing = self._data.pop(key, None)
        if existing is not None:
            self._bytes -= existing[0]
        # A single entry that does not fit is not cached (memory stays bounded).
        if size > self.max_bytes or (self.max_items is not None and self.max_items <= 0):
            self._evict_locked()
            return
        self._data[key] = (size, value)
        self._bytes += size
        self._evict_locked()

    # -- public API ----------------------------------------------------
    def get(self, key: Any, *, touch: bool = True):
        with self._lock:
            entry = self._data.get(key)
            if entry is None:
                self.misses += 1
                return MISSING
            if touch:
                self._data.move_to_end(key)
            self.hits += 1
            return entry[1]

    def put(self, key: Any, value: Any, size: int) -> None:
        with self._lock:
            self._store_locked(key, value, size)

    def pop(self, key: Any):
        with self._lock:
            entry = self._data.pop(key, None)
            if entry is not None:
                self._bytes -= entry[0]
                return entry[1]
            return MISSING

    def clear(self) -> None:
        with self._lock:
            self._data.clear()
            self._bytes = 0
            self.hits = 0
            self.misses = 0
            self.evictions = 0

    def stats(self) -> dict:
        with self._lock:
            return {
                "items": len(self._data),
                "bytes": self._bytes,
                "max_bytes": self.max_bytes,
                "max_items": self.max_items,
                "hits": self.hits,
                "misses": self.misses,
                "evictions": self.evictions,
            }


class ImageLRU:
    """Byte-bounded image cache with single-flight loading for concurrent requests."""

    def __init__(self, max_bytes: int, max_items: int | None = 64):
        self.max_bytes = max(0, int(max_bytes))
        self.max_items = max_items
        self._lock = threading.RLock()
        self._data: OrderedDict[Any, tuple[int, Any]] = OrderedDict()
        self._inflight: dict[Any, threading.Event] = {}
        self._bytes = 0
        self.hits = 0
        self.misses = 0
        self.evictions = 0

    @staticmethod
    def _size_of(value) -> int:
        try:
            return int(value.width) * int(value.height) * len(value.getbands())
        except Exception:
            return 0

    def _evict_locked(self) -> None:
        while self._data and (
            self._bytes > self.max_bytes
            or (self.max_items is not None and len(self._data) > self.max_items)
        ):
            _key, (size, _value) = self._data.popitem(last=False)
            self._bytes -= size
            self.evictions += 1

    def _store_locked(self, key: Any, value: Any, size: int) -> None:
        existing = self._data.pop(key, None)
        if existing is not None:
            self._bytes -= existing[0]
        if size > self.max_bytes or (self.max_items is not None and self.max_items <= 0):
            self._evict_locked()
            return
        self._data[key] = (size, value)
        self._bytes += size
        self._evict_locked()

    def get_or_load(self, key: Any, loader: Callable[[], Any]) -> tuple[Any, bool]:
        """Return ``(image, cache_hit)``.  Concurrent misses for one key load once."""
        while True:
            with self._lock:
                entry = self._data.get(key)
                if entry is not None:
                    self._data.move_to_end(key)
                    self.hits += 1
                    return entry[1], True
                event = self._inflight.get(key)
                owner = event is None
                if owner:
                    event = threading.Event()
                    self._inflight[key] = event
            if owner:
                try:
                    value = loader()
                except BaseException:
                    with self._lock:
                        self.misses += 1
                    raise
                finally:
                    with self._lock:
                        self._inflight.pop(key, None)
                    event.set()
                size = self._size_of(value)
                with self._lock:
                    self.misses += 1
                    self._store_locked(key, value, size)
                return value, False
            # Another thread is loading this exact entry; wait for it and retry.
            event.wait(timeout=120.0)

    def clear(self) -> None:
        with self._lock:
            self._data.clear()
            self._bytes = 0
            self.hits = 0
            self.misses = 0
            self.evictions = 0

    def stats(self) -> dict:
        with self._lock:
            return {
                "items": len(self._data),
                "bytes": self._bytes,
                "max_bytes": self.max_bytes,
                "max_items": self.max_items,
                "hits": self.hits,
                "misses": self.misses,
                "evictions": self.evictions,
            }


class ResultLRU(ByteLRU):
    """Result cache whose entries are ``{"base": result, "original_png": bytes|None}``."""

    def get_entry(self, key: Any) -> dict | None:
        value = self.get(key)
        return None if value is MISSING else value

    def attach_original(self, key: Any, original_png: bytes | None, original_webp: bytes | None = None) -> None:
        if original_png is None and original_webp is None:
            return
        with self._lock:
            entry = self._data.get(key)
            if entry is None:
                return
            size, value = entry
            extra = 0
            if original_png is not None and value.get("original_png") is None:
                value["original_png"] = original_png
                extra += len(original_png)
            if original_webp is not None and value.get("original_webp") is None:
                value["original_webp"] = original_webp
                extra += len(original_webp)
            if not extra:
                return
            self._data[key] = (size + extra, value)
            self._bytes += extra
            self._data.move_to_end(key)
            self._evict_locked()


def result_entry_size(entry: dict) -> int:
    size = 8192  # metadata, resolved texts and dict overhead
    base = entry.get("base") or {}
    size += len(base.get("frame_bytes") or b"")
    size += len(base.get("preview_png") or b"")
    size += len(base.get("preview_webp") or b"")
    size += len(entry.get("original_png") or base.get("original_png") or b"")
    size += len(entry.get("original_webp") or base.get("original_webp") or b"")
    frame = base.get("frame")
    codes = getattr(frame, "codes", None)
    if codes is not None:
        try:
            size += int(codes.nbytes)
        except Exception:
            pass
    return size


image_cache = ImageLRU(settings.render_image_cache_bytes)
result_cache = ResultLRU(settings.render_result_cache_bytes, settings.render_result_cache_max_items)


def clear() -> None:
    image_cache.clear()
    result_cache.clear()


def stats() -> dict:
    return {"images": image_cache.stats(), "results": result_cache.stats()}
