"""E6R1 frame codec, calibrated Spectra-6 palettes, and perceptual OKLab dithering.

Wire format is frozen by docs/architecture/02-device-protocol-v1.md.
E6R1 = 32 byte little-endian header + 192000 byte packed 4bpp payload (800x480).

Upgraded colour pipeline:
- Dynamic-range gamut mapping into the physical Spectra-6 ink hull (eliminates
  unbounded white/black error snowballs and coloured edge halos).
- Linear-RGB optical error diffusion with clamped residuals and subtle blue-noise
  threshold perturbation to prevent directional worm/banding artefacts.
- High-resolution 64^3 OKLab perceptual nearest-colour LUT indexed in sqrt(linear)
  space for uniform dark-to-light precision.
- Wavefront-vectorised NumPy kernels for Stucki, Floyd-Steinberg, Atkinson, Burkes,
  plus ultra-fast ordered Blue-Noise dithering.
- Layered rendering helpers so template text, rules, mats and QR codes stay 100%
  crisp hardware codes without dither confetti.
"""
from __future__ import annotations

import hashlib
import io
import struct
import zlib
from dataclasses import dataclass
from functools import lru_cache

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
RENDERER_VERSION = 2

# nibble -> hardware colour name. 4 and 7..15 are reserved and never emitted.
ALLOWED_CODES = (0, 1, 2, 3, 5, 6)
CODE_TO_INDEX = {c: i for i, c in enumerate(ALLOWED_CODES)}
ALLOWED_CODES_ARR = np.array(ALLOWED_CODES, dtype=np.uint8)
CODE_NAMES = {0: "black", 1: "white", 2: "yellow", 3: "red", 5: "blue", 6: "green"}
CODE_LABELS_ZH = {0: "墨黑", 1: "纸白", 2: "明黄", 3: "朱红", 5: "雾蓝", 6: "松绿"}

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

# Optional Spectra-6 physical calibration profiles (hardware codes never change).
PALETTE_PROFILES: dict[str, dict] = {
    "e6_default": {
        "name": "Spectra 6 · 反射标准",
        "note": "默认实测反射校准色，兼顾室内自然光与纸面观感。",
        "rgb": CALIBRATED_RGB,
    },
    "e6_vivid": {
        "name": "Spectra 6 · 鲜明画廊",
        "note": "针对明亮展厅/日光环境轻微扩展饱和目标，色彩更通透饱满。",
        "rgb": {
            0: (24, 24, 23),
            1: (246, 243, 235),
            2: (240, 206, 48),
            3: (186, 50, 40),
            5: (38, 86, 148),
            6: (46, 126, 82),
        },
    },
    "e6_paper": {
        "name": "Spectra 6 · 暖调纸感",
        "note": "更贴近暖光家居墙面下的温和纸质反光，肤色与人像更柔和。",
        "rgb": {
            0: (34, 33, 30),
            1: (238, 232, 218),
            2: (224, 189, 66),
            3: (166, 62, 50),
            5: (54, 94, 136),
            6: (64, 116, 86),
        },
    },
}

SUPPORTED_DITHERS = ("stucki", "floyd_steinberg", "atkinson", "burkes", "blue_noise")
DEFAULT_DITHER = "stucki"

PALETTE_RGB = np.array([CALIBRATED_RGB[c] for c in ALLOWED_CODES], dtype=np.float32)
_HEX = {c: "#%02x%02x%02x" % CALIBRATED_RGB[c] for c in ALLOWED_CODES}
ALLOWED_CODE_SET = frozenset(ALLOWED_CODES)

HEADER_PREFIX = struct.Struct("<4sBBHHHBBBBIII")
HEADER_FULL = struct.Struct("<4sBBHHHBBBBIIII")
assert HEADER_PREFIX.size == 28 and HEADER_FULL.size == 32

# Wavefront stride s guarantees dx + s * dy > 0 for every forward tap (dx, dy).
_KERNELS: dict[str, tuple[int, tuple[tuple[int, int, float], ...]]] = {
    "floyd_steinberg": (
        2,
        ((1, 0, 7.0 / 16.0), (-1, 1, 3.0 / 16.0), (0, 1, 5.0 / 16.0), (1, 1, 1.0 / 16.0)),
    ),
    "atkinson": (
        2,
        (
            (1, 0, 1.0 / 8.0), (2, 0, 1.0 / 8.0),
            (-1, 1, 1.0 / 8.0), (0, 1, 1.0 / 8.0), (1, 1, 1.0 / 8.0),
            (0, 2, 1.0 / 8.0),
        ),
    ),
    "burkes": (
        3,
        (
            (1, 0, 8.0 / 32.0), (2, 0, 4.0 / 32.0),
            (-2, 1, 2.0 / 32.0), (-1, 1, 4.0 / 32.0), (0, 1, 8.0 / 32.0), (1, 1, 4.0 / 32.0), (2, 1, 2.0 / 32.0),
        ),
    ),
    "stucki": (
        3,
        (
            (1, 0, 8.0 / 42.0), (2, 0, 4.0 / 42.0),
            (-2, 1, 2.0 / 42.0), (-1, 1, 4.0 / 42.0), (0, 1, 8.0 / 42.0), (1, 1, 4.0 / 42.0), (2, 1, 2.0 / 42.0),
            (-2, 2, 1.0 / 42.0), (-1, 2, 2.0 / 42.0), (0, 2, 4.0 / 42.0), (1, 2, 2.0 / 42.0), (2, 2, 1.0 / 42.0),
        ),
    ),
}

_LUT_CACHE: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray]] = {}
_WAVEFRONT_CACHE: dict[tuple[int, int, int], list[tuple[np.ndarray, np.ndarray]]] = {}
_BLUE_NOISE_TILE: np.ndarray | None = None


@dataclass
class E6Decoded:
    codes: np.ndarray
    header: dict


# ------------------------------------------------------------------ colour math

def _srgb_to_linear(x: np.ndarray) -> np.ndarray:
    x = np.clip(x, 0.0, 1.0)
    return np.where(x <= 0.04045, x / 12.92, np.power((x + 0.055) / 1.055, 2.4))


def _linear_to_srgb(x: np.ndarray) -> np.ndarray:
    x = np.clip(x, 0.0, 1.0)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1.0 / 2.4) - 0.055)


def _linear_to_oklab(rgb: np.ndarray) -> np.ndarray:
    r = rgb[..., 0]
    g = rgb[..., 1]
    b = rgb[..., 2]
    l = np.cbrt(np.maximum(0.0, 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b))
    m = np.cbrt(np.maximum(0.0, 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b))
    s = np.cbrt(np.maximum(0.0, 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b))
    L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s
    a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s
    bv = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
    return np.stack([L, a, bv], axis=-1)


def _oklab_to_linear(lab: np.ndarray) -> np.ndarray:
    L = lab[..., 0]
    a = lab[..., 1]
    b = lab[..., 2]
    l_ = L + 0.3963377774 * a + 0.2158037573 * b
    m_ = L - 0.1055613458 * a - 0.0638541728 * b
    s_ = L - 0.0894841775 * a - 1.2914855480 * b
    l = l_ * l_ * l_
    m = m_ * m_ * m_
    s = s_ * s_ * s_
    r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
    g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
    bv = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
    return np.clip(np.stack([r, g, bv], axis=-1), 0.0, 1.0)


def _palette_table(palette_id: str = "e6_default") -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Return (lut_64_cubed_uint8, palette_linear_6x3, palette_srgb_uint8_6x3)."""
    pid = palette_id if palette_id in PALETTE_PROFILES else "e6_default"
    cached = _LUT_CACHE.get(pid)
    if cached is not None:
        return cached
    rgb_map = PALETTE_PROFILES[pid]["rgb"]
    pal_u8 = np.array([rgb_map[c] for c in ALLOWED_CODES], dtype=np.uint8)
    pal_lin = _srgb_to_linear(pal_u8.astype(np.float32) / 255.0).astype(np.float32)
    pal_ok = _linear_to_oklab(pal_lin)

    # 64^3 lookup table indexed in sqrt(linear) space (uniform dark-to-light precision).
    q = (np.arange(64, dtype=np.float32) + 0.5) / 64.0
    q_lin = q * q
    rr, gg, bb = np.meshgrid(q_lin, q_lin, q_lin, indexing="ij")
    grid_ok = _linear_to_oklab(np.stack([rr, gg, bb], axis=-1)).reshape(-1, 3)

    # OKLab perceptual distance with gentle lightness priority to keep fine edges crisp.
    diff = grid_ok[:, None, :] - pal_ok[None, :, :]
    dist = (diff[..., 0] ** 2) * 1.12 + (diff[..., 1] ** 2) + (diff[..., 2] ** 2)
    lut = np.argmin(dist, axis=1).astype(np.uint8)
    _LUT_CACHE[pid] = (lut, pal_lin, pal_u8)
    return lut, pal_lin, pal_u8


def _blue_noise_64() -> np.ndarray:
    """Deterministic 64x64 blue-noise-like threshold mask in [-0.5, 0.5].

    Combines 8x8 Bayer macro-balance with Interleaved Gradient Noise (Jimenez)
    micro-dispersion so ordered dithering and error-diffusion jitter exhibit
    organic film-like grain with zero repeating checkerboard artefacts.
    """
    global _BLUE_NOISE_TILE
    if _BLUE_NOISE_TILE is not None:
        return _BLUE_NOISE_TILE
    bayer8 = np.array([
        [0, 32, 8, 40, 2, 34, 10, 42],
        [48, 16, 56, 24, 50, 18, 58, 26],
        [12, 44, 4, 36, 14, 46, 6, 38],
        [60, 28, 52, 20, 62, 30, 54, 22],
        [3, 35, 11, 43, 1, 33, 9, 41],
        [51, 19, 59, 27, 49, 17, 57, 25],
        [15, 47, 7, 39, 13, 45, 5, 37],
        [63, 31, 55, 23, 61, 29, 53, 21],
    ], dtype=np.float32) / 64.0
    yy, xx = np.mgrid[0:64, 0:64].astype(np.float32)
    ign = np.mod(52.9829189 * np.mod(0.06711056 * xx + 0.00583715 * yy, 1.0), 1.0)
    b64 = np.tile(bayer8, (8, 8))
    # High-frequency IGN breaks Bayer grid structure while Bayer guarantees uniform density.
    mixed = 0.62 * ign + 0.38 * b64
    # Re-rank to exact uniform [0, 1) distribution across all 4096 positions.
    order = np.argsort(mixed.ravel())
    ranks = np.empty_like(order, dtype=np.float32)
    ranks[order] = (np.arange(order.size, dtype=np.float32) + 0.5) / order.size
    _BLUE_NOISE_TILE = (ranks.reshape(64, 64) - 0.5).astype(np.float32)
    return _BLUE_NOISE_TILE


def _tiled_noise(h: int, w: int) -> np.ndarray:
    tile = _blue_noise_64()
    ry = (h + 63) // 64
    rx = (w + 63) // 64
    return np.tile(tile, (ry, rx))[:h, :w]


def _wavefronts(h: int, w: int, stride: int) -> list[tuple[np.ndarray, np.ndarray]]:
    key = (h, w, stride)
    cached = _WAVEFRONT_CACHE.get(key)
    if cached is not None:
        return cached
    y_all = np.arange(h, dtype=np.int32)
    steps: list[tuple[np.ndarray, np.ndarray]] = []
    max_k = (w - 1) + stride * (h - 1)
    for k in range(max_k + 1):
        y0 = max(0, (k - (w - 1) + stride - 1) // stride)
        y1 = min(h - 1, k // stride)
        if y0 <= y1:
            ys = y_all[y0:y1 + 1]
            xs = k - stride * ys
            steps.append((ys, xs))
    if len(_WAVEFRONT_CACHE) < 16:
        _WAVEFRONT_CACHE[key] = steps
    return steps


def _gamut_map_linear(rgb_u8: np.ndarray, pal_lin: np.ndarray, *, auto_enhance: bool = False) -> np.ndarray:
    """Convert sRGB uint8 to linear RGB mapped cleanly into the physical E6 ink range.

    Crucially maps pure black (0,0,0) -> calibrated ink black and pure white (255,255,255)
    -> calibrated paper white, preventing positive/negative residual accumulation waves
    across bright margins or dark letterbox borders.
    """
    lin = _srgb_to_linear(rgb_u8.astype(np.float32) / 255.0)
    if auto_enhance:
        # Perceptual OKLCh mild contrast + skin-tone-safe chroma lift for reflective e-paper.
        lab = _linear_to_oklab(lin)
        L = lab[..., 0]
        a = lab[..., 1]
        b = lab[..., 2]
        # Gentle S-curve around midtone L=0.52
        L_enh = np.clip(0.52 + (L - 0.52) * 1.08 + 0.03 * np.sin(np.pi * (L - 0.5)), 0.0, 1.0)
        hue = np.arctan2(b, a)  # radians; skin tones sit around ~0.35..1.15 rad (20..65 deg)
        skin_mask = np.exp(-0.5 * ((hue - 0.75) / 0.35) ** 2)
        chroma_boost = 1.04 + 0.14 * (1.0 - skin_mask)
        lab_enh = np.stack([L_enh, a * chroma_boost, b * chroma_boost], axis=-1)
        lin = _oklab_to_linear(lab_enh)

    black_lin = pal_lin[0]  # code 0: black
    white_lin = pal_lin[1]  # code 1: white
    span = np.maximum(white_lin - black_lin, 1e-4)
    # Channel-wise linear range match: 0 -> ink black, 1 -> paper white.
    return np.clip(black_lin + lin * span, 0.0, 1.0).astype(np.float32)


def _dither_codes(
    rgb: np.ndarray,
    dither: str,
    strength: float = 1.0,
    *,
    palette_id: str = "e6_default",
    auto_enhance: bool = False,
) -> np.ndarray:
    if rgb.ndim != 3 or rgb.shape[2] != 3:
        raise ValueError(f"expected HxWx3 RGB array, got {rgb.shape}")
    if dither not in SUPPORTED_DITHERS:
        raise ValueError(f"unsupported dither: {dither}")
    h, w, _ = rgb.shape
    strength = max(0.0, min(2.0, float(strength)))
    lut, pal_lin, _ = _palette_table(palette_id)
    lin = _gamut_map_linear(rgb, pal_lin, auto_enhance=auto_enhance)

    if dither == "blue_noise":
        # Ordered two-colour blue-noise mixing in linear RGB. For each pixel we
        # pick the palette segment that best approximates the target, then choose
        # one endpoint with a blue-noise threshold whose probability equals the
        # mixing ratio. Unlike a fixed RGB perturbation, this keeps the local
        # average faithful for a sparse six-ink palette (plain RGB jitter mapped
        # mid-greys almost entirely to green).
        noise = _tiled_noise(h, w) + 0.5  # uniform ranks in (0, 1)
        best_err = np.full((h, w), np.inf, dtype=np.float32)
        best_i = np.zeros((h, w), dtype=np.uint8)
        best_j = np.zeros((h, w), dtype=np.uint8)
        best_t = np.zeros((h, w), dtype=np.float32)
        for i in range(len(ALLOWED_CODES)):
            a = pal_lin[i]
            for j in range(i + 1, len(ALLOWED_CODES)):
                d = pal_lin[j] - a
                denom = float(np.dot(d, d))
                if denom <= 1e-8:
                    continue
                t = np.clip(((lin - a) * d).sum(-1) / denom, 0.0, 1.0).astype(np.float32)
                err = ((lin - (a + t[..., None] * d)) ** 2).sum(-1)
                m = err < best_err
                best_err[m] = err[m]
                best_i[m] = i
                best_j[m] = j
                best_t[m] = t[m]
        if strength <= 0.0:
            choose_j = best_t >= 0.5
        elif strength < 1.0:
            # Reduce grain while keeping the expected mix unbiased relative to the
            # nearest endpoint (strength=0 collapses to non-dithered nearest endpoint).
            p = np.where(best_t >= 0.5, 1.0 - (1.0 - best_t) * strength, best_t * strength)
            choose_j = noise < p
        else:
            p = np.clip(0.5 + (best_t - 0.5) * min(strength, 2.0), 0.0, 1.0)
            choose_j = noise < p
        return ALLOWED_CODES_ARR[np.where(choose_j, best_j, best_i)]

    stride, taps = _KERNELS[dither]
    pad_x = 2
    pad_y = 2
    buf = np.zeros((h + pad_y, w + pad_x * 2, 3), dtype=np.float32)
    # Tiny 1.2% blue-noise dither pre-jitter breaks directional worm/striping harmonics
    # without disturbing clean solid black/white boundaries.
    if strength > 0.05:
        edge_safe = np.minimum(lin, 1.0 - lin)
        # Only perturb non-extreme pixels so pure ink/paper flats stay spotless.
        jitter_amp = np.clip(edge_safe * 4.0, 0.0, 1.0) * (0.012 * min(strength, 1.2))
        buf[:h, pad_x:pad_x + w] = np.clip(lin + _tiled_noise(h, w)[:, :, None] * jitter_amp, 0.0, 1.0)
    else:
        buf[:h, pad_x:pad_x + w] = lin

    out_idx = np.empty((h, w), dtype=np.uint8)
    # Clamp propagated error per linear channel so saturated out-of-gamut regions never snowball.
    err_limit = 0.34
    eff_taps = [(dx, dy, float(weight * strength)) for dx, dy, weight in taps]
    steps = _wavefronts(h, w, stride)

    for ys, xs in steps:
        bx = xs + pad_x
        pix = buf[ys, bx]
        c0 = np.clip(pix[:, 0], 0.0, 1.0)
        c1 = np.clip(pix[:, 1], 0.0, 1.0)
        c2 = np.clip(pix[:, 2], 0.0, 1.0)
        ir = (np.sqrt(c0) * 63.999).astype(np.int32)
        ig = (np.sqrt(c1) * 63.999).astype(np.int32)
        ib = (np.sqrt(c2) * 63.999).astype(np.int32)
        idx = lut[(ir << 12) | (ig << 6) | ib]
        out_idx[ys, xs] = idx
        if strength > 0.0:
            err = np.clip(pix - pal_lin[idx], -err_limit, err_limit)
            for dx, dy, wgt in eff_taps:
                buf[ys + dy, bx + dx] += err * wgt

    return ALLOWED_CODES_ARR[out_idx]


@lru_cache(maxsize=24)
def _quantize_region_cached(
    pixel_bytes: bytes,
    width: int,
    height: int,
    dither: str,
    strength: float,
    palette_id: str,
    auto_enhance: bool,
) -> np.ndarray:
    """Memoised deterministic dither.

    A live preview and the subsequent "save" submit identical photo pixels and
    parameters. Re-diffusing the same 800x480 region used to make Save wait for
    the entire renderer again. Cache only the pure pixel result (never DB or
    request state); callers receive a copy so the cached array cannot be edited.
    """
    rgb = np.frombuffer(pixel_bytes, dtype=np.uint8).reshape((height, width, 3))
    return _dither_codes(
        rgb, dither, strength, palette_id=palette_id, auto_enhance=auto_enhance
    )


def quantize_region(
    rgb: Image.Image | np.ndarray,
    dither: str = DEFAULT_DITHER,
    strength: float = 1.0,
    *,
    palette_id: str = "e6_default",
    auto_enhance: bool = False,
) -> np.ndarray:
    """Quantize an arbitrary HxW RGB image/region into E6 hardware colour codes."""
    if isinstance(rgb, Image.Image):
        rgb = np.asarray(rgb.convert("RGB"))
    arr = np.asarray(rgb)
    if arr.dtype != np.uint8:
        arr = np.clip(arr, 0, 255).astype(np.uint8)
    if arr.ndim != 3 or arr.shape[2] != 3:
        raise ValueError(f"expected HxWx3 RGB array, got {arr.shape}")
    if dither not in SUPPORTED_DITHERS:
        raise ValueError(f"unsupported dither: {dither}")
    h, w = arr.shape[:2]
    strength = max(0.0, min(2.0, float(strength)))
    palette_id = palette_id if palette_id in PALETTE_PROFILES else "e6_default"
    return _quantize_region_cached(
        np.ascontiguousarray(arr).tobytes(),
        w, h, dither, strength, palette_id, bool(auto_enhance),
    ).copy()


def quantize(
    rgb: Image.Image | np.ndarray,
    dither: str = "floyd_steinberg",
    strength: float = 1.0,
    *,
    palette_id: str = "e6_default",
    auto_enhance: bool = False,
) -> np.ndarray:
    """Quantize 800x480 RGB to hardware colour codes."""
    if isinstance(rgb, Image.Image):
        rgb = np.asarray(rgb.convert("RGB"))
    arr = np.asarray(rgb)
    if arr.shape != (HEIGHT, WIDTH, 3):
        raise ValueError(f"expected {WIDTH}x{HEIGHT} RGB, got {arr.shape}")
    if arr.dtype != np.uint8:
        arr = np.clip(arr, 0, 255).astype(np.uint8)
    return _dither_codes(arr, dither, strength, palette_id=palette_id, auto_enhance=auto_enhance)


def rotate_codes_for_hardware(codes: np.ndarray, orientation_deg: int) -> np.ndarray:
    """Convert upright portrait/rotated display codes to physical 800x480 hardware matrix.

    orientation_deg represents how the physical frame is mounted clockwise relative to 0 deg:
    - 0: upright 800x480 -> unchanged
    - 90: frame mounted 90 deg CW (portrait 480x800 upright) -> rotate buffer 90 deg CCW
    - 180: frame mounted upside down (800x480) -> rotate 180 deg
    - 270: frame mounted 270 deg CW (portrait 480x800 upright) -> rotate buffer 90 deg CW
    """
    deg = int(orientation_deg or 0)
    if deg == 0:
        return codes
    if deg == 90:
        return np.ascontiguousarray(np.rot90(codes, k=1))
    if deg == 180:
        return np.ascontiguousarray(np.rot90(codes, k=2))
    if deg == 270:
        return np.ascontiguousarray(np.rot90(codes, k=3))
    raise ValueError("orientation_deg must be 0/90/180/270")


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


def encode_e6(
    image: Image.Image | np.ndarray,
    *,
    dither: str = "floyd_steinberg",
    strength: float = 1.0,
    palette_id: str = "e6_default",
    auto_enhance: bool = False,
) -> bytes:
    rgb = image.convert("RGB") if isinstance(image, Image.Image) else image
    return encode_codes(quantize(rgb, dither=dither, strength=strength, palette_id=palette_id, auto_enhance=auto_enhance))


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


def rgb_from_codes(codes: np.ndarray, palette_id: str = "e6_default") -> np.ndarray:
    codes = np.asarray(codes)
    pid = palette_id if palette_id in PALETTE_PROFILES else "e6_default"
    rgb_map = PALETTE_PROFILES[pid]["rgb"]
    out = np.empty((codes.shape[0], codes.shape[1], 3), dtype=np.uint8)
    for code, rgb in rgb_map.items():
        out[codes == code] = rgb
    return out


def preview_png_from_codes(codes: np.ndarray, palette_id: str = "e6_default") -> bytes:
    img = Image.fromarray(rgb_from_codes(codes, palette_id=palette_id))
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=False)
    return buf.getvalue()


def preview_png_from_frame(frame: bytes, palette_id: str = "e6_default") -> bytes:
    return preview_png_from_codes(decode_e6(frame).codes, palette_id=palette_id)


def color_histogram_from_codes(codes: np.ndarray) -> dict[str, int]:
    vals, counts = np.unique(codes, return_counts=True)
    hist = {CODE_NAMES[c]: 0 for c in ALLOWED_CODES}
    for v, c in zip(vals, counts):
        name = CODE_NAMES.get(int(v))
        if name:
            hist[name] = int(c)
    return hist


def frame_stats(frame: bytes) -> dict:
    dec = decode_e6(frame)
    return {
        "byte_size": len(frame),
        "sha256": hashlib.sha256(frame).hexdigest(),
        "color_histogram": color_histogram_from_codes(dec.codes),
        "header": dec.header,
        "palette_hex": _HEX,
        "renderer_version": RENDERER_VERSION,
    }


def palette_profiles_public() -> list[dict]:
    items = []
    for pid, meta in PALETTE_PROFILES.items():
        rgb_map = meta["rgb"]
        items.append({
            "id": pid,
            "name": meta["name"],
            "codes": 6,
            "note": meta["note"],
            "colors": [
                {"code": code, "name": CODE_NAMES[code], "label": CODE_LABELS_ZH[code], "hex": "#%02x%02x%02x" % rgb_map[code]}
                for code in ALLOWED_CODES
            ],
        })
    return items


def rotate_rgb_for_orientation(image: Image.Image, orientation_deg: int) -> Image.Image:
    """Bake semantic orientation into the portrait/landscape source before layout."""
    deg = int(orientation_deg or 0)
    if deg == 0:
        return image
    if deg not in (90, 180, 270):
        raise ValueError("orientation_deg must be 0/90/180/270")
    # PIL rotates counter-clockwise for positive angles; negate so positive value means clockwise.
    return image.rotate(-deg, expand=True)
