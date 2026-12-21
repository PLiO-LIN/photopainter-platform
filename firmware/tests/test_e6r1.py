"""E6R1 parser/CRC/nibble tests against the shared backend-generated vector."""
from __future__ import annotations

import base64
import copy
import hashlib
import json
import struct
import zlib
from pathlib import Path

import pytest

from hostlib import CloudCore

VECTOR_FILE = Path(__file__).resolve().parent / "vectors" / "e6r1_vectors.json"
ERRORS = {
    "OK": 0, "E6R1_NULL": 1, "E6R1_TRUNCATED_HEADER": 2, "E6R1_LENGTH": 3,
    "E6R1_MAGIC": 4, "E6R1_VERSION": 5, "E6R1_HEADER_LEN": 6, "E6R1_FLAGS": 7,
    "E6R1_WIDTH": 8, "E6R1_HEIGHT": 9, "E6R1_BPP": 10, "E6R1_COLOR_MODE": 11,
    "E6R1_ENCODING": 12, "E6R1_RESERVED": 13, "E6R1_PAYLOAD_LEN": 14,
    "E6R1_RESERVED2": 15, "E6R1_HEADER_CRC": 16, "E6R1_PAYLOAD_CRC": 17,
    "E6R1_PALETTE": 18,
}


@pytest.fixture(scope="module")
def core():
    return CloudCore()


@pytest.fixture(scope="module")
def doc():
    return json.loads(VECTOR_FILE.read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def frame(doc):
    raw = base64.b64decode(doc["frame"]["frame_b64"], validate=True)
    assert len(raw) == 192032
    return raw


def test_shared_vector_metadata(doc, frame):
    meta = doc["frame"]
    assert doc["encoder_cross_check"] is True
    assert len(frame) == meta["byte_size"] == 192032
    assert hashlib.sha256(frame).hexdigest() == meta["sha256"]
    assert frame[:4] == b"E6R1"
    assert frame[4] == 1 and frame[5] == 32
    flags, width, height = struct.unpack_from("<HHH", frame, 6)
    assert (flags, width, height) == (1, 800, 480)
    assert tuple(frame[12:16]) == (4, 1, 0, 0)
    payload_len, payload_crc, reserved2, header_crc = struct.unpack_from("<IIII", frame, 16)
    assert (payload_len, reserved2) == (192000, 0)
    assert payload_crc == (zlib.crc32(frame[32:]) & 0xFFFFFFFF)
    assert header_crc == (zlib.crc32(frame[:28]) & 0xFFFFFFFF)
    assert f"{payload_crc:08x}" == meta["payload_crc32"]
    assert f"{header_crc:08x}" == meta["header_crc32"]
    assert frame[:32].hex() == meta["header_hex"]


def test_crc32_iso_hdlc_check_value(core):
    data = b"123456789"
    buf = __import__("ctypes").create_string_buffer(data, len(data))
    assert core.lib.e6r1_crc32(buf, len(data)) == 0xCBF43926
    assert core.lib.e6r1_crc32(None, 0) == 0


def test_valid_vector_accepted_and_fields(core, frame, doc):
    assert core.validate(frame) == ERRORS["OK"]
    rc, raw = core.parse_header(frame)
    assert rc == 0 and len(raw) == 24
    flags, width, height, bpp, cm, enc = struct.unpack_from("<HHHBBB", raw, 0)
    payload_len, payload_crc, header_crc = struct.unpack_from("<III", raw, 12)
    assert (flags, width, height, bpp, cm, enc) == (1, 800, 480, 4, 1, 0)
    assert payload_len == 192000
    assert payload_crc == int(doc["frame"]["payload_crc32"], 16)
    assert header_crc == int(doc["frame"]["header_crc32"], 16)
    assert core.error_name(0) == "OK"


def test_build_frame_matches_shared_vector(core, frame):
    payload = frame[32:]
    rc, built = core.build_frame(payload, flags=1)
    assert rc == 0 and built == frame
    bad_rc, _ = core.build_frame(payload, flags=0)
    assert bad_rc == 0  # builder allows building a malformed flags fixture for negative tests
    rc, short = core.build_frame(payload[:-1], flags=1)
    assert rc == ERRORS["E6R1_LENGTH"]


def test_nibble_layout_even_high_odd_low(frame, doc):
    payload = frame[32:]
    for anchor in doc["frame"]["pixel_anchors"]:
        x, y = anchor["x"], anchor["y"]
        i = y * 800 + x
        b = payload[i >> 1]
        code = (b >> 4) & 0x0F if (x & 1) == 0 else b & 0x0F
        assert code == anchor["code"], f"pixel ({x},{y}) expected {anchor['code']} got {code}"
    # Row 0 alternates 0,1,2,3,5,6,...; reversing nibble order breaks this assertion.
    row0 = payload[:400]
    for x in range(12):
        expected = (0, 1, 2, 3, 5, 6)[x % 6]
        got = (row0[x >> 1] >> 4) if x % 2 == 0 else (row0[x >> 1] & 0x0F)
        assert got == expected
    # Row 80 is entirely white (code 1): byte 0x11 -> both nibbles.
    assert payload[80 * 400:80 * 400 + 16] == b"\x11" * 16
    # 800 pixels/row is exactly 400 bytes; row 240 is red (code 3), so 0x33.
    assert payload[240 * 400:240 * 400 + 8] == b"\x33" * 8


def test_all_palette_codes_and_rejections(core):
    for c in (0, 1, 2, 3, 5, 6):
        assert core.lib.e6r1_color_allowed(c) is True
    for c in (4, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 255):
        assert core.lib.e6r1_color_allowed(c) is False


@pytest.mark.parametrize("case", json.loads(VECTOR_FILE.read_text())["negative_cases"],
                         ids=lambda c: c["name"])
def test_negative_mutations_rejected(core, frame, case):
    data = bytearray(frame)
    if "offset" in case:
        off = case["offset"]
        if "xor" in case:
            data[off] ^= case["xor"]
        elif off in (6, 8, 10):
            struct.pack_into("<H", data, off, case["value"])
        elif off in (16, 24):
            struct.pack_into("<I", data, off, case["value"])
        else:
            data[off] = case["value"]
    elif "truncate" in case:
        data = data[: -case["truncate"]]
    elif "truncate_to" in case:
        data = data[: case["truncate_to"]]
    elif "append" in case:
        data += b"\x00" * case["append"]
    expected = ERRORS[case["expected"]]
    assert core.validate(bytes(data)) == expected
    assert core.error_name(expected) == case["expected"]


def test_header_crc_corruption_with_consistent_fields(core, frame):
    data = bytearray(frame)
    data[15] = 1  # reserved byte changed, actual CRC no longer matches
    assert core.validate(bytes(data)) == ERRORS["E6R1_RESERVED"]
    data = bytearray(frame)
    data[28] ^= 0x80
    assert core.validate(bytes(data)) == ERRORS["E6R1_HEADER_CRC"]


def test_reserved_palette_rejected_with_valid_crcs(core, frame):
    data = bytearray(frame)
    data[32] = (4 << 4) | (data[32] & 0x0F)  # odd code in high nibble
    payload_crc = zlib.crc32(data[32:]) & 0xFFFFFFFF
    struct.pack_into("<I", data, 20, payload_crc)
    struct.pack_into("<I", data, 28, zlib.crc32(data[:28]) & 0xFFFFFFFF)
    assert core.validate(bytes(data)) == ERRORS["E6R1_PALETTE"]
    rc, _ = core.build_frame(bytes(data[32:]), flags=1)
    assert rc == ERRORS["E6R1_PALETTE"]


def test_truncated_header_and_null(core, frame):
    assert core.validate(b"") == ERRORS["E6R1_LENGTH"]
    assert core.validate(b"E6R1" * 7) == ERRORS["E6R1_LENGTH"]
    rc, _ = core.parse_header(frame[:31])
    assert rc == ERRORS["E6R1_TRUNCATED_HEADER"]
    rc, _ = core.parse_header(b"", 0)
    assert rc == ERRORS["E6R1_TRUNCATED_HEADER"]
    assert core.error_name(999) == "E6R1_UNKNOWN"


def test_payload_crc_tamper_keeps_header_valid(core, frame):
    data = bytearray(frame)
    data[-1] ^= 0x01
    rc, _ = core.parse_header(bytes(data))
    assert rc == 0
    assert core.validate(bytes(data)) == ERRORS["E6R1_PAYLOAD_CRC"]


def test_crc_is_order_sensitive_to_nibble_swap(core, frame):
    data = bytearray(frame)
    # Swap low/high nibbles of the first payload byte; payload CRC must fail.
    data[32] = ((data[32] & 0x0F) << 4) | (data[32] >> 4)
    assert core.validate(bytes(data)) == ERRORS["E6R1_PAYLOAD_CRC"]
