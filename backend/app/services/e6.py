"""E6R1 frame codec, calibrated Spectra-6 palette, Floyd–Steinberg / Atkinson dithering.

Wire format is frozen by docs/architecture/02-device-protocol-v1.md.
E6R1 = 32 byte little-endian header + 192000 byte packed 4bpp payload.
"""
from __future__ import annotations

import io
import struct
import zlib
from dataclasses import dataclass

import numpy as np
from PIL import Image

WIDTH = 800
HEIGHT = 480
HEADER_LEN = 32
PAYLOAD_LEN = 192000
FRAME_LEN = HEADER_LEN + PAYLOAD_LEN
MAGIC = b"E6R1"
VERSION = 1
FLAGS_BAKED = 0x0001

# nibble -> hardware colour name. 4 and 7..15 are reserved and never emitted.
ALLOWED_CODES = (0, 1, 2, 3, 5, 6)
CODE_NAMES = {0: "black", 1: "white", 2: "yellow", 3: "red", 5: "blue", 6: "green"}

# Reflective, pigment-calibrated simulation values (sRGB, not pure #0000FF primaries).
# The hardware only receives nibble codes; these values are used for dithering and preview.
CALIBRATED_RGB = {
    0: (29, 29, 27),
    1: (242, 238, 228),
    2: (232, 197, 58),
    3: (174, 57, 45),
    5: (46, 90, 141),
    6: (56, 119, 83),
}
PALETTE_RGB = np.array([CALIBRATED_RGB[c] for c in ALLOWED_CODES], dtype=np.float32)
_HEX = {c: "#%02x%02x%02x" % CALIBRATED_RGB[c] for c in ALLOWED_CODES}
ALLOWED_CODE_SET = frozenset(ALLOWED_CODES)

HEADER_PREFIX = struct.Struct("<4sBBHHHBBBBIII")
HEADER_FULL = struct.Struct("<4sBBHHHBBBBIIII")
assert HEADER_PREFIX.size == 28 and HEADER_FULL.size == 32

_FS_WEIGHTS = ((1, 0, 7 / 16), (-1, 1, 3 / 16), (0, 1, 5 / 16), (1, 1, 1 / 16))
_ATKINSON_WEIGHTS = ((1, 0, 1 / 8), (2, 0, 1 / 8), (-1, 1, 1 / 8), (0, 1, 1 / 8), (1, 1, 1 / 8), (0, 2, 1 / 8))
_LUT_CACHE: dict[tuple, list[int]] = {}


@dataclass
class E6Decoded:
    codes: np.ndarray
    header: dict


def _nearest_lut(palette: np.ndarray) -> list[int]:
    key = tuple(int(v) for v in palette.flatten())
    if key in _LUT_CACHE:
        return _LUT_CACHE[key]
    q = np.arange(32, dtype=np.float32) * 8 + 3.5
    rr, gg, bb = np.meshgrid(q, q, q, indexing="ij")
    pts = np.stack([rr.ravel(), gg.ravel(), bb.ravel()], axis=1)
    # Weighted Euclidean distance matches perception better than raw RGB while staying NumPy-only.
    weights = np.array([2.0, 4.0, 3.0], dtype=np.float32)
    dist = (((pts[:, None, :] - palette[None, :, :]) ** 2) * weights).sum(axis=2)
    out = np.argmin(dist, axis=1).astype(np.int16).tolist()
    _LUT_CACHE[key] = out
    return out


_LUT = _nearest_lut(PALETTE_RGB)


def _clamp_q(v: float) -> int:
    if v <= 0:
        return 0
    if v >= 255:
        return 31
    return int(v) >> 3


def _dither_codes(rgb: np.ndarray, dither: str, strength: float = 1.0) -> np.ndarray:
    if rgb.shape != (HEIGHT, WIDTH, 3):
        raise ValueError(f"expected {WIDTH}x{HEIGHT} RGB, got {rgb.shape}")
    weights = _FS_WEIGHTS if dither == "floyd_steinberg" else _ATKINSON_WEIGHTS if dither == "atkinson" else None
    if weights is None:
        raise ValueError(f"unsupported dither: {dither}")
    strength = max(0.0, min(2.0, float(strength)))
    buf = rgb.astype(np.float32).tolist()
    codes = [[0] * WIDTH for _ in range(HEIGHT)]
    pal = PALETTE_RGB.tolist()
    lut = _LUT
    for y in range(HEIGHT):
        row = buf[y]
        for x in range(WIDTH):
            r, g, b = row[x]
            idx = lut[(_clamp_q(r) << 10) | (_clamp_q(g) << 5) | _clamp_q(b)]
            codes[y][x] = ALLOWED_CODES[idx]
            pr, pg, pb = pal[idx]
            er = (r - pr) * strength
            eg = (g - pg) * strength
            eb = (b - pb) * strength
            for dx, dy, w in weights:
                nx = x + dx
                ny = y + dy
                if 0 <= nx < WIDTH and ny < HEIGHT:
                    t = buf[ny][nx]
                    t[0] += er * w
                    t[1] += eg * w
                    t[2] += eb * w
    return np.array(codes, dtype=np.uint8)


def quantize(rgb: np.ndarray, dither: str = "floyd_steinberg", strength: float = 1.0) -> np.ndarray:
    """Quantize 800x480 RGB to hardware colour codes using FS or Atkinson."""
    if isinstance(rgb, Image.Image):
        rgb = np.asarray(rgb.convert("RGB"))
    rgb = np.asarray(rgb)
    if rgb.dtype != np.uint8:
        rgb = np.clip(rgb, 0, 255).astype(np.uint8)
    return _dither_codes(rgb, dither, strength)


def encode_codes(codes: np.ndarray) -> bytes:
    codes = np.asarray(codes)
    if codes.shape != (HEIGHT, WIDTH):
        raise ValueError("invalid E6 code matrix dimensions")
    if codes.dtype != np.uint8:
        codes = codes.astype(np.uint8)
    if not np.isin(codes, ALLOWED_CODES).all():
        raise ValueError("frame contains reserved nibble codes")
    packed = ((codes[:, 0::2].astype(np.uint16) << 4) | codes[:, 1::2].astype(np.uint16)).astype(np.uint8)
    payload = packed.tobytes(order="C")
    if len(payload) != PAYLOAD_LEN:
        raise ValueError("unexpected payload size")
    payload_crc = zlib.crc32(payload) & 0xFFFFFFFF
    prefix = HEADER_PREFIX.pack(MAGIC, VERSION, HEADER_LEN, FLAGS_BAKED, WIDTH, HEIGHT, 4, 1, 0, 0, PAYLOAD_LEN, payload_crc, 0)
    header_crc = zlib.crc32(prefix) & 0xFFFFFFFF
    header = prefix + struct.pack("<I", header_crc)
    out = header + payload
    assert len(out) == FRAME_LEN
    return out


def encode_e6(image: Image.Image | np.ndarray, *, dither: str = "floyd_steinberg", strength: float = 1.0) -> bytes:
    rgb = image.convert("RGB") if isinstance(image, Image.Image) else image
    return encode_codes(quantize(rgb, dither=dither, strength=strength))


def decode_e6(data: bytes) -> E6Decoded:
    if len(data) != FRAME_LEN:
        raise ValueError(f"invalid E6R1 length: expected {FRAME_LEN}, got {len(data)}")
    (magic, version, header_len, flags, width, height, bpp, color_mode, encoding,
     reserved, payload_len, payload_crc, reserved2, header_crc) = HEADER_FULL.unpack(data[:HEADER_LEN])
    if magic != MAGIC:
        raise ValueError("bad E6R1 magic")
    if version != VERSION or header_len != HEADER_LEN:
        raise ValueError("unsupported E6R1 header version/length")
    if flags & ~FLAGS_BAKED:
        raise ValueError("unsupported E6R1 flags")
    if (width, height, bpp, color_mode, encoding) != (WIDTH, HEIGHT, 4, 1, 0):
        raise ValueError("unsupported E6R1 geometry or colour mode")
    if reserved != 0 or reserved2 != 0:
        raise ValueError("reserved header fields must be zero")
    if payload_len != PAYLOAD_LEN:
        raise ValueError("unexpected payload length field")
    if (zlib.crc32(data[:28]) & 0xFFFFFFFF) != header_crc:
        raise ValueError("header CRC mismatch")
    payload = data[HEADER_LEN:]
    if (zlib.crc32(payload) & 0xFFFFFFFF) != payload_crc:
        raise ValueError("payload CRC mismatch")
    packed = np.frombuffer(payload, dtype=np.uint8).reshape(HEIGHT, WIDTH // 2)
    codes = np.empty((HEIGHT, WIDTH), dtype=np.uint8)
    codes[:, 0::2] = packed >> 4
    codes[:, 1::2] = packed & 0x0F
    if not np.isin(codes, ALLOWED_CODES).all():
        bad = sorted(int(v) for v in np.unique(codes) if int(v) not in ALLOWED_CODE_SET)
        raise ValueError(f"reserved nibble codes found: {bad}")
    return E6Decoded(
        codes=codes,
        header={
            "magic": magic.decode(), "version": version, "header_len": header_len, "flags": flags,
            "width": width, "height": height, "bpp": bpp, "color_mode": color_mode,
            "encoding": encoding, "payload_len": payload_len, "payload_crc32": payload_crc,
            "header_crc32": header_crc,
        },
    )


def rgb_from_codes(codes: np.ndarray) -> np.ndarray:
    codes = np.asarray(codes)
    out = np.empty((codes.shape[0], codes.shape[1], 3), dtype=np.uint8)
    for code, rgb in CALIBRATED_RGB.items():
        out[codes == code] = rgb
    return out


def preview_png_from_codes(codes: np.ndarray) -> bytes:
    img = Image.fromarray(rgb_from_codes(codes), "RGB")
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=False)
    return buf.getvalue()


def preview_png_from_frame(frame: bytes) -> bytes:
    return preview_png_from_codes(decode_e6(frame).codes)


def frame_stats(frame: bytes) -> dict:
    dec = decode_e6(frame)
    vals, counts = np.unique(dec.codes, return_counts=True)
    return {
        "byte_size": len(frame),
        "sha256": __import__("hashlib").sha256(frame).hexdigest(),
        "color_histogram": {CODE_NAMES[int(v)]: int(c) for v, c in zip(vals, counts)},
        "header": dec.header,
        "palette_hex": _HEX,
    }


def rotate_rgb_for_orientation(image: Image.Image, orientation_deg: int) -> Image.Image:
    """Bake semantic orientation into the portrait/landscape source before layout."""
    deg = int(orientation_deg or 0)
    if deg == 0:
        return image
    if deg not in (90, 180, 270):
        raise ValueError("orientation_deg must be 0/90/180/270")
    # PIL rotates counter-clockwise for positive angles; negate so positive value means clockwise.
    return image.rotate(-deg, expand=True)
