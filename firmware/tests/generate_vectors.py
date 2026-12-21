#!/usr/bin/env python3
"""Regenerate the shared E6R1 fixtures (deterministic, no device/network needed).

The fixture frame is produced through the backend's reference encoder when the
sibling backend checkout is present, then independently re-parsed below.  Only
the resulting public frame/JSON belongs in the repository; no secrets or local
paths are embedded.
"""
from __future__ import annotations

import base64
import hashlib
import json
import struct
import sys
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VECTORS = ROOT / "vectors"
PALETTE = (0, 1, 2, 3, 5, 6)  # black white yellow red blue green
WIDTH, HEIGHT = 800, 480


def build_codes():
    import numpy as np

    codes = np.empty((HEIGHT, WIDTH), dtype=np.uint8)
    for y in range(HEIGHT):
        base = PALETTE[(y // 80) % 6]
        codes[y, :] = base
    # Top row: six colours repeating, so even/odd high/low nibble ordering is observable.
    for x in range(WIDTH):
        if x < 240:
            codes[0, x] = PALETTE[x % 6]
    # Bottom row: shifted pattern; edges exercise the last byte and the odd pixel count boundary.
    for x in range(560, WIDTH):
        codes[HEIGHT - 1, x] = PALETTE[(x + 1) % 6]
    # Corner anchors make rotated/transposed decodes obvious in a preview.
    for i, c in enumerate(PALETTE):
        codes[0, i] = c
        codes[HEIGHT - 1, WIDTH - 1 - i] = c
    return codes


def pack_frame(codes) -> bytes:
    rows = []
    for y in range(HEIGHT):
        row = bytes(
            ((int(codes[y, x]) & 0x0F) << 4) | (int(codes[y, x + 1]) & 0x0F)
            for x in range(0, WIDTH, 2)
        )
        rows.append(row)
    payload = b"".join(rows)
    assert len(payload) == 192000
    payload_crc = zlib.crc32(payload) & 0xFFFFFFFF
    prefix = struct.pack(
        "<4sBBHHHBBBBIII",
        b"E6R1", 1, 32, 1, WIDTH, HEIGHT, 4, 1, 0, 0, 192000, payload_crc, 0,
    )
    assert len(prefix) == 28
    header_crc = zlib.crc32(prefix) & 0xFFFFFFFF
    frame = prefix + struct.pack("<I", header_crc) + payload
    assert len(frame) == 192032
    return frame


def main() -> int:
    codes = build_codes()
    payload = b"".join(
        bytes(
            ((int(codes[y, x]) & 0x0F) << 4) | (int(codes[y, x + 1]) & 0x0F)
            for x in range(0, WIDTH, 2)
        )
        for y in range(HEIGHT)
    )
    payload_crc = zlib.crc32(payload) & 0xFFFFFFFF
    prefix = struct.pack(
        "<4sBBHHHBBBBIII",
        b"E6R1", 1, 32, 1, WIDTH, HEIGHT, 4, 1, 0, 0, 192000, payload_crc, 0,
    )
    header_crc = zlib.crc32(prefix) & 0xFFFFFFFF
    frame = prefix + struct.pack("<I", header_crc) + payload

    # Cross-check against the backend reference encoder if present (read-only).
    backend = ROOT.parents[1] / "backend"
    backend_match = None
    if (backend / "app" / "services" / "e6.py").exists():
        sys.path.insert(0, str(backend))
        try:
            from app.services.e6 import decode_e6, encode_codes  # type: ignore

            ref = encode_codes(codes)
            backend_match = ref == frame
            assert backend_match, "firmware fixture differs from backend E6R1 encoder"
            dec = decode_e6(frame)
            assert (dec.codes == codes).all()
        finally:
            sys.path.pop(0)

    doc = {
        "spec": "E6R1 v1 (PhotoPainter device protocol v1 section 8)",
        "description": "Deterministic six-colour test card: 80px horizontal colour bands in palette order, top-row and bottom-row nibble patterns, corner anchors. Even x = high nibble.",
        "encoder_cross_check": backend_match,
        "frame": {
            "name": "e6r1_palette_bands_v1",
            "width": WIDTH,
            "height": HEIGHT,
            "bpp": 4,
            "color_mode": 1,
            "encoding": 0,
            "flags": 1,
            "byte_size": len(frame),
            "payload_len": len(payload),
            "payload_crc32": f"{payload_crc:08x}",
            "header_crc32": f"{header_crc:08x}",
            "sha256": hashlib.sha256(frame).hexdigest(),
            "header_hex": (prefix + struct.pack("<I", header_crc)).hex(),
            "frame_b64": base64.b64encode(frame).decode("ascii"),
            "palette": {"0": "black", "1": "white", "2": "yellow", "3": "red", "5": "blue", "6": "green"},
            "pixel_anchors": [
                {"x": 0, "y": 0, "code": 0}, {"x": 1, "y": 0, "code": 1},
                {"x": 2, "y": 0, "code": 2}, {"x": 3, "y": 0, "code": 3},
                {"x": 4, "y": 0, "code": 5}, {"x": 5, "y": 0, "code": 6},
                {"x": 799, "y": 479, "code": 0}, {"x": 798, "y": 479, "code": 1},
                {"x": 0, "y": 80, "code": 1}, {"x": 799, "y": 80, "code": 1},
                {"x": 400, "y": 240, "code": 3}, {"x": 400, "y": 400, "code": 6},
            ],
        },
        "negative_cases": [
            {"name": "bad_magic", "offset": 0, "xor": 1, "expected": "E6R1_MAGIC"},
            {"name": "bad_version", "offset": 4, "value": 2, "expected": "E6R1_VERSION"},
            {"name": "bad_header_len", "offset": 5, "value": 31, "expected": "E6R1_HEADER_LEN"},
            {"name": "bad_flags_zero", "offset": 6, "value": 0, "expected": "E6R1_FLAGS"},
            {"name": "bad_flags_unknown_bit", "offset": 6, "value": 3, "expected": "E6R1_FLAGS"},
            {"name": "bad_width", "offset": 8, "value": 799, "expected": "E6R1_WIDTH"},
            {"name": "bad_height", "offset": 10, "value": 481, "expected": "E6R1_HEIGHT"},
            {"name": "bad_bpp", "offset": 12, "value": 8, "expected": "E6R1_BPP"},
            {"name": "bad_color_mode", "offset": 13, "value": 2, "expected": "E6R1_COLOR_MODE"},
            {"name": "bad_encoding", "offset": 14, "value": 1, "expected": "E6R1_ENCODING"},
            {"name": "bad_reserved", "offset": 15, "value": 1, "expected": "E6R1_RESERVED"},
            {"name": "bad_payload_len", "offset": 16, "value": 191999, "expected": "E6R1_PAYLOAD_LEN"},
            {"name": "bad_reserved2", "offset": 24, "value": 1, "expected": "E6R1_RESERVED2"},
            {"name": "bad_header_crc", "offset": 28, "xor": 1, "expected": "E6R1_HEADER_CRC"},
            {"name": "bad_payload_crc", "offset": 32, "xor": 1, "expected": "E6R1_PAYLOAD_CRC"},
            {"name": "truncated_by_one", "truncate": 1, "expected": "E6R1_LENGTH"},
            {"name": "oversized_by_one", "append": 1, "expected": "E6R1_LENGTH"},
            {"name": "truncated_header", "truncate_to": 31, "expected": "E6R1_LENGTH"},
        ],
    }
    VECTORS.mkdir(parents=True, exist_ok=True)
    out = VECTORS / "e6r1_vectors.json"
    out.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {out} ({out.stat().st_size} bytes), sha256={doc['frame']['sha256']}, backend_match={backend_match}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
