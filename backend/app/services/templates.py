"""Curated museum, editorial and utility E6 composition templates.

Key architectural upgrades:
- Layered rendering: photo regions are dithered cleanly inside isolated rectangles
  (zero error bleed into white mats), while frames, hairlines, typography, vector
  weather icons, Chinese seals and QR codes are stamped onto a crisp hardware-code
  overlay (zero coloured dither confetti around text).
- Schema-driven editable text slots: every template declares exact editable slots
  with sensible context defaults; user edits in Studio override defaults without
  mutating the underlying MediaAsset unless explicitly requested.
- True portrait (480x800) layout support for 90/270 deg vertical hanging, plus
  photo-less text/quote/message cards (`note_card_v1`).
"""
from __future__ import annotations

import calendar
import math
import os
from dataclasses import dataclass, field
from datetime import datetime
from functools import lru_cache
from typing import Any, Callable

import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont, ImageOps

from . import e6
from .e6 import CALIBRATED_RGB

W, H = 800, 480

# Hardware colour codes (exact nibbles)
C_INK = 0
C_PAPER = 1
C_YELLOW = 2
C_RED = 3
C_BLUE = 5
C_GREEN = 6

ACCENT_CODE_MAP = {
    "red": C_RED,
    "blue": C_BLUE,
    "yellow": C_YELLOW,
    "green": C_GREEN,
    "ink": C_INK,
    "black": C_INK,
}

# Photo fitting modes exposed through each template's ``params_schema``.
# ``contain`` keeps its historical paper-matte default; the matte colour is a
# separate, optional parameter so existing saved ``fit_mode=contain`` configs
# keep working unchanged.
FIT_MODES = ("cover", "contain", "smart", "blur")
MATTE_COLORS = ("paper", "ink", "auto")
SMART_FIT_MAX_CROP = 0.12
_FIT_ALIASES = {
    "fill": ("cover", "paper"),
    "crop": ("cover", "paper"),
    "contain_paper": ("contain", "paper"),
    "contain_ink": ("contain", "ink"),
    "contain_auto": ("contain", "auto"),
}
_MATTE_ALIASES = {
    "white": "paper",
    "cream": "paper",
    "black": "ink",
    "contrast": "auto",
    "automatic": "auto",
}

# sRGB constants retained for backwards compatibility
INK = CALIBRATED_RGB[C_INK]
PAPER = CALIBRATED_RGB[C_PAPER]
YELLOW = CALIBRATED_RGB[C_YELLOW]
RED = CALIBRATED_RGB[C_RED]
BLUE = CALIBRATED_RGB[C_BLUE]
GREEN = CALIBRATED_RGB[C_GREEN]


def _normalize_fit_mode(value: Any, default: str = "cover") -> str:
    raw = str(value or "").strip().lower()
    if raw in _FIT_ALIASES:
        raw = _FIT_ALIASES[raw][0]
    fallback = default if default in FIT_MODES else "cover"
    return raw if raw in FIT_MODES else fallback


def _normalize_matte_color(value: Any, default: str = "paper") -> str:
    raw = str(value or "").strip().lower()
    raw = _MATTE_ALIASES.get(raw, raw)
    fallback = default if default in MATTE_COLORS else "paper"
    return raw if raw in MATTE_COLORS else fallback


def _cover_crop_fraction(src_w: int, src_h: int, box_w: int, box_h: int) -> float:
    """Fraction of source area lost by a centered cover crop (0 = same ratio)."""
    try:
        iw, ih, bw, bh = float(src_w), float(src_h), float(box_w), float(box_h)
    except (TypeError, ValueError):
        return 0.0
    if min(iw, ih, bw, bh) <= 0:
        return 0.0
    sx, sy = bw / iw, bh / ih
    return max(0.0, min(1.0, 1.0 - min(sx, sy) / max(sx, sy)))


def _smart_prefers_cover(src_w: int, src_h: int, box_w: int, box_h: int) -> bool:
    """Cover is aesthetically preferable when only a small edge strip is lost."""
    return _cover_crop_fraction(src_w, src_h, box_w, box_h) <= SMART_FIT_MAX_CROP


def _auto_matte_code(img: Image.Image) -> int:
    """Pick a deterministic high-contrast matte from the image's border tone.

    Pale, low-chroma borders look best on an ink-black matte; dark or richly
    coloured borders need the breathing room of paper white. Sampling a small
    downscaled probe and clamping the border band to at least one pixel keeps
    this safe for tiny thumbnails and portrait images.
    """
    try:
        probe = img.convert("RGB")
        if max(probe.size) > 96:
            probe.thumbnail((96, 96), Image.Resampling.BOX)
        arr = np.asarray(probe, dtype=np.float32)
    except Exception:
        return C_PAPER
    if arr.ndim != 3 or arr.shape[0] == 0 or arr.shape[1] == 0:
        return C_PAPER
    h, w = arr.shape[:2]
    band_y = max(1, min(h, int(math.ceil(h * 0.10))))
    band_x = max(1, min(w, int(math.ceil(w * 0.10))))
    edges = np.concatenate(
        [
            arr[:band_y, :, :].reshape(-1, 3),
            arr[h - band_y:, :, :].reshape(-1, 3),
            arr[:, :band_x, :].reshape(-1, 3),
            arr[:, w - band_x:, :].reshape(-1, 3),
        ],
        axis=0,
    )
    if edges.size == 0:
        return C_PAPER
    r, g, b = edges[:, 0], edges[:, 1], edges[:, 2]
    lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255.0
    mx = edges.max(axis=1)
    mn = edges.min(axis=1)
    sat = (mx - mn) / np.maximum(mx, 1.0)
    pale = float(lum.mean()) >= 0.58 and float(sat.mean()) <= 0.45
    return C_INK if pale else C_PAPER


def _matte_code_for(img: Image.Image, matte_color: str) -> int:
    matte = _normalize_matte_color(matte_color)
    if matte == "ink":
        return C_INK
    if matte == "auto":
        return _auto_matte_code(img)
    return C_PAPER


_FONT_META: dict[int, tuple[int, str, str]] = {}
_NO_LINE_START = frozenset("。，、！？；：）》」』】…—·,.;:!?")


@lru_cache(maxsize=512)
def _font(size: int, weight: str = "regular", family: str = "sans") -> ImageFont.FreeTypeFont:
    size = max(9, int(size))
    bold = weight == "bold"
    if family == "serif":
        env = os.environ.get("PP_FONT_SERIF_BOLD" if bold else "PP_FONT_SERIF", "")
        candidates = [
            env,
            "/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc" if bold else "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc",
            "/usr/share/fonts/truetype/noto/NotoSerifSC-Bold.ttf" if bold else "/usr/share/fonts/truetype/noto/NotoSerifSC-Regular.ttf",
            "C:/Windows/Fonts/NotoSerifSC-VF.ttf",
            "C:/Windows/Fonts/STSONG.TTF",
            "C:/Windows/Fonts/simsunb.ttf" if bold else "C:/Windows/Fonts/simsun.ttc",
            "C:/Windows/Fonts/georgiab.ttf" if bold else "C:/Windows/Fonts/georgia.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf",
        ]
    elif family == "kai":
        env = os.environ.get("PP_FONT_KAI", "")
        candidates = [
            env,
            "/usr/share/fonts/truetype/lxgw/LXGWWenKai-Regular.ttf",
            "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc",
            "C:/Windows/Fonts/STKAITI.TTF",
            "C:/Windows/Fonts/simkai.ttf",
            "C:/Windows/Fonts/STFANGSO.TTF",
            "C:/Windows/Fonts/NotoSerifSC-VF.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf",
        ]
    elif family == "mono":
        env = os.environ.get("PP_FONT_MONO", "")
        candidates = [
            env,
            "/usr/share/fonts/truetype/jetbrains-mono/JetBrainsMono-Regular.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
            "C:/Windows/Fonts/consolab.ttf" if bold else "C:/Windows/Fonts/consola.ttf",
            "C:/Windows/Fonts/msyh.ttc",
        ]
    else:
        env = os.environ.get("PP_FONT_BOLD" if bold else "PP_FONT_REGULAR", "")
        candidates = [
            env,
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc" if bold else "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/truetype/noto/NotoSansSC-Bold.ttf" if bold else "/usr/share/fonts/truetype/noto/NotoSansSC-Regular.ttf",
            "C:/Windows/Fonts/NotoSansSC-VF.ttf",
            "C:/Windows/Fonts/msyhbd.ttc" if bold else "C:/Windows/Fonts/msyh.ttc",
            "C:/Windows/Fonts/simhei.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        ]
    for path in candidates:
        if path and os.path.isfile(path):
            try:
                font = ImageFont.truetype(path, size)
                # Try setting variable weight axis when supported (e.g. Noto*SC-VF.ttf).
                try:
                    axes = font.get_variation_axes()
                    if axes:
                        target_w = 680 if bold else 400
                        font.set_variation_by_axes([target_w])
                except Exception:
                    pass
                _FONT_META[id(font)] = (size, weight, family)
                return font
            except Exception:
                continue
    fallback = ImageFont.load_default()
    _FONT_META[id(fallback)] = (size, weight, family)
    return fallback


def _cjk_safe_font(font, text: str):
    """Switch Latin-only monospace fonts to CJK-capable sans whenever text contains CJK glyphs."""
    meta = _FONT_META.get(id(font))
    if meta and meta[2] == "mono" and any(ord(ch) > 127 for ch in (text or "")):
        return _font(meta[0], meta[1], "sans")
    return font


# ------------------------------------------------------------------ layered canvas


@dataclass
class PhotoPlacement:
    image: Image.Image
    box: tuple[int, int, int, int]  # (x, y, w, h)
    radius: int = 0


@dataclass
class ComposedTemplate:
    width: int
    height: int
    bg_code: int
    photos: list[PhotoPlacement] = field(default_factory=list)
    crisp_codes: np.ndarray | None = None
    crisp_mask: np.ndarray | None = None
    resolved_texts: dict[str, str] = field(default_factory=dict)


class CrispCanvas:
    """Crisp hardware-6-colour drawing surface layered cleanly over dithered photos.

    Every primitive stamps pure hardware nibble codes (0/1/2/3/5/6) with zero
    anti-aliasing rainbow fringes on Spectra-6 e-paper.
    """

    def __init__(self, width: int, height: int, bg_code: int = C_PAPER):
        self.w = width
        self.h = height
        self.bg_code = bg_code
        self.photos: list[PhotoPlacement] = []
        self.codes = np.full((height, width), bg_code, dtype=np.uint8)
        self.mask = np.zeros((height, width), dtype=bool)
        self._measure_img = Image.new("L", (1, 1), 0)
        self._measure_draw = ImageDraw.Draw(self._measure_img)

    def _stamp_mask(self, mask_img: Image.Image, code: int, threshold: int = 110, offset: tuple[int, int] = (0, 0)):
        arr = np.asarray(mask_img)
        hit = arr >= threshold
        if not hit.any():
            return
        ox, oy = offset
        mh, mw = hit.shape
        x0 = max(0, ox)
        y0 = max(0, oy)
        x1 = min(self.w, ox + mw)
        y1 = min(self.h, oy + mh)
        if x0 >= x1 or y0 >= y1:
            return
        sub = hit[y0 - oy:y1 - oy, x0 - ox:x1 - ox]
        self.codes[y0:y1, x0:x1][sub] = code
        self.mask[y0:y1, x0:x1][sub] = True

    def _clear_photo_mask(self, x: int, y: int, w: int, h: int):
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(self.w, x + w), min(self.h, y + h)
        if x0 < x1 and y0 < y1:
            self.mask[y0:y1, x0:x1] = False

    def place_photo(
        self,
        img: Image.Image | None,
        box: tuple[int, int, int, int],
        *,
        fit: str = "cover",
        bg_code: int | None = None,
        radius: int = 0,
        matte_color: str = "paper",
        centering: tuple[float, float] = (0.5, 0.42),
    ) -> PhotoPlacement | None:
        """Place a photo in ``box`` using one of :data:`FIT_MODES`.

        Cover fills and center-crops. Contain keeps the whole image inside the
        box and paints the rest with the selected matte. Smart chooses between
        those two from the crop loss and picks a contrasting matte. Blur lays a
        softened cover crop behind a sharply contained foreground. An explicit
        ``bg_code`` still overrides the contain matte for legacy callers.
        """
        if img is None:
            return None
        x, y, bw, bh = box
        if bw <= 0 or bh <= 0:
            return None
        src = img.convert("RGB")

        raw_fit = str(fit or "").strip().lower()
        alias = _FIT_ALIASES.get(raw_fit)
        if alias is not None:
            mode, alias_matte = alias
            if raw_fit not in ("fill", "crop"):
                matte_color = alias_matte
        else:
            mode = raw_fit if raw_fit in FIT_MODES else "cover"
        matte = _normalize_matte_color(matte_color)

        if mode == "smart":
            if _smart_prefers_cover(src.width, src.height, bw, bh):
                mode = "cover"
            else:
                mode = "contain"
                matte = "auto"

        if mode == "blur":
            # Cinematic soft backdrop: a blurred cover crop with a slightly
            # muted, darkened tone so the crisp contained print stays the star.
            backdrop = ImageOps.fit(src, (bw, bh), method=Image.Resampling.LANCZOS, centering=centering)
            blur_radius = max(1.0, min(bw, bh) * 0.035)
            backdrop = backdrop.filter(ImageFilter.GaussianBlur(radius=blur_radius))
            backdrop = ImageEnhance.Color(backdrop).enhance(0.86)
            backdrop = ImageEnhance.Brightness(backdrop).enhance(0.80)
            self._clear_photo_mask(x, y, bw, bh)
            self.photos.append(PhotoPlacement(image=backdrop, box=(x, y, bw, bh), radius=radius))
            margin = max(3, int(round(min(bw, bh) * 0.045)))
            margin = min(margin, max(0, (min(bw, bh) - 4) // 2))
            inner_w, inner_h = max(1, bw - margin * 2), max(1, bh - margin * 2)
            fitted = src.copy()
            fitted.thumbnail((inner_w, inner_h), Image.Resampling.LANCZOS)
            px = x + margin + (inner_w - fitted.width) // 2
            py = y + margin + (inner_h - fitted.height) // 2
            placed = PhotoPlacement(image=fitted, box=(px, py, fitted.width, fitted.height), radius=radius)
            self._clear_photo_mask(px, py, fitted.width, fitted.height)
            self.photos.append(placed)
            return placed

        if mode == "contain":
            code = bg_code if bg_code is not None else _matte_code_for(src, matte)
            # Paint the complete photo region first; only the fitted print
            # punches through the crisp overlay mask.
            self.rect((x, y, x + bw - 1, y + bh - 1), fill=code, radius=radius)
            fitted = src.copy()
            fitted.thumbnail((bw, bh), Image.Resampling.LANCZOS)
            px = x + (bw - fitted.width) // 2
            py = y + (bh - fitted.height) // 2
            placed = PhotoPlacement(image=fitted, box=(px, py, fitted.width, fitted.height), radius=radius)
            self._clear_photo_mask(px, py, fitted.width, fitted.height)
            self.photos.append(placed)
            return placed

        if bg_code is not None and bg_code != self.bg_code:
            self.rect((x, y, x + bw - 1, y + bh - 1), fill=bg_code, radius=radius)
        fitted = ImageOps.fit(src, (bw, bh), method=Image.Resampling.LANCZOS, centering=centering)
        placed = PhotoPlacement(image=fitted, box=(x, y, bw, bh), radius=radius)
        self._clear_photo_mask(x, y, bw, bh)
        self.photos.append(placed)
        return placed

    def rect(self, xy: tuple[int, int, int, int], *, fill: int | None = None, outline: int | None = None, width: int = 1, radius: int = 0):
        x0, y0, x1, y1 = [int(round(v)) for v in xy]
        if x1 < x0 or y1 < y0:
            return
        if radius <= 0 and outline is None and fill is not None:
            cx0, cy0 = max(0, x0), max(0, y0)
            cx1, cy1 = min(self.w, x1 + 1), min(self.h, y1 + 1)
            if cx0 < cx1 and cy0 < cy1:
                self.codes[cy0:cy1, cx0:cx1] = fill
                self.mask[cy0:cy1, cx0:cx1] = True
            return
        pad = max(2, width + 1)
        bx0, by0 = x0 - pad, y0 - pad
        bw, bh = (x1 - x0) + pad * 2 + 1, (y1 - y0) + pad * 2 + 1
        local_xy = (pad, pad, pad + (x1 - x0), pad + (y1 - y0))
        if fill is not None:
            m = Image.new("L", (bw, bh), 0)
            d = ImageDraw.Draw(m)
            if radius > 0:
                d.rounded_rectangle(local_xy, radius=radius, fill=255)
            else:
                d.rectangle(local_xy, fill=255)
            self._stamp_mask(m, fill, 128, (bx0, by0))
        if outline is not None and width > 0:
            m = Image.new("L", (bw, bh), 0)
            d = ImageDraw.Draw(m)
            if radius > 0:
                d.rounded_rectangle(local_xy, radius=radius, outline=255, width=width)
            else:
                d.rectangle(local_xy, outline=255, width=width)
            self._stamp_mask(m, outline, 128, (bx0, by0))

    def line(self, xy: tuple[int, int, int, int], code: int, width: int = 1):
        x0, y0, x1, y1 = [int(round(v)) for v in xy]
        if y0 == y1 and width >= 1:
            lx0, lx1 = max(0, min(x0, x1)), min(self.w, max(x0, x1) + 1)
            ly0, ly1 = max(0, y0 - width // 2), min(self.h, y0 - width // 2 + width)
            if lx0 < lx1 and ly0 < ly1:
                self.codes[ly0:ly1, lx0:lx1] = code
                self.mask[ly0:ly1, lx0:lx1] = True
            return
        if x0 == x1 and width >= 1:
            ly0, ly1 = max(0, min(y0, y1)), min(self.h, max(y0, y1) + 1)
            lx0, lx1 = max(0, x0 - width // 2), min(self.w, x0 - width // 2 + width)
            if lx0 < lx1 and ly0 < ly1:
                self.codes[ly0:ly1, lx0:lx1] = code
                self.mask[ly0:ly1, lx0:lx1] = True
            return
        m = Image.new("L", (self.w, self.h), 0)
        ImageDraw.Draw(m).line((x0, y0, x1, y1), fill=255, width=width)
        self._stamp_mask(m, code, 110)

    def ellipse(self, xy: tuple[int, int, int, int], *, fill: int | None = None, outline: int | None = None, width: int = 1):
        x0, y0, x1, y1 = [int(round(v)) for v in xy]
        pad = max(2, width + 1)
        bx0, by0 = x0 - pad, y0 - pad
        bw, bh = (x1 - x0) + pad * 2 + 1, (y1 - y0) + pad * 2 + 1
        if bw <= 0 or bh <= 0:
            return
        local_xy = (pad, pad, pad + (x1 - x0), pad + (y1 - y0))
        if fill is not None:
            m = Image.new("L", (bw, bh), 0)
            ImageDraw.Draw(m).ellipse(local_xy, fill=255)
            self._stamp_mask(m, fill, 128, (bx0, by0))
        if outline is not None and width > 0:
            m = Image.new("L", (bw, bh), 0)
            ImageDraw.Draw(m).ellipse(local_xy, outline=255, width=width)
            self._stamp_mask(m, outline, 120, (bx0, by0))

    def polygon(self, pts: list[tuple[int, int]], *, fill: int | None = None, outline: int | None = None):
        if not pts:
            return
        m = Image.new("L", (self.w, self.h), 0)
        if fill is not None:
            ImageDraw.Draw(m).polygon(pts, fill=255)
            self._stamp_mask(m, fill, 128)
        if outline is not None:
            m2 = Image.new("L", (self.w, self.h), 0)
            ImageDraw.Draw(m2).polygon(pts, outline=255)
            self._stamp_mask(m2, outline, 120)

    def text_width(self, text: str, font) -> float:
        return float(self._measure_draw.textlength(text or "", font=font))

    def wrap(self, text: str, font, max_width: int, max_lines: int = 3) -> list[str]:
        font = _cjk_safe_font(font, text)
        raw_lines = (text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
        lines: list[str] = []
        truncated = False
        for para in raw_lines:
            para = para.strip()
            if not para:
                continue
            cur = ""
            for ch in para:
                trial = cur + ch
                if self.text_width(trial, font) <= max_width:
                    cur = trial
                elif ch in _NO_LINE_START and len(cur) >= 2:
                    # Kinsoku (避头尾): never push a lone closing punctuation mark to the start of a new line.
                    lines.append(cur[:-1].rstrip())
                    cur = cur[-1] + ch
                    if len(lines) >= max_lines:
                        truncated = True
                        break
                else:
                    if cur:
                        lines.append(cur.rstrip())
                    cur = ch.lstrip()
                    if len(lines) >= max_lines:
                        truncated = True
                        break
            if truncated:
                break
            if cur:
                lines.append(cur.rstrip())
                if len(lines) >= max_lines:
                    break
        if len(lines) > max_lines:
            lines = lines[:max_lines]
            truncated = True
        full_compact = "".join(p.strip() for p in raw_lines if p.strip())
        if lines and (truncated or len("".join(lines)) < len(full_compact)):
            last = lines[-1]
            while last and self.text_width(last + "…", font) > max_width:
                last = last[:-1]
            lines[-1] = last.rstrip() + "…"
        return lines

    def text(
        self,
        xy: tuple[int, int],
        text: str,
        font,
        code: int = C_INK,
        *,
        anchor: str = "la",
        max_width: int | None = None,
        max_lines: int = 1,
        line_ratio: float = 1.38,
    ) -> int:
        if not text:
            return int(xy[1])
        font = _cjk_safe_font(font, text)
        lines = self.wrap(text, font, max_width, max_lines) if max_width else [text]
        if not lines:
            return int(xy[1])
        x, y = int(round(xy[0])), int(round(xy[1]))
        fsize = int(getattr(font, "size", 16))
        step = max(fsize + 3, int(round(fsize * line_ratio)))
        # Crisp threshold tuned by font size: smaller fonts get lower threshold so strokes never drop out.
        thresh = 92 if fsize <= 14 else (106 if fsize <= 22 else 120)
        m = Image.new("L", (self.w, self.h), 0)
        d = ImageDraw.Draw(m)
        cy = y
        for ln in lines:
            d.text((x, cy), ln, font=font, fill=255, anchor=anchor)
            cy += step
        self._stamp_mask(m, code, thresh)
        return cy

    def vertical_text(
        self,
        x_right: int,
        y_top: int,
        text: str,
        font,
        code: int = C_INK,
        *,
        max_height: int = 340,
        max_cols: int = 3,
        char_ratio: float = 1.18,
        col_ratio: float = 1.62,
    ) -> tuple[int, int]:
        """Draw authentic right-to-left vertical Chinese typography."""
        clean = (text or "").replace("\r\n", "\n").replace("\r", "\n").strip()
        if not clean:
            return x_right, y_top
        fsize = int(getattr(font, "size", 24))
        step_y = max(fsize + 2, int(round(fsize * char_ratio)))
        step_x = max(fsize + 8, int(round(fsize * col_ratio)))
        punct_map = {"，": "、", "。": "。", "“": "「", "”": "」", "（": "︵", "）": "︶", "—": "│", "-": "│"}

        cols: list[list[str]] = []
        for para in clean.split("\n"):
            para = para.strip()
            if not para:
                continue
            col: list[str] = []
            for ch in para:
                if (len(col) + 1) * step_y > max_height and col:
                    cols.append(col)
                    col = []
                    if len(cols) >= max_cols:
                        break
                col.append(punct_map.get(ch, ch))
            if col and len(cols) < max_cols:
                cols.append(col)
            if len(cols) >= max_cols:
                break

        m = Image.new("L", (self.w, self.h), 0)
        d = ImageDraw.Draw(m)
        last_x = x_right
        max_y = y_top
        for ci, col in enumerate(cols):
            cx = x_right - ci * step_x
            last_x = cx
            cy = y_top
            for ch in col:
                d.text((cx, cy), ch, font=font, fill=255, anchor="ma")
                cy += step_y
                max_y = max(max_y, cy)
        self._stamp_mask(m, code, 108 if fsize <= 22 else 118)
        return last_x, max_y

    def seal_stamp(self, x: int, y: int, text: str, *, size: int = 38, code: int = C_RED):
        """Draw a traditional Chinese vermilion square seal stamp (朱红印章)."""
        chars = [c for c in (text or "").strip() if not c.isspace()][:4]
        if not chars:
            return
        self.rect((x, y, x + size, y + size), fill=code, radius=4)
        self.rect((x + 3, y + 3, x + size - 3, y + size - 3), outline=C_PAPER, width=1, radius=2)
        if len(chars) == 1:
            f = _font(int(size * 0.56), "bold", "serif")
            self.text((x + size // 2, y + size // 2), chars[0], f, C_PAPER, anchor="mm")
        elif len(chars) == 2:
            f = _font(int(size * 0.36), "bold", "serif")
            self.text((x + size // 2, y + int(size * 0.31)), chars[0], f, C_PAPER, anchor="mm")
            self.text((x + size // 2, y + int(size * 0.70)), chars[1], f, C_PAPER, anchor="mm")
        else:
            # Classic 2x2 seal reading top-right -> bottom-right -> top-left -> bottom-left
            f = _font(int(size * 0.34), "bold", "serif")
            slots = [
                (x + int(size * 0.69), y + int(size * 0.32)),
                (x + int(size * 0.69), y + int(size * 0.70)),
                (x + int(size * 0.31), y + int(size * 0.32)),
                (x + int(size * 0.31), y + int(size * 0.70)),
            ]
            for ch, pos in zip(chars, slots):
                self.text(pos, ch, f, C_PAPER, anchor="mm")

    def weather_glyph(self, x: int, y: int, kind: str, *, size: int = 40, ink: int = C_INK, accent: int = C_YELLOW):
        """Crisp geometric editorial weather icon."""
        cx = x + size // 2
        cy = y + size // 2
        r = max(6, size // 4)
        k = (kind or "cloudy").lower()
        if any(tok in k for tok in ("sun", "clear", "晴")):
            self.ellipse((cx - r, cy - r, cx + r, cy + r), fill=accent, outline=ink, width=2)
            for deg in range(0, 360, 45):
                rad = math.radians(deg)
                x0 = int(round(cx + (r + 4) * math.cos(rad)))
                y0 = int(round(cy + (r + 4) * math.sin(rad)))
                x1 = int(round(cx + (r + max(7, size // 5)) * math.cos(rad)))
                y1 = int(round(cy + (r + max(7, size // 5)) * math.sin(rad)))
                self.line((x0, y0, x1, y1), ink, width=2)
        elif any(tok in k for tok in ("rain", "雨", "雪", "snow", "雷")):
            # Crisp cloud silhouette + crisp angled rain strokes
            self.rect((x + 6, y + size // 2 - 4, x + size - 6, y + size // 2 + 6), fill=C_PAPER, outline=ink, width=2, radius=5)
            self.ellipse((x + 9, y + size // 4 - 2, x + size // 2 + 4, y + size // 2 + 4), fill=C_PAPER, outline=ink, width=2)
            self.ellipse((x + size // 2 - 4, y + size // 4 + 2, x + size - 7, y + size // 2 + 5), fill=C_PAPER, outline=ink, width=2)
            self.rect((x + 9, y + size // 2 - 3, x + size - 9, y + size // 2 + 4), fill=C_PAPER)
            for i in range(3):
                rx = x + int(size * (0.28 + i * 0.22))
                self.line((rx, y + size // 2 + 10, rx - 4, y + size - 3), C_BLUE, width=2)
        else:
            # Partly cloudy / overcast
            self.ellipse((x + size // 2, y + 4, x + size - 4, y + size // 2), fill=accent, outline=ink, width=2)
            self.rect((x + 5, y + size // 2 - 2, x + size - 8, y + size - 6), fill=C_PAPER, outline=ink, width=2, radius=6)
            self.ellipse((x + 8, y + size // 3 - 1, x + size // 2 + 6, y + size - 8), fill=C_PAPER, outline=ink, width=2)
            self.rect((x + 8, y + size // 2 + 1, x + size - 11, y + size - 8), fill=C_PAPER)

    def postmark(self, cx: int, cy: int, city: str, date_str: str, *, radius: int = 30, code: int = C_RED):
        """Draw a refined circular postal cancellation mark."""
        self.ellipse((cx - radius, cy - radius, cx + radius, cy + radius), outline=code, width=2)
        inner = radius - 5
        self.ellipse((cx - inner, cy - inner, cx + inner, cy + inner), outline=code, width=1)
        # Cancellation wave lines extending left with clean 7px separation from circle edge
        for dy in (-10, 0, 10):
            self.line((cx - radius - 28, cy + dy, cx - radius - 7, cy + dy), code, width=1)
        primary_city = (city or "POST").split("·")[0].strip()[:4]
        self.text((cx, cy - 6), primary_city, _font(9, "bold", "sans"), code, anchor="mm")
        short_d = (date_str or "")[-5:] if len(date_str or "") >= 5 else (date_str or "")
        self.text((cx, cy + 7), short_d, _font(9, "bold", "mono"), code, anchor="mm")

    def battery_badge(self, x: int, y: int, percent: int, *, charging: bool = False, code: int = C_INK):
        w, h = 24, 12
        body_code = C_RED if percent <= 20 and not charging else code
        self.rect((x, y, x + w, y + h), outline=body_code, width=1, radius=2)
        self.rect((x + w + 1, y + 3, x + w + 3, y + h - 3), fill=body_code)
        fill_w = max(2, int(round((w - 4) * max(0, min(100, percent)) / 100.0)))
        self.rect((x + 2, y + 2, x + 2 + fill_w, y + h - 2), fill=C_GREEN if charging else body_code)
        self.text((x + w + 7, y + h // 2), f"{percent}%", _font(11, "regular", "mono"), body_code, anchor="lm")

    def qr_code(self, x: int, y: int, data: str, *, size: int = 68, fg: int = C_INK, bg: int = C_PAPER):
        if not data:
            return
        try:
            import qrcode
            qr = qrcode.QRCode(version=None, error_correction=qrcode.constants.ERROR_CORRECT_L, box_size=1, border=1)
            qr.add_data(data)
            qr.make(fit=True)
            mat = qr.get_matrix()
            n = len(mat)
            if n <= 0:
                return
            scale = max(1, size // n)
            actual = n * scale
            pad = max(2, (size - actual) // 2)
            self.rect((x, y, x + size - 1, y + size - 1), fill=bg, outline=fg, width=1)
            for r, row in enumerate(mat):
                for c, val in enumerate(row):
                    if val:
                        px = x + pad + c * scale
                        py = y + pad + r * scale
                        self.rect((px, py, px + scale - 1, py + scale - 1), fill=fg)
        except Exception:
            return

    def build(self, resolved_texts: dict[str, str]) -> ComposedTemplate:
        return ComposedTemplate(
            width=self.w,
            height=self.h,
            bg_code=self.bg_code,
            photos=self.photos,
            crisp_codes=self.codes,
            crisp_mask=self.mask,
            resolved_texts=resolved_texts,
        )


def _rounded_bool_mask(w: int, h: int, radius: int) -> np.ndarray:
    m = Image.new("L", (w, h), 0)
    ImageDraw.Draw(m).rounded_rectangle((0, 0, w - 1, h - 1), radius=radius, fill=255)
    return np.asarray(m) >= 128


def compose_to_codes(
    comp: ComposedTemplate,
    *,
    dither: str = e6.DEFAULT_DITHER,
    strength: float = 1.0,
    palette_id: str = "e6_default",
    auto_enhance: bool = False,
) -> np.ndarray:
    """Dither only photo regions cleanly and stamp crisp typography/vectors on top."""
    out = np.full((comp.height, comp.width), comp.bg_code, dtype=np.uint8)
    for pl in comp.photos:
        x, y, pw, ph = pl.box
        if pw <= 0 or ph <= 0:
            continue
        q = e6.quantize_region(pl.image, dither=dither, strength=strength, palette_id=palette_id, auto_enhance=auto_enhance)
        # Clip cleanly to canvas bounds
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(comp.width, x + pw), min(comp.height, y + ph)
        if x0 >= x1 or y0 >= y1:
            continue
        q_sub = q[y0 - y:y1 - y, x0 - x:x1 - x]
        if pl.radius > 0:
            rm = _rounded_bool_mask(pw, ph, pl.radius)[y0 - y:y1 - y, x0 - x:x1 - x]
            out[y0:y1, x0:x1][rm] = q_sub[rm]
        else:
            out[y0:y1, x0:x1] = q_sub
    if comp.crisp_codes is not None and comp.crisp_mask is not None:
        out[comp.crisp_mask] = comp.crisp_codes[comp.crisp_mask]
    return out


def compose_to_rgb(comp: ComposedTemplate, *, palette_id: str = "e6_default") -> Image.Image:
    """Compose an undithered RGB image (used for Before/After comparison and legacy API)."""
    pid = palette_id if palette_id in e6.PALETTE_PROFILES else "e6_default"
    rgb_map = e6.PALETTE_PROFILES[pid]["rgb"]
    arr = np.empty((comp.height, comp.width, 3), dtype=np.uint8)
    arr[:, :] = rgb_map[comp.bg_code]
    for pl in comp.photos:
        x, y, pw, ph = pl.box
        if pw <= 0 or ph <= 0:
            continue
        src = np.asarray(pl.image.convert("RGB"))
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(comp.width, x + pw), min(comp.height, y + ph)
        if x0 >= x1 or y0 >= y1:
            continue
        s_sub = src[y0 - y:y1 - y, x0 - x:x1 - x]
        if pl.radius > 0:
            rm = _rounded_bool_mask(pw, ph, pl.radius)[y0 - y:y1 - y, x0 - x:x1 - x]
            arr[y0:y1, x0:x1][rm] = s_sub[rm]
        else:
            arr[y0:y1, x0:x1] = s_sub
    if comp.crisp_codes is not None and comp.crisp_mask is not None:
        overlay_rgb = e6.rgb_from_codes(comp.crisp_codes, palette_id=pid)
        arr[comp.crisp_mask] = overlay_rgb[comp.crisp_mask]
    return Image.fromarray(arr)


# ------------------------------------------------------------------ slot resolution


def _texts_map(params: dict) -> dict[str, Any]:
    raw = params.get("texts")
    return raw if isinstance(raw, dict) else {}


def _slot(params: dict, key: str, default: str = "") -> str:
    """Resolve an editable text slot. Explicit empty string hides the slot."""
    texts = _texts_map(params)
    if key in texts and texts[key] is not None:
        return str(texts[key]).strip()
    return (default or "").strip()


def _show_caption(ctx: dict, params: dict) -> bool:
    if "show_caption" in params and params["show_caption"] is not None:
        return bool(params["show_caption"])
    return bool(ctx.get("show_caption", True))


def _accent(params: dict, default_code: int = C_RED) -> int:
    name = str(params.get("accent_color") or "").lower()
    return ACCENT_CODE_MAP.get(name, default_code)


def _font_family(params: dict, default: str = "serif") -> str:
    f = str(params.get("font_style") or "").lower()
    return f if f in ("serif", "kai", "sans", "mono") else default


def _fit_config(params: dict, default: str = "cover") -> tuple[str, str]:
    """Resolve ``fit_mode`` + ``matte_color`` with legacy aliases and safe fallbacks."""
    raw = str(params.get("fit_mode") or "").strip().lower()
    alias = _FIT_ALIASES.get(raw)
    if alias is not None:
        return alias
    fit = raw if raw in FIT_MODES else _normalize_fit_mode(default, "cover")
    if fit == "smart":
        return fit, "auto"
    matte = _normalize_matte_color(params.get("matte_color"), "paper")
    return fit, matte


def _fit_mode(params: dict, default: str = "cover") -> str:
    return _fit_config(params, default)[0]


def _matte_color(params: dict, default: str = "paper") -> str:
    raw_fit = str(params.get("fit_mode") or "").strip().lower()
    alias = _FIT_ALIASES.get(raw_fit)
    if alias is not None:
        return alias[1]
    if _normalize_fit_mode(raw_fit, "cover") == "smart":
        return "auto"
    return _normalize_matte_color(params.get("matte_color"), default)


def _fit_kwargs(params: dict, default: str = "cover") -> dict[str, str]:
    fit, matte = _fit_config(params, default)
    return {"fit": fit, "matte_color": matte}


def _weather_fields(ctx: dict) -> dict:
    w = ctx.get("weather") or {}
    if not w:
        return {}
    temp = w.get("temperature_c") if w.get("temperature_c") is not None else w.get("temp_c")
    cond = w.get("condition") or w.get("text") or ""
    icon = w.get("icon") or w.get("kind") or cond or "cloudy"
    high = w.get("high") if w.get("high") is not None else w.get("temp_max")
    low = w.get("low") if w.get("low") is not None else w.get("temp_min")
    city = w.get("city") or ctx.get("weather_city") or ""
    advice = w.get("dress_advice") or w.get("advice") or ""
    humidity = w.get("humidity_rh")
    return {"temp": temp, "condition": cond, "icon": icon, "high": high, "low": low, "city": city, "advice": advice, "humidity": humidity}


def _indoor_str(ctx: dict) -> str:
    """Environment line with an honest per-field source label.

    Device readings read "设备 …".  Networked fallback reads "联网·<city> …";
    it is outdoor weather and must never be presented as "室内" or hardware.
    A missing/unavailable reading produces no line at all.
    """
    env = ctx.get("environment") or ctx.get("indoor") or {}
    fields = env.get("fields") if isinstance(env, dict) else None
    if isinstance(fields, dict) and fields:
        t_entry = fields.get("temperature_c") or {}
        h_entry = fields.get("humidity_rh") or {}
        t = t_entry.get("value")
        rh = h_entry.get("value")
        t_label = str(t_entry.get("source_label") or "")
        h_label = str(h_entry.get("source_label") or "")
        if t is None and rh is None:
            return ""
        if t is not None and rh is not None and t_label and t_label == h_label:
            return f"{t_label} {float(t):.1f}°C · 湿度 {int(round(float(rh)))}%"
        parts = []
        if t is not None:
            parts.append(f"{t_label} {float(t):.1f}°C".strip())
        if rh is not None:
            parts.append(f"{h_label} 湿度 {int(round(float(rh)))}%".strip())
        return " · ".join(parts)
    # Backwards-compatible plain shape for callers that provide only values.
    t = env.get("temperature_c") if isinstance(env, dict) else None
    rh = env.get("humidity_rh") if isinstance(env, dict) else None
    source = str((env or {}).get("source") or "") if isinstance(env, dict) else ""
    label = "联网" if source == "weather" else ("设备" if source == "device" else "环境")
    parts = []
    if t is not None:
        parts.append(f"{label} {float(t):.1f}°C")
    if rh is not None:
        parts.append(f"湿度 {int(round(float(rh)))}%")
    return " · ".join(parts)


def _humidity_text(wf: dict) -> str:
    """Weather-widget humidity (networked outdoor weather); empty when unavailable."""
    h = wf.get("humidity")
    if h is None:
        return ""
    try:
        return f"湿度 {int(round(float(h)))}%"
    except (TypeError, ValueError):
        return ""


def _battery_val(ctx: dict) -> tuple[int | None, bool]:
    widgets = ctx.get("widgets") or {}
    bmode = (widgets.get("battery") or {}).get("mode", "low_only")
    if bmode == "hidden":
        return None, False
    pct = ctx.get("battery_percent")
    if pct is None and ctx.get("battery") is not None:
        b = float(ctx["battery"])
        pct = int(round(b * 100)) if b <= 1.0 else int(round(b))
    if pct is None:
        return None, False
    pct = max(0, min(100, int(pct)))
    if bmode == "low_only" and pct > 25:
        return None, False
    return pct, bool(ctx.get("charging", False))


def _maybe_qr(c: CrispCanvas, ctx: dict, params: dict, x: int, y: int, size: int = 62):
    if not params.get("show_qr"):
        return
    url = str(params.get("qr_url") or ctx.get("qr_url") or "").strip()
    if url:
        c.qr_code(x, y, url, size=size, fg=C_INK, bg=C_PAPER)


def _date_meta(ctx: dict) -> str:
    widgets = ctx.get("widgets") or {}
    show_date = (widgets.get("date") or {}).get("enabled", True)
    show_lunar = (widgets.get("lunar") or {}).get("enabled", True)
    parts = []
    if show_date and ctx.get("date_short"):
        parts.append(ctx["date_short"])
    if show_lunar and ctx.get("lunar"):
        parts.append(ctx["lunar"])
    return " · ".join(parts)


def _default_story(ctx: dict) -> str:
    if ctx.get("message_override"):
        return str(ctx["message_override"]).strip()
    if ctx.get("story"):
        return str(ctx["story"]).strip()
    ci = ctx.get("content_item") or {}
    if ci.get("body"):
        return str(ci["body"]).strip()
    return ""


# ================================================================== 14 TEMPLATES


def t_museum(img: Image.Image | None, ctx: dict, params: dict, extras: list[Image.Image], size: tuple[int, int]) -> ComposedTemplate:
    """01. 展厅版画 · Gallery Print — MoMA/UCCA wide paper mat + aligned exhibition placard."""
    cw, ch = size
    portrait = ch > cw
    c = CrispCanvas(cw, ch, C_PAPER)
    accent = _accent(params, C_RED)
    ff = _font_family(params, "serif")
    align = str(params.get("caption_align") or "left")
    if align not in ("left", "center", "right"):
        align = "left"
    show_cap = _show_caption(ctx, params)

    title_d = ctx.get("title") or ctx.get("location") or "无题作品"
    story_d = _default_story(ctx)
    meta_l_d = ctx.get("exif_summary") or ctx.get("location") or ("往年今日" if ctx.get("on_this_day_years") else "")
    meta_r_d = _date_meta(ctx)
    badge_d = f"NO. {ctx['now'].strftime('%m%d')}" if ctx.get("now") else "NO. 01"

    title = _slot(params, "title", title_d)
    subtitle = _slot(params, "subtitle", story_d)
    meta_left = _slot(params, "meta_left", meta_l_d)
    meta_right = _slot(params, "meta_right", meta_r_d)
    badge_no = _slot(params, "badge_no", badge_d)

    if portrait:
        mx = 32
        top = 34
        pw = cw - mx * 2
        ph = 528 if show_cap else ch - 68
    else:
        mx = 44
        top = 26
        pw = cw - mx * 2
        ph = 318 if show_cap else ch - 52

    fit_kwargs = _fit_kwargs(params, "cover" if portrait else "contain")
    # Compute exact rendered photo bounds so the hairline border & placard align with the print.
    if img is not None:
        placement = c.place_photo(img, (mx, top, pw, ph), **fit_kwargs)
        if placement is not None:
            px, py, aw, ah = placement.box
        else:
            px, py, aw, ah = mx, top, pw, ph
        # Delicate 1px gallery frame around the actual print (or cover/blur foreground)
        c.rect((px - 1, py - 1, px + aw, py + ah), outline=C_INK, width=1)
    else:
        px, py, aw, ah = mx, top, pw, ph

    if show_cap:
        # Align text cleanly to a balanced inner gallery track (never hugs far-left edge awkwardly)
        track_l = max(mx, min(px, mx + 80)) if not portrait else mx
        track_r = min(cw - mx, max(px + aw, cw - mx - 80)) if not portrait else cw - mx
        track_w = max(240, track_r - track_l)
        rule_y = (py + ah + 16) if (py + ah + 115 <= ch) else (top + ph + 14)
        c.line((track_l, rule_y, track_r, rule_y), C_INK, width=1)
        # Small refined vermilion museum dot / bar
        if align == "center":
            c.rect((cw // 2 - 14, rule_y - 1, cw // 2 + 14, rule_y + 1), fill=accent)
            cy = rule_y + 14
            if title:
                cy = c.text((cw // 2, cy), title, _font(26 if not portrait else 28, "bold", ff), C_INK, anchor="ma", max_width=track_w, max_lines=1)
            if subtitle:
                cy = c.text((cw // 2, cy + 2), subtitle, _font(14, "regular", "sans"), C_INK, anchor="ma", max_width=track_w - 40, max_lines=2)
            foot = " · ".join([s for s in (badge_no, meta_left, meta_right) if s])
            if foot:
                c.text((cw // 2, ch - 24), foot, _font(11, "regular", "mono"), C_INK, anchor="ma")
        elif align == "right":
            c.rect((track_r - 28, rule_y - 1, track_r, rule_y + 1), fill=accent)
            cy = rule_y + 14
            if title:
                cy = c.text((track_r, cy), title, _font(26 if not portrait else 28, "bold", ff), C_INK, anchor="ra", max_width=track_w - 140, max_lines=1)
            if subtitle:
                cy = c.text((track_r, cy + 2), subtitle, _font(14, "regular", "sans"), C_INK, anchor="ra", max_width=track_w - 120, max_lines=2)
            if badge_no:
                c.text((track_l, rule_y + 16), badge_no, _font(11, "bold", "mono"), accent, anchor="la")
            if meta_right:
                c.text((track_l, rule_y + 34), meta_right, _font(11, "regular", "mono"), C_INK, anchor="la")
            if meta_left:
                c.text((track_r, ch - 24), meta_left, _font(11, "regular", "mono"), C_INK, anchor="ra")
        else:
            c.rect((track_l, rule_y - 1, track_l + 28, rule_y + 1), fill=accent)
            cy = rule_y + 13
            right_reserve = 175 if not portrait else 110
            if title:
                cy = c.text((track_l, cy), title, _font(26 if not portrait else 28, "bold", ff), C_INK, anchor="la", max_width=track_w - right_reserve, max_lines=1)
            if subtitle:
                cy = c.text((track_l, cy + 2), subtitle, _font(14, "regular", "sans"), C_INK, anchor="la", max_width=track_w - right_reserve, max_lines=2 if portrait else 1)
            if badge_no:
                c.text((track_r, rule_y + 15), badge_no, _font(11, "bold", "mono"), accent, anchor="ra")
            if meta_right:
                c.text((track_r, rule_y + 34), meta_right, _font(11, "regular", "mono"), C_INK, anchor="ra")
            if meta_left:
                c.text((track_l, ch - 24), meta_left, _font(11, "regular", "mono"), C_INK, anchor="la")
            indoor = _indoor_str(ctx)
            if indoor and (ctx.get("widgets") or {}).get("indoor", {}).get("enabled"):
                c.text((track_r, ch - 24), indoor, _font(11, "regular", "mono"), C_INK, anchor="ra")

    _maybe_qr(c, ctx, params, cw - 78, ch - 78, size=56)
    bp, chg = _battery_val(ctx)
    if bp is not None:
        c.battery_badge(cw - 76, 10, bp, charging=chg)
    return c.build({"title": title, "subtitle": subtitle, "meta_left": meta_left, "meta_right": meta_right, "badge_no": badge_no})


def t_magazine(img: Image.Image | None, ctx: dict, params: dict, extras: list[Image.Image], size: tuple[int, int]) -> ComposedTemplate:
    """02. 独立刊物 · Kinfolk / Cereal airy editorial spread (paper white by default)."""
    cw, ch = size
    portrait = ch > cw
    dark = str(params.get("theme_mode") or "light") == "dark"
    bg = C_INK if dark else C_PAPER
    fg = C_PAPER if dark else C_INK
    accent = _accent(params, C_YELLOW if dark else C_RED)
    ff = _font_family(params, "serif")
    c = CrispCanvas(cw, ch, bg)

    masthead = _slot(params, "masthead", "JOURNAL")
    issue_no = _slot(params, "issue_no", f"ISSUE {ctx['now'].strftime('%m')}" if ctx.get("now") else "ISSUE 01")
    title = _slot(params, "title", ctx.get("title") or "安静的一页")
    story = _slot(params, "story", _default_story(ctx))
    footer_note = _slot(params, "footer_note", _date_meta(ctx))

    if portrait:
        c.place_photo(img, (0, 0, cw, 470), **_fit_kwargs(params, "cover"))
        c.line((32, 492, cw - 32, 492), fg, width=1)
        if masthead:
            c.text((32, 504), masthead, _font(12, "bold", "mono"), accent)
        if issue_no:
            c.text((cw - 32, 504), issue_no, _font(12, "regular", "mono"), fg, anchor="ra")
        y = 536
        if _show_caption(ctx, params):
            if title:
                y = c.text((32, y), title, _font(32, "bold", ff), fg, max_width=cw - 64, max_lines=2)
            y += 10
            c.rect((32, y, 68, y + 3), fill=accent)
            y += 16
            if story:
                c.text((32, y), story, _font(15, "regular", "sans"), fg, max_width=cw - 64, max_lines=4)
        if footer_note:
            c.text((32, ch - 30), footer_note, _font(11, "regular", "mono"), fg)
    else:
        split = 496
        c.place_photo(img, (0, 0, split, ch), **_fit_kwargs(params, "cover"))
        c.line((split, 0, split, ch), fg, width=1)
        x0 = split + 28
        tw = cw - x0 - 26
        if masthead:
            c.text((x0, 26), masthead, _font(12, "bold", "mono"), accent)
        if issue_no:
            c.text((cw - 26, 26), issue_no, _font(11, "regular", "mono"), fg, anchor="ra")
        c.line((x0, 50, cw - 26, 50), fg, width=1)
        y = 76
        if _show_caption(ctx, params):
            if title:
                y = c.text((x0, y), title, _font(32, "bold", ff), fg, max_width=tw, max_lines=3, line_ratio=1.28)
            y += 12
            c.rect((x0, y, x0 + 34, y + 3), fill=accent)
            y += 18
            if story:
                c.text((x0, y), story, _font(14, "regular", "sans"), fg, max_width=tw, max_lines=6, line_ratio=1.52)
        c.line((x0, ch - 46, cw - 26, ch - 46), fg, width=1)
        if footer_note:
            c.text((x0, ch - 32), footer_note, _font(11, "regular", "mono"), fg)

    _maybe_qr(c, ctx, params, cw - 82, ch - 82, size=56)
    return c.build({"masthead": masthead, "issue_no": issue_no, "title": title, "story": story, "footer_note": footer_note})


def t_minimal(img: Image.Image | None, ctx: dict, params: dict, extras: list[Image.Image], size: tuple[int, int]) -> ComposedTemplate:
    """03. 中式诗笺 · Ink Scroll — Paper white art sheet + vertical calligraphy + vermilion seal."""
    cw, ch = size
    portrait = ch > cw
    c = CrispCanvas(cw, ch, C_PAPER)
    accent = _accent(params, C_RED)
    ff = _font_family(params, "kai")

    quote_d = ctx.get("title") or _default_story(ctx) or "山川异域，风月同天"
    sig_d = " · ".join([s for s in (ctx.get("lunar"), ctx.get("location") or ctx.get("date_short")) if s])
    seal_d = "留白"

    quote = _slot(params, "vertical_quote", quote_d)
    signature = _slot(params, "signature", sig_d)
    seal_text = _slot(params, "seal_text", seal_d)

    if portrait:
        # Top generous paper art photo, bottom serene vertical/centred poetry & seal
        px, py, pw, ph = 32, 32, cw - 64, 468
        c.place_photo(img, (px, py, pw, ph), **_fit_kwargs(params, "cover"))
        c.rect((px - 1, py - 1, px + pw, py + ph), outline=C_INK, width=1)
        c.line((32, 524, cw - 32, 524), C_INK, width=1)
        if _show_caption(ctx, params):
            if quote:
                c.vertical_text(cw - 60, 548, quote, _font(25, "regular", ff), C_INK, max_height=210, max_cols=4)
            if signature:
                c.text((36, ch - 52), signature, _font(13, "regular", ff), C_INK, max_width=240, max_lines=2)
            if seal_text:
                c.seal_stamp(36, 552, seal_text, size=40, code=accent)
    else:
        # Left 64% asymmetric museum art photo, right 36% traditional vertical poem scroll + red seal
        pw = 500
        ph = 412
        px, py = 34, 34
        c.place_photo(img, (px, py, pw, ph), **_fit_kwargs(params, "cover"))
        c.rect((px - 1, py - 1, px + pw, py + ph), outline=C_INK, width=1)

        if _show_caption(ctx, params):
            last_x = cw - 62
            if quote:
                last_x, _ = c.vertical_text(cw - 62, 54, quote, _font(26, "regular", ff), C_INK, max_height=340, max_cols=3)
            sig_x = max(560, last_x - 46)
            if signature:
                compact_sig = "·".join(p.strip() for p in signature.split("·") if p.strip())
                c.vertical_text(sig_x, 118, compact_sig, _font(13, "regular", ff), C_INK, max_height=255, max_cols=1, char_ratio=1.10)
            if seal_text:
                c.seal_stamp(sig_x - 19, ch - 82, seal_text, size=38, code=accent)

    _maybe_qr(c, ctx, params, 44, ch - 96, size=54)
    return c.build({"vertical_quote": quote, "signature": signature, "seal_text": seal_text})


def t_full_bleed(img: Image.Image | None, ctx: dict, params: dict, extras: list[Image.Image], size: tuple[int, int]) -> ComposedTemplate:
    """04. 电影宽银幕 · Cinemascope 2.39:1 — Pure black letterbox bars + crisp bilingual subtitles."""
    cw, ch = size
    portrait = ch > cw
    c = CrispCanvas(cw, ch, C_INK)
    accent = _accent(params, C_YELLOW)
    ff = _font_family(params, "serif")
    show_cap = _show_caption(ctx, params)

    sub_zh = _slot(params, "subtitle_zh", ctx.get("title") or _default_story(ctx))
    sub_en = _slot(params, "subtitle_en", _default_story(ctx) if ctx.get("title") else "")
    reel_tag = _slot(params, "reel_tag", ctx.get("date_short") or "")

    if not show_cap:
        c.place_photo(img, (0, 0, cw, ch), **_fit_kwargs(params, "cover"))
        return c.build({"subtitle_zh": sub_zh, "subtitle_en": sub_en, "reel_tag": reel_tag})

    top_bar = 76 if portrait else 52
    bot_bar = 148 if portrait else 96
    c.place_photo(img, (0, top_bar, cw, ch - top_bar - bot_bar), **_fit_kwargs(params, "cover"))
    # Crisp pure-black cinema letterbox bars (zero muddy dithering)
    c.rect((0, 0, cw - 1, top_bar - 1), fill=C_INK)
    c.rect((0, ch - bot_bar, cw - 1, ch - 1), fill=C_INK)
    if reel_tag:
        c.text((cw - 24, top_bar // 2), reel_tag, _font(11, "regular", "mono"), accent, anchor="rm")
    c.text((24, top_bar // 2), "2.39 : 1", _font(11, "regular", "mono"), C_PAPER, anchor="lm")

    y_mid = ch - bot_bar + (26 if not portrait else 40)
    if sub_zh:
        y_mid = c.text((cw // 2, y_mid), sub_zh, _font(23 if not portrait else 25, "bold", ff), C_PAPER, anchor="ma", max_width=cw - 80, max_lines=2 if portrait else 1)
    if sub_en:
        c.text((cw // 2, y_mid + 4), sub_en, _font(13, "regular", "sans"), accent, anchor="ma", max_width=cw - 96, max_lines=2 if portrait else 1)

    _maybe_qr(c, ctx, params, cw - 74, ch - 74, size=52)
    return c.build({"subtitle_zh": sub_zh, "subtitle_en": sub_en, "reel_tag": reel_tag})


def t_polaroid(img: Image.Image | None, ctx: dict, params: dict, extras: list[Image.Image], size: tuple[int, int]) -> ComposedTemplate:
    """05. 暗房印样 · Film Contact — Leica/Hasselblad darkroom strip with sprocket holes & EXIF."""
    cw, ch = size
    portrait = ch > cw
    c = CrispCanvas(cw, ch, C_INK)
    accent = _accent(params, C_YELLOW)
    ff = _font_family(params, "serif")

    film_stock = _slot(params, "film_stock", "KODAK PORTRA 400 · 36A")
    exif_line = _slot(params, "exif_line", ctx.get("exif_summary") or ctx.get("location") or "35MM · F/2.0 · 1/250S")
    title = _slot(params, "title", ctx.get("title") or "暗房印样")
    date_label = _slot(params, "date_label", ctx.get("date_short") or "")

    # Draw authentic crisp film sprocket perforations along top & bottom edges
    sprocket_w, sprocket_h, gap = 22, 13, 38
    sx = 22
    while sx + sprocket_w < cw - 12:
        c.rect((sx, 11, sx + sprocket_w, 11 + sprocket_h), fill=C_PAPER, radius=3)
        c.rect((sx, ch - 11 - sprocket_h, sx + sprocket_w, ch - 11), fill=C_PAPER, radius=3)
        sx += gap

    # Edge code markings
    if film_stock:
        c.text((26, 33), film_stock, _font(11, "bold", "mono"), accent)
    if exif_line:
        c.text((cw - 26, 33), exif_line, _font(11, "regular", "mono"), accent, anchor="ra")

    # Inner gallery print frame
    inner_top = 56
    inner_bot = ch - (126 if portrait else 96)
    c.rect((24, inner_top - 2, cw - 25, inner_bot + 2), outline=C_PAPER, width=1)
    c.place_photo(img, (28, inner_top + 2, cw - 56, inner_bot - inner_top - 4), **_fit_kwargs(params, "cover"))

    if _show_caption(ctx, params):
        # Clean crisp caption strip above bottom sprockets
        bar_y = inner_bot + 16
        if title:
            c.text((28, bar_y), title, _font(22, "bold", ff), C_PAPER, max_width=cw - 200, max_lines=1)
        if date_label:
            c.text((cw - 28, bar_y + 6), date_label, _font(12, "regular", "mono"), accent, anchor="ra")
        if portrait and _default_story(ctx):
            c.text((28, bar_y + 34), _default_story(ctx), _font(13, "regular", "sans"), C_PAPER, max_width=cw - 56, max_lines=2)

    _maybe_qr(c, ctx, params, cw - 82, inner_bot - 64, size=52)
    return c.build({"film_stock": film_stock, "exif_line": exif_line, "title": title, "date_label": date_label})


def t_postcard(img: Image.Image | None, ctx: dict, params: dict, extras: list[Image.Image], size: tuple[int, int]) -> ComposedTemplate:
    """06. 书店明信片 · Atelier Postcard — Kyoto/Paris bookshop stationery + circular postmark."""
    cw, ch = size
    portrait = ch > cw
    c = CrispCanvas(cw, ch, C_PAPER)
    accent = _accent(params, C_RED)
    ff = _font_family(params, "serif")

    header_tag = _slot(params, "header_tag", "CARTE POSTALE")
    title = _slot(params, "title", ctx.get("title") or "见字如面")
    message = _slot(params, "message", _default_story(ctx) or "把这一刻的光线寄给你。")
    postmark_city = _slot(params, "postmark_city", ctx.get("location") or ctx.get("weather_city") or "SHANGHAI")
    date_label = _slot(params, "date_label", ctx.get("date_short") or "")

    # Outer double-rule stationery frame
    c.rect((12, 12, cw - 13, ch - 13), outline=C_INK, width=1)

    if portrait:
        c.place_photo(img, (26, 26, cw - 52, 410), **_fit_kwargs(params, "cover"))
        c.rect((25, 25, cw - 26, 437), outline=C_INK, width=1)
        y0 = 458
        if header_tag:
            c.text((28, y0), header_tag, _font(11, "bold", "mono"), accent)
        # Clean minimalist stamp frame top-right of stationery block
        c.rect((cw - 86, y0 - 2, cw - 28, y0 + 62), outline=C_INK, width=1)
        c.text((cw - 57, y0 + 30), "POST", _font(10, "bold", "mono"), C_INK, anchor="mm")
        c.postmark(cw - 114, y0 + 30, postmark_city, date_label, radius=26, code=accent)
        if _show_caption(ctx, params):
            cy = y0 + 44
            if title:
                cy = c.text((28, cy), title, _font(24, "bold", ff), C_INK, max_width=cw - 180, max_lines=2)
            cy += 14
            for i in range(4):
                ly = cy + 29 + i * 32
                if ly < ch - 46:
                    c.line((28, ly, cw - 28, ly), C_INK, width=1)
            if message:
                c.text((28, cy + 1), message, _font(15, "regular", "kai"), C_BLUE, max_width=cw - 56, max_lines=4, line_ratio=2.12)
        if date_label:
            c.text((cw - 28, ch - 30), f"{postmark_city} · {date_label}" if postmark_city else date_label, _font(11, "regular", "mono"), C_INK, anchor="ra")
    else:
        c.place_photo(img, (24, 24, 464, ch - 48), **_fit_kwargs(params, "cover"))
        c.rect((23, 23, 489, ch - 24), outline=C_INK, width=1)
        c.line((506, 28, 506, ch - 28), C_INK, width=1)

        rx = 524
        rw = cw - rx - 26
        if header_tag:
            c.text((rx, 30), header_tag, _font(11, "bold", "mono"), accent)
        # Clean postage stamp outline + crisp circular postmark
        c.rect((cw - 82, 28, cw - 26, 94), outline=C_INK, width=1)
        c.rect((cw - 78, 32, cw - 30, 90), outline=C_INK, width=1)
        c.text((cw - 54, 61), "E6", _font(14, "bold", "serif"), accent, anchor="mm")
        c.postmark(cw - 114, 64, postmark_city, date_label, radius=26, code=accent)

        if _show_caption(ctx, params):
            y = 116
            if title:
                y = c.text((rx, y), title, _font(23, "bold", ff), C_INK, max_width=rw, max_lines=2, line_ratio=1.32)
            y += 14
            for i in range(4):
                ly = y + 26 + i * 32
                if ly < ch - 60:
                    c.line((rx, ly, cw - 28, ly), C_INK, width=1)
            if message:
                c.text((rx, y - 1), message, _font(14, "regular", "kai"), C_BLUE, max_width=rw, max_lines=4, line_ratio=2.28)

        foot = " · ".join([s for s in (postmark_city, date_label) if s])
        if foot:
            c.text((rx, ch - 38), foot, _font(11, "regular", "mono"), C_INK)

    _maybe_qr(c, ctx, params, cw - 78, ch - 78, size=52)
    return c.build({"header_tag": header_tag, "title": title, "message": message, "postmark_city": postmark_city, "date_label": date_label})


def t_grid4(img: Image.Image | None, ctx: dict, params: dict, extras: list[Image.Image], size: tuple[int, int]) -> ComposedTemplate:
    """07. 画册拼贴 · Editorial Collage — Adaptive 2-up diptych, 3-up magazine, or 4-up grid."""
    cw, ch = size
    portrait = ch > cw
    c = CrispCanvas(cw, ch, C_PAPER)
    accent = _accent(params, C_RED)
    ff = _font_family(params, "serif")
    show_cap = _show_caption(ctx, params)

    title = _slot(params, "title", ctx.get("title") or "一组画面")
    story = _slot(params, "story", _default_story(ctx))
    date_label = _slot(params, "date_label", ctx.get("date_short") or "")

    photos = [p for p in ([img] + list(extras)) if p is not None]
    if not photos:
        return c.build({"title": title, "story": story, "date_label": date_label})

    pad = 22
    gap = 12
    foot_h = 56 if show_cap else 0
    avail_w = cw - pad * 2
    avail_h = ch - pad * 2 - foot_h

    n = len(photos)
    if n == 1:
        boxes = [(pad, pad, avail_w, avail_h)]
    elif n == 2:
        if portrait:
            bh = (avail_h - gap) // 2
            boxes = [(pad, pad, avail_w, bh), (pad, pad + bh + gap, avail_w, avail_h - bh - gap)]
        else:
            bw = (avail_w - gap) // 2
            boxes = [(pad, pad, bw, avail_h), (pad + bw + gap, pad, avail_w - bw - gap, avail_h)]
    elif n == 3:
        if portrait:
            top_h = int(avail_h * 0.56)
            bot_h = avail_h - top_h - gap
            bw = (avail_w - gap) // 2
            boxes = [
                (pad, pad, avail_w, top_h),
                (pad, pad + top_h + gap, bw, bot_h),
                (pad + bw + gap, pad + top_h + gap, avail_w - bw - gap, bot_h),
            ]
        else:
            left_w = int(avail_w * 0.58)
            right_w = avail_w - left_w - gap
            bh = (avail_h - gap) // 2
            boxes = [
                (pad, pad, left_w, avail_h),
                (pad + left_w + gap, pad, right_w, bh),
                (pad + left_w + gap, pad + bh + gap, right_w, avail_h - bh - gap),
            ]
    else:
        bw = (avail_w - gap) // 2
        bh = (avail_h - gap) // 2
        boxes = [
            (pad, pad, bw, bh),
            (pad + bw + gap, pad, avail_w - bw - gap, bh),
            (pad, pad + bh + gap, bw, avail_h - bh - gap),
            (pad + bw + gap, pad + bh + gap, avail_w - bw - gap, avail_h - bh - gap),
        ]

    for photo, box in zip(photos, boxes):
        c.place_photo(photo, box, fit="cover")
        bx, by, bw, bh = box
        c.rect((bx - 1, by - 1, bx + bw, by + bh), outline=C_INK, width=1)

    if show_cap:
        fy = ch - foot_h - 6
        c.line((pad, fy, cw - pad, fy), C_INK, width=1)
        c.rect((pad, fy - 1, pad + 24, fy + 1), fill=accent)
        if title:
            c.text((pad, fy + 12), title, _font(19, "bold", ff), C_INK, max_width=cw - pad * 2 - 150, max_lines=1)
        if story and not portrait:
            c.text((pad, fy + 36), story, _font(12, "regular", "sans"), C_INK, max_width=cw - pad * 2 - 150, max_lines=1)
        if date_label:
            c.text((cw - pad, fy + 16), date_label, _font(12, "regular", "mono"), C_INK, anchor="ra")

    return c.build({"title": title, "story": story, "date_label": date_label})


def t_calendar(img: Image.Image | None, ctx: dict, params: dict, extras: list[Image.Image], size: tuple[int, int]) -> ComposedTemplate:
    """08. 瑞士月历 · Swiss Calendar — Swiss typographic grid with vermilion today circle."""
    cw, ch = size
    portrait = ch > cw
    c = CrispCanvas(cw, ch, C_PAPER)
    accent = _accent(params, C_RED)
    ff = _font_family(params, "serif")
    now: datetime = ctx["now"]

    motto = _slot(params, "motto", ctx.get("title") or "日日是好日")
    note = _slot(params, "note", _default_story(ctx))
    month_tag = _slot(params, "month_tag", f"{now.year} · {now.strftime('%B').upper()}")

    if portrait:
        c.place_photo(img, (24, 24, cw - 48, 355), **_fit_kwargs(params, "cover"))
        c.rect((23, 23, cw - 24, 380), outline=C_INK, width=1)
        gx0, gx1, gy0 = 28, cw - 28, 398
    else:
        c.place_photo(img, (22, 22, 386, ch - 44), **_fit_kwargs(params, "cover"))
        c.rect((21, 21, 409, ch - 22), outline=C_INK, width=1)
        gx0, gx1, gy0 = 434, cw - 24, 24

    # Header: bold numeral month + year + lunar
    c.text((gx0, gy0 - 4), f"{now.month:02d}", _font(44, "bold", ff), C_INK)
    c.text((gx0 + 68, gy0 + 4), month_tag, _font(12, "bold", "mono"), accent)
    if (ctx.get("widgets") or {}).get("lunar", {}).get("enabled", True) and ctx.get("lunar"):
        c.text((gx0 + 68, gy0 + 25), ctx["lunar"], _font(12, "regular", "sans"), C_INK)
    c.line((gx0, gy0 + 58, gx1, gy0 + 58), C_INK, width=2)

    col_w = (gx1 - gx0) / 7.0
    weekdays = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"] if not portrait else ["一", "二", "三", "四", "五", "六", "日"]
    for i, wd in enumerate(weekdays):
        cx = int(round(gx0 + col_w * i + col_w / 2))
        c.text((cx, gy0 + 69), wd, _font(10 if not portrait else 12, "bold", "mono" if not portrait else "sans"), accent if i >= 5 else C_INK, anchor="ma")
    c.line((gx0, gy0 + 87, gx1, gy0 + 87), C_INK, width=1)

    weeks = calendar.Calendar(firstweekday=0).monthdayscalendar(now.year, now.month)
    row_h = 42 if portrait else 38
    for r, week in enumerate(weeks[:6]):
        for col_i, day in enumerate(week):
            if day == 0:
                continue
            cx = int(round(gx0 + col_w * col_i + col_w / 2))
            cy = gy0 + 102 + r * row_h
            is_today = day == now.day
            if is_today:
                c.ellipse((cx - 15, cy - 11, cx + 15, cy + 19), fill=accent)
            c.text(
                (cx, cy + 4),
                str(day),
                _font(15, "bold" if is_today else "regular", "mono"),
                C_PAPER if is_today else (accent if col_i >= 5 else C_INK),
                anchor="mm",
            )

    foot_y = ch - 82
    c.line((gx0, foot_y, gx1, foot_y), C_INK, width=1)
    if _show_caption(ctx, params):
        if motto:
            c.text((gx0, foot_y + 12), motto, _font(17, "bold", ff), C_INK, max_width=gx1 - gx0, max_lines=1)
        if note:
            c.text((gx0, foot_y + 38), note, _font(12, "regular", "sans"), C_INK, max_width=gx1 - gx0, max_lines=1)

    return c.build({"motto": motto, "note": note, "month_tag": month_tag})


def t_info_panel(img: Image.Image | None, ctx: dict, params: dict, extras: list[Image.Image], size: tuple[int, int]) -> ComposedTemplate:
    """09. 晨间日报 · Swiss Broadsheet — Date, weather, real SHTC3 indoor sensor, battery & quote/RSS."""
    cw, ch = size
    portrait = ch > cw
    c = CrispCanvas(cw, ch, C_PAPER)
    accent = _accent(params, C_RED)
    ff = _font_family(params, "serif")
    now: datetime = ctx["now"]
    wf = _weather_fields(ctx)
    widgets = ctx.get("widgets") or {}
    ci = ctx.get("content_item") or {}

    masthead = _slot(params, "masthead", "MORNING EDITION · 晨间日报")
    headline = _slot(params, "headline", ctx.get("title") or ci.get("title") or "今日画面")
    subnote = _slot(params, "subnote", _default_story(ctx) or (wf.get("advice") if (widgets.get("weather") or {}).get("dress_advice", True) else ""))
    city_label = _slot(params, "city_label", wf.get("city") or ctx.get("weather_city") or "")

    # Broadsheet masthead bar
    c.text((24, 16), masthead, _font(12, "bold", "mono"), C_INK)
    date_right = " · ".join([s for s in (ctx.get("date_short"), ctx.get("weekday") if (widgets.get("date") or {}).get("show_weekday", True) else "", ctx.get("lunar") if (widgets.get("lunar") or {}).get("enabled", True) else "") if s])
    c.text((cw - 24, 16), date_right, _font(11, "regular", "mono"), C_INK, anchor="ra")
    c.line((24, 38, cw - 24, 38), C_INK, width=2)
    c.line((24, 42, cw - 24, 42), C_INK, width=1)

    if portrait:
        # Top info grid: huge day number left, weather/indoor right
        c.text((26, 52), f"{now.day:02d}", _font(64, "bold", ff), C_INK)
        c.text((112, 62), f"{now.year}年{now.month}月", _font(16, "bold", ff), accent)
        c.text((112, 88), ctx.get("weekday", ""), _font(14, "regular", "sans"), C_INK)
        if wf:
            c.weather_glyph(cw - 148, 56, wf["icon"], size=36, ink=C_INK, accent=C_YELLOW)
            c.text((cw - 24, 54), f"{int(round(float(wf['temp'])))}°", _font(36, "bold", ff), C_INK, anchor="ra")
            c.text((cw - 24, 98), f"{city_label} · {wf['condition']}", _font(12, "regular", "sans"), C_INK, anchor="ra")
        c.line((24, 128, cw - 24, 128), C_INK, width=1)
        c.place_photo(img, (24, 144, cw - 48, 390), **_fit_kwargs(params, "cover"))
        c.rect((23, 143, cw - 24, 535), outline=C_INK, width=1)
        y = 552
        if ctx.get("special_date"):
            sd = ctx["special_date"]
            c.rect((24, y, cw - 24, y + 36), fill=C_YELLOW, outline=C_INK, width=1)
            c.text((36, y + 10), f"{sd.get('title', '纪念日')} · {sd.get('caption', '')}", _font(13, "bold", "sans"), C_INK, max_width=cw - 72)
            y += 48
        if _show_caption(ctx, params):
            if headline:
                y = c.text((24, y), headline, _font(22, "bold", ff), C_INK, max_width=cw - 48, max_lines=2)
            if subnote:
                c.text((24, y + 6), subnote, _font(14, "regular", "sans"), C_INK, max_width=cw - 48, max_lines=4)
    else:
        # Landscape 2-column broadsheet: photo left (430px), structured data right
        c.place_photo(img, (24, 56, 424, ch - 82), **_fit_kwargs(params, "cover"))
        c.rect((23, 55, 449, ch - 25), outline=C_INK, width=1)

        rx = 472
        rw = cw - rx - 24
        # Date block
        c.text((rx, 50), f"{now.month}月{now.day}日", _font(32, "bold", ff), C_INK)
        sub_d = " · ".join([s for s in (ctx.get("weekday") if (widgets.get("date") or {}).get("show_weekday", True) else "", ctx.get("lunar") if (widgets.get("lunar") or {}).get("enabled", True) else "") if s])
        if sub_d:
            c.text((rx, 92), sub_d, _font(12, "regular", "sans"), accent)
        c.line((rx, 114, cw - 24, 114), C_INK, width=1)

        y = 126
        if wf and (widgets.get("weather") or {}).get("enabled", True):
            c.weather_glyph(rx, y, wf["icon"], size=38, ink=C_INK, accent=C_YELLOW)
            t_str = f"{int(round(float(wf['temp'])))}°" if wf.get("temp") is not None else "--°"
            c.text((rx + 48, y - 2), t_str, _font(36, "bold", ff), C_INK)
            c.text((cw - 24, y + 4), f"{city_label} · {wf['condition']}", _font(13, "bold", "sans"), C_INK, anchor="ra")
            hi_lo = ""
            if wf.get("low") is not None and wf.get("high") is not None:
                hi_lo = f"{int(round(float(wf['low'])))}° / {int(round(float(wf['high'])))}°"
            hum_txt = _humidity_text(wf)
            extra_weather = " · ".join(s for s in (hi_lo, hum_txt) if s)
            if extra_weather:
                c.text((cw - 24, y + 24), extra_weather, _font(12, "regular", "mono"), C_INK, anchor="ra")
            y += 50

        indoor = _indoor_str(ctx)
        if indoor and (widgets.get("indoor") or {}).get("enabled", True):
            c.rect((rx, y, cw - 24, y + 26), outline=C_INK, width=1)
            c.text((rx + 10, y + 6), indoor, _font(12, "regular", "mono"), C_BLUE)
            y += 36

        if ctx.get("special_date") and (widgets.get("anniversary") or {}).get("enabled", True):
            sd = ctx["special_date"]
            c.rect((rx, y, cw - 24, y + 48), fill=C_YELLOW, outline=C_INK, width=1)
            c.text((rx + 12, y + 7), sd.get("title", "纪念日")[:18], _font(14, "bold", ff), C_INK)
            c.text((rx + 12, y + 27), sd.get("caption", "")[:26], _font(11, "regular", "sans"), C_INK)
            y += 58

        c.line((rx, y, cw - 24, y), C_INK, width=1)
        y += 12
        if _show_caption(ctx, params):
            if headline:
                y = c.text((rx, y), headline, _font(19, "bold", ff), C_INK, max_width=rw, max_lines=2)
            if subnote:
                c.text((rx, y + 4), subnote, _font(13, "regular", "sans"), C_INK, max_width=rw, max_lines=3, line_ratio=1.45)

    bp, chg = _battery_val(ctx)
    if bp is not None:
        c.battery_badge(cw - 82, ch - 20, bp, charging=chg)
    indoor_foot = _indoor_str(ctx)
    if portrait and indoor_foot and (widgets.get("indoor") or {}).get("enabled", True):
        c.text((24, ch - 24), indoor_foot, _font(11, "regular", "mono"), C_BLUE)

    _maybe_qr(c, ctx, params, cw - 82, ch - 82, size=54)
    return c.build({"masthead": masthead, "headline": headline, "subnote": subnote, "city_label": city_label})


def t_anniversary(img: Image.Image | None, ctx: dict, params: dict, extras: list[Image.Image], size: tuple[int, int]) -> ComposedTemplate:
    """10. 包豪斯纪念日 · Bauhaus Milestone — Crisp geometric silkscreen composition on paper white."""
    cw, ch = size
    portrait = ch > cw
    c = CrispCanvas(cw, ch, C_PAPER)
    accent = _accent(params, C_BLUE)
    ff = _font_family(params, "serif")
    sd = ctx.get("special_date") or {}

    if sd.get("days_until") is not None:
        n = int(sd["days_until"])
        counter_d = "TODAY" if n == 0 else f"{n}"
        unit_d = "就是今天" if n == 0 else "DAYS LEFT · 天后"
        event_d = sd.get("title") or "值得纪念的日子"
        cap_d = sd.get("caption") or _default_story(ctx)
        date_d = sd.get("date_label") or ctx.get("date_short") or ""
    else:
        counter_d = ctx["now"].strftime("%d") if ctx.get("now") else "01"
        unit_d = ctx.get("weekday") or "TODAY"
        event_d = ctx.get("title") or "每一天都值得记住"
        cap_d = _default_story(ctx) or "把此刻的微光留在纸面上。"
        date_d = ctx.get("date_short") or ""

    eyebrow = _slot(params, "eyebrow", "MILESTONE")
    event_title = _slot(params, "event_title", event_d)
    big_counter = _slot(params, "big_counter", counter_d)
    caption = _slot(params, "caption", cap_d)
    date_label = _slot(params, "date_label", date_d)

    if portrait:
        # Bauhaus top geometric header block
        c.rect((24, 24, 24 + 170, 224), fill=accent)
        c.rect((24 + 170, 24, cw - 24, 90), fill=C_YELLOW)
        c.rect((24, 24, cw - 24, 224), outline=C_INK, width=2)
        c.line((194, 24, 194, 224), C_INK, width=2)
        c.line((194, 90, cw - 24, 90), C_INK, width=2)
        c.text((109, 124), big_counter, _font(64 if len(big_counter) <= 3 else 36, "bold", ff), C_PAPER, anchor="mm")
        c.text((210, 44), eyebrow, _font(12, "bold", "mono"), C_INK)
        c.text((210, 64), unit_d, _font(11, "regular", "mono"), C_INK)
        c.text((210, 110), event_title, _font(24, "bold", ff), C_INK, max_width=cw - 246, max_lines=2)
        c.text((210, 186), date_label, _font(12, "regular", "mono"), C_RED)

        c.place_photo(img, (24, 246, cw - 48, 430), **_fit_kwargs(params, "cover"))
        c.rect((24, 246, cw - 24, 676), outline=C_INK, width=2)
        if caption and _show_caption(ctx, params):
            c.text((26, 696), caption, _font(15, "regular", "sans"), C_INK, max_width=cw - 52, max_lines=3)
    else:
        # Left structural Bauhaus poster grid (372px), right matted photo (384px)
        c.rect((22, 22, 392, ch - 22), outline=C_INK, width=2)
        # Top ochre band + cobalt counter block + vermilion corner dot
        c.rect((22, 22, 392, 68), fill=C_YELLOW, outline=C_INK, width=2)
        c.text((38, 38), eyebrow, _font(12, "bold", "mono"), C_INK)
        c.text((376, 38), date_label, _font(12, "bold", "mono"), C_INK, anchor="ra")

        c.rect((22, 68, 210, 274), fill=accent, outline=C_INK, width=2)
        c.text((116, 162), big_counter, _font(72 if len(big_counter) <= 3 else 42, "bold", ff), C_PAPER, anchor="mm")
        c.text((116, 238), unit_d[:18], _font(11, "bold", "mono"), C_YELLOW, anchor="mm")

        # Right side of Bauhaus grid
        c.ellipse((274, 114, 338, 178), fill=C_RED, outline=C_INK, width=2)
        c.line((210, 274, 392, 274), C_INK, width=2)
        c.text((226, 210), (ctx.get("lunar") or "")[:10], _font(12, "regular", "sans"), C_INK)
        c.text((226, 234), (ctx.get("weekday") or "")[:10], _font(12, "regular", "sans"), C_INK)

        if _show_caption(ctx, params):
            y = c.text((38, 294), event_title, _font(26, "bold", ff), C_INK, max_width=338, max_lines=2)
            if caption:
                c.text((38, y + 8), caption, _font(14, "regular", "sans"), C_INK, max_width=338, max_lines=3, line_ratio=1.45)
        c.line((38, ch - 52, 376, ch - 52), C_INK, width=1)
        c.text((38, ch - 42), ctx.get("date_short") or "", _font(11, "regular", "mono"), C_INK)
        if ctx.get("location"):
            c.text((376, ch - 42), ctx["location"][:18], _font(11, "regular", "sans"), C_INK, anchor="ra")

        c.place_photo(img, (412, 22, cw - 434, ch - 44), **_fit_kwargs(params, "cover"))
        c.rect((411, 21, cw - 21, ch - 21), outline=C_INK, width=2)

    _maybe_qr(c, ctx, params, cw - 82, ch - 82, size=54)
    return c.build({"eyebrow": eyebrow, "event_title": event_title, "big_counter": big_counter, "caption": caption, "date_label": date_label})


def t_weather_dress(img: Image.Image | None, ctx: dict, params: dict, extras: list[Image.Image], size: tuple[int, int]) -> ComposedTemplate:
    """11. 气象画报 · Weather Atelier — Clean paper-white & cobalt editorial weather poster."""
    cw, ch = size
    portrait = ch > cw
    c = CrispCanvas(cw, ch, C_PAPER)
    accent = _accent(params, C_BLUE)
    ff = _font_family(params, "serif")
    wf = _weather_fields(ctx)

    city_label = _slot(params, "city_label", wf.get("city") or ctx.get("weather_city") or "今日气象")
    advice_d = wf.get("advice") or "天气联网后自动更新穿衣建议。"
    advice = _slot(params, "advice", advice_d)
    photo_caption = _slot(params, "photo_caption", ctx.get("title") or "")

    if portrait:
        c.rect((24, 24, cw - 24, 54), fill=accent)
        c.text((38, 32), "WEATHER ATELIER", _font(11, "bold", "mono"), C_PAPER)
        c.text((cw - 38, 32), ctx.get("date_short", ""), _font(11, "regular", "mono"), C_YELLOW, anchor="ra")

        c.text((26, 70), city_label, _font(28, "bold", ff), C_INK)
        if wf:
            c.weather_glyph(cw - 88, 72, wf["icon"], size=48, ink=C_INK, accent=C_YELLOW)
            c.text((26, 114), f"{int(round(float(wf['temp'])))}°", _font(72, "bold", ff), C_INK)
            c.text((156, 128), wf["condition"], _font(20, "bold", "sans"), accent)
            hi_lo = f"LOW {int(round(float(wf['low'])))}°  —  HIGH {int(round(float(wf['high'])))}°" if wf.get("low") is not None and wf.get("high") is not None else ""
            extra_weather = "  ·  ".join(s for s in (hi_lo, _humidity_text(wf)) if s)
            if extra_weather:
                c.text((156, 160), extra_weather, _font(12, "regular", "mono"), C_INK)
        c.line((24, 204, cw - 24, 204), C_INK, width=1)
        if advice:
            c.text((26, 218), advice, _font(16, "regular", ff), C_INK, max_width=cw - 52, max_lines=2)
        c.place_photo(img, (24, 290, cw - 48, 444), **_fit_kwargs(params, "cover"))
        c.rect((23, 289, cw - 24, 735), outline=C_INK, width=1)
        if photo_caption and _show_caption(ctx, params):
            c.text((26, 752), photo_caption, _font(15, "bold", ff), C_INK, max_width=cw - 52, max_lines=1)
    else:
        # Left editorial weather column (390px), right tall gallery photo (356px)
        c.rect((26, 24, 412, 54), fill=accent)
        c.text((38, 32), "WEATHER ATELIER", _font(11, "bold", "mono"), C_PAPER)
        c.text((400, 32), ctx.get("date_short", ""), _font(11, "regular", "mono"), C_YELLOW, anchor="ra")

        c.text((28, 68), city_label, _font(28, "bold", ff), C_INK, max_width=300, max_lines=1)
        if wf:
            c.weather_glyph(346, 68, wf["icon"], size=46, ink=C_INK, accent=C_YELLOW)
            c.text((26, 114), f"{int(round(float(wf['temp'])))}°", _font(74, "bold", ff), C_INK)
            c.text((178, 128), wf["condition"], _font(22, "bold", "sans"), accent)
            hi_lo = f"{int(round(float(wf['low'])))}° — {int(round(float(wf['high'])))}°" if wf.get("low") is not None and wf.get("high") is not None else ""
            extra_weather = " · ".join(s for s in (hi_lo, _humidity_text(wf)) if s)
            if extra_weather:
                c.text((178, 162), extra_weather, _font(14, "regular", "mono"), C_INK)
        else:
            c.text((28, 134), "--°", _font(64, "bold", ff), C_INK)
            c.text((146, 152), "待联网更新", _font(16, "regular", "sans"), accent)

        c.line((26, 222, 412, 222), C_INK, width=2)
        c.text((28, 236), "今日穿搭建议", _font(12, "bold", "mono"), accent)
        if advice:
            c.text((28, 260), advice, _font(18, "bold", ff), C_INK, max_width=380, max_lines=3, line_ratio=1.45)

        indoor = _indoor_str(ctx)
        if indoor and (ctx.get("widgets") or {}).get("indoor", {}).get("enabled", True):
            c.rect((26, 376, 412, 408), outline=accent, width=1)
            c.text((38, 384), indoor, _font(13, "regular", "mono"), accent)

        foot = " · ".join([s for s in (ctx.get("weekday"), ctx.get("lunar")) if s])
        c.text((28, ch - 36), foot, _font(12, "regular", "sans"), C_INK)

        c.place_photo(img, (438, 24, cw - 464, ch - (74 if photo_caption and _show_caption(ctx, params) else 48)), **_fit_kwargs(params, "cover"))
        c.rect((437, 23, cw - 25, ch - (50 if photo_caption and _show_caption(ctx, params) else 24)), outline=C_INK, width=1)
        if photo_caption and _show_caption(ctx, params):
            c.text((438, ch - 38), photo_caption, _font(14, "bold", ff), C_INK, max_width=cw - 464, max_lines=1)

    return c.build({"city_label": city_label, "advice": advice, "photo_caption": photo_caption})


def t_voice_badge(img: Image.Image | None, ctx: dict, params: dict, extras: list[Image.Image], size: tuple[int, int]) -> ComposedTemplate:
    """12. 留声画框 · Vinyl & Voice — Dieter Rams / vinyl sleeve aesthetic with waveform & QR."""
    cw, ch = size
    portrait = ch > cw
    c = CrispCanvas(cw, ch, C_PAPER)
    accent = _accent(params, C_RED)
    ff = _font_family(params, "serif")

    title = _slot(params, "title", ctx.get("title") or "留声照片")
    voice_text = _slot(params, "voice_text", ctx.get("voice_text") or _default_story(ctx) or "按下播放键，听见这一刻的声音。")
    date_label = _slot(params, "date_label", ctx.get("date_short") or "")

    bar_h = 180 if portrait else 128
    c.place_photo(img, (24, 24, cw - 48, ch - bar_h - 36), **_fit_kwargs(params, "cover"))
    c.rect((23, 23, cw - 24, ch - bar_h - 11), outline=C_INK, width=1)

    # Audio sleeve console on warm paper
    top_y = ch - bar_h
    c.line((24, top_y, cw - 24, top_y), C_INK, width=2)

    # Play button disc
    bx, by = 54, top_y + 48
    c.ellipse((bx - 22, by - 22, bx + 22, by + 22), fill=accent)
    c.polygon([(bx - 6, by - 10), (bx - 6, by + 10), (bx + 11, by)], fill=C_PAPER)

    # Minimalist audio waveform bars
    heights = [8, 16, 24, 14, 28, 18, 10, 22, 30, 16, 12, 20, 10]
    wx = 96
    for i, bh in enumerate(heights):
        col = accent if i < 5 else C_INK
        c.rect((wx + i * 7, by - bh // 2, wx + i * 7 + 3, by + bh // 2), fill=col)

    tx = 204 if not portrait else 32
    ty = top_y + 18 if not portrait else top_y + 84
    tw = (cw - tx - (96 if params.get("show_qr") else 28)) if not portrait else (cw - 64 - (80 if params.get("show_qr") else 0))

    if _show_caption(ctx, params):
        if title:
            ty = c.text((tx, ty), title, _font(21, "bold", ff), C_INK, max_width=tw, max_lines=1)
        if voice_text:
            c.text((tx, ty + 4), voice_text, _font(14, "regular", "sans"), C_INK, max_width=tw, max_lines=2)
    if date_label:
        c.text((cw - 26, top_y + 14), f"VOICE · {date_label}", _font(11, "regular", "mono"), accent, anchor="ra")

    _maybe_qr(c, ctx, params, cw - 88, top_y + 34, size=64)
    return c.build({"title": title, "voice_text": voice_text, "date_label": date_label})


def t_pure_canvas(img: Image.Image | None, ctx: dict, params: dict, extras: list[Image.Image], size: tuple[int, int]) -> ComposedTemplate:
    """13. 纯粹画布 · Pure Canvas — Zero-chrome full-bleed or clean-matted artwork."""
    cw, ch = size
    fit, matte = _fit_config(params, "cover")
    c = CrispCanvas(cw, ch, C_PAPER)
    corner_sign = _slot(params, "corner_sign", "")

    if fit == "cover":
        c.place_photo(img, (0, 0, cw, ch), fit="cover")
    elif fit == "blur":
        c.place_photo(img, (0, 0, cw, ch), fit="blur")
    elif fit == "smart":
        if img is not None and _smart_prefers_cover(img.width, img.height, cw, ch):
            c.place_photo(img, (0, 0, cw, ch), fit="cover")
        else:
            margin = max(4, int(round(min(cw, ch) * 0.05)))
            c.place_photo(img, (margin, margin, cw - margin * 2, ch - margin * 2), fit="contain", matte_color="auto")
    else:  # contain with the selected matte; 24px at 800x480, proportional in drafts
        margin = max(4, int(round(min(cw, ch) * 0.05)))
        c.place_photo(img, (margin, margin, cw - margin * 2, ch - margin * 2), fit="contain", matte_color=matte)

    if corner_sign and _show_caption(ctx, params):
        f = _font(12, "regular", "mono")
        sw = int(c.text_width(corner_sign, f)) + 20
        c.rect((cw - sw - 16, ch - 38, cw - 16, ch - 14), fill=C_PAPER, outline=C_INK, width=1)
        c.text((cw - 26, ch - 26), corner_sign, f, C_INK, anchor="rm")

    _maybe_qr(c, ctx, params, cw - 76, ch - 76, size=56)
    return c.build({"corner_sign": corner_sign})


def t_note_card(img: Image.Image | None, ctx: dict, params: dict, extras: list[Image.Image], size: tuple[int, int]) -> ComposedTemplate:
    """14. 今日便签 · Typographic Note — Photo-optional editorial card for messages, quotes, RSS & reminders."""
    cw, ch = size
    portrait = ch > cw
    c = CrispCanvas(cw, ch, C_PAPER)
    accent = _accent(params, C_RED)
    ff = _font_family(params, "serif")
    ci = ctx.get("content_item") or {}

    eyebrow_d = "来自家人的留言" if ctx.get("message_override") else (ci.get("source_name") or "DAILY NOTE · 今日便签")
    title_d = ctx.get("title") or ci.get("title") or ""
    body_d = _default_story(ctx) or "愿今天也有微风和好光景。"
    author_d = ctx.get("author") or ctx.get("location") or ""
    footer_d = _date_meta(ctx)

    eyebrow = _slot(params, "eyebrow", eyebrow_d)
    title = _slot(params, "title", title_d)
    body = _slot(params, "body", body_d)
    author = _slot(params, "author", author_d)
    footer_note = _slot(params, "footer_note", footer_d)

    # Outer editorial framing rules
    c.rect((20, 20, cw - 21, ch - 21), outline=C_INK, width=1)
    c.rect((20, 20, 28, ch - 21), fill=accent)

    left_x = 54
    right_x = cw - 44
    has_thumb = img is not None and not params.get("hide_photo", False)

    if eyebrow:
        c.text((left_x, 42), eyebrow, _font(13, "bold", "mono"), accent)
    wf = _weather_fields(ctx)
    if wf and wf.get("temp") is not None:
        top_weather = f"{wf['city']} {int(round(float(wf['temp'])))}° {wf['condition']}"
        hum_txt = _humidity_text(wf)
        if hum_txt:
            top_weather += f" · {hum_txt}"
        c.text((right_x, 42), top_weather, _font(12, "regular", "mono"), C_INK, anchor="ra")
    c.line((left_x, 68, right_x, 68), C_INK, width=1)

    if has_thumb and not portrait:
        text_w = right_x - left_x - 218
        c.place_photo(img, (right_x - 196, 88, 196, 260), fit="cover")
        c.rect((right_x - 197, 87, right_x + 1, 349), outline=C_INK, width=1)
    elif has_thumb and portrait:
        text_w = right_x - left_x
        c.place_photo(img, (left_x, 90, text_w, 250), fit="cover")
        c.rect((left_x - 1, 89, right_x + 1, 341), outline=C_INK, width=1)
    else:
        text_w = right_x - left_x

    y = 368 if (has_thumb and portrait) else 98
    if title:
        y = c.text((left_x, y), title, _font(28 if not portrait else 30, "bold", ff), C_INK, max_width=text_w, max_lines=2) + 14
    if body:
        # Scale body font comfortably by text length so short messages feel iconic and long notes stay crisp!
        blen = len(body)
        bsize = 30 if (blen <= 28 and not title) else (24 if blen <= 64 else (19 if blen <= 140 else 16))
        y = c.text((left_x, y), body, _font(bsize, "regular", ff), C_INK, max_width=text_w, max_lines=7 if portrait else 5, line_ratio=1.55)
    if author:
        c.text((left_x, min(ch - 78, y + 14)), f"— {author}", _font(14, "regular", "kai"), accent, max_width=text_w)

    c.line((left_x, ch - 60, right_x, ch - 60), C_INK, width=1)
    if footer_note:
        c.text((left_x, ch - 46), footer_note, _font(12, "regular", "mono"), C_INK)
    indoor = _indoor_str(ctx)
    if indoor:
        c.text((right_x, ch - 46), indoor, _font(12, "regular", "mono"), C_BLUE, anchor="ra")

    _maybe_qr(c, ctx, params, right_x - 62, ch - 130, size=56)
    return c.build({"eyebrow": eyebrow, "title": title, "body": body, "author": author, "footer_note": footer_note})


# ================================================================== REGISTRY


@dataclass(frozen=True)
class SlotDef:
    key: str
    label: str
    placeholder: str = ""
    multiline: bool = False
    max_length: int = 80
    default_source: str = ""


@dataclass(frozen=True)
class TemplateDef:
    id: str
    name: str
    subtitle_en: str
    description: str
    category: str
    accent: str
    layout_icon: str
    slots: tuple[SlotDef, ...]
    params: dict
    supports_gallery: bool = False
    supports_no_photo: bool = False


def _params_schema(*, supports_align: bool = False, supports_fit: bool = True, supports_theme: bool = False, default_accent: str = "red", default_font: str = "serif") -> dict:
    props: dict[str, Any] = {
        "show_caption": {"type": "boolean", "default": True, "label": "显示模板文字"},
        "accent_color": {"type": "string", "enum": ["red", "blue", "yellow", "green", "ink"], "default": default_accent, "label": "点缀墨水色"},
        "font_style": {"type": "string", "enum": ["serif", "kai", "sans", "mono"], "default": default_font, "label": "文字风格"},
        "show_qr": {"type": "boolean", "default": False, "label": "角落二维码"},
    }
    if supports_align:
        props["caption_align"] = {"type": "string", "enum": ["left", "center", "right"], "default": "left", "label": "文字对齐"}
    if supports_fit:
        props["fit_mode"] = {
            "type": "string",
            "enum": list(FIT_MODES),
            "default": "cover",
            "label": "照片适配",
        }
        props["matte_color"] = {
            "type": "string",
            "enum": list(MATTE_COLORS),
            "default": "paper",
            "label": "照片留边",
        }
    if supports_theme:
        props["theme_mode"] = {"type": "string", "enum": ["light", "dark"], "default": "light", "label": "刊面底色"}
    return {"type": "object", "properties": props}


TEMPLATE_DEFS: list[tuple[TemplateDef, Callable]] = [
    (
        TemplateDef(
            id="pure_canvas_v1", name="无模板", subtitle_en="No Template",
            description="原图满屏，无叠加元素，可选角落签名。",
            category="gallery", accent="#1d1d1b", layout_icon="pure",
            slots=(
                SlotDef("corner_sign", "角落签名（可选）", "例如：2026 · SHANGHAI", max_length=32),
            ),
            params=_params_schema(default_accent="ink", default_font="mono"),
        ),
        t_pure_canvas,
    ),
    (
        TemplateDef(
            id="museum_v1", name="展厅版画", subtitle_en="Gallery Print",
            description="宽阔暖白卡纸与 1px 细框，下方配光学对齐的美术馆展签与编号。",
            category="gallery", accent="#ae392d", layout_icon="gallery",
            slots=(
                SlotDef("title", "作品标题", "例如：冬日海边", max_length=60, default_source="asset.title"),
                SlotDef("subtitle", "展签短句 / 故事", "写一句关于这张照片的话…", multiline=True, max_length=160, default_source="asset.story"),
                SlotDef("meta_left", "拍摄参数 / 地点", "例如：上海 · 35mm f/2.0", max_length=60, default_source="asset.exif_or_location"),
                SlotDef("meta_right", "日期落款", "2026.12.22 · 农历", max_length=40, default_source="ctx.date"),
                SlotDef("badge_no", "展品编号", "NO. 01", max_length=16, default_source="ctx.no"),
            ),
            params=_params_schema(supports_align=True, supports_fit=True, default_accent="red", default_font="serif"),
        ),
        t_museum,
    ),
    (
        TemplateDef(
            id="magazine_v1", name="独立刊物", subtitle_en="Kinfolk Editorial",
            description="62/38 杂志跨页留白，支持浅纸白与暗夜双主题，像一本专属独立期刊。",
            category="editorial", accent="#1d1d1b", layout_icon="editorial",
            slots=(
                SlotDef("masthead", "刊物眉题", "JOURNAL", max_length=24),
                SlotDef("issue_no", "期号", "ISSUE 12", max_length=16),
                SlotDef("title", "封面主标题", "输入文章标题", max_length=60, default_source="asset.title"),
                SlotDef("story", "正文摘录", "输入多行故事或引言…", multiline=True, max_length=240, default_source="asset.story"),
                SlotDef("footer_note", "页脚日期", "2026.12.22", max_length=40, default_source="ctx.date"),
            ),
            params=_params_schema(supports_theme=True, default_accent="red", default_font="serif"),
        ),
        t_magazine,
    ),
    (
        TemplateDef(
            id="minimal_v1", name="中式诗笺", subtitle_en="Ink Scroll",
            description="宣纸质感留白、传统竖排汉字题字与一枚可自定义的朱红方印。",
            category="gallery", accent="#ae392d", layout_icon="scroll",
            slots=(
                SlotDef("vertical_quote", "竖排题字 / 诗句", "山川异域，风月同天（可用回车分列）", multiline=True, max_length=80, default_source="asset.title"),
                SlotDef("signature", "竖排落款", "丙午冬月 · 上海", max_length=32, default_source="ctx.lunar"),
                SlotDef("seal_text", "朱红印章文字（1–4字）", "留白", max_length=4),
            ),
            params=_params_schema(default_accent="red", default_font="kai"),
        ),
        t_minimal,
    ),
    (
        TemplateDef(
            id="full_bleed_v1", name="电影宽银幕", subtitle_en="Cinemascope",
            description="2.39:1 纯黑电影遮幅与居中双语字幕，干净锐利，零杂色污点。",
            category="cinema", accent="#e8c53a", layout_icon="cinema",
            slots=(
                SlotDef("subtitle_zh", "中文主字幕", "输入电影感字幕…", max_length=60, default_source="asset.title"),
                SlotDef("subtitle_en", "英文 / 副字幕", "A quiet moment kept on paper.", max_length=90, default_source="asset.story"),
                SlotDef("reel_tag", "右上角片号 / 日期", "2026.12.22", max_length=24, default_source="ctx.date"),
            ),
            params=_params_schema(default_accent="yellow", default_font="serif"),
        ),
        t_full_bleed,
    ),
    (
        TemplateDef(
            id="polaroid_v1", name="暗房印样", subtitle_en="Film Contact",
            description="胶片齿孔、明黄边码与自动读取的相机 EXIF 曝光参数，致敬经典暗房。",
            category="editorial", accent="#e8c53a", layout_icon="film",
            slots=(
                SlotDef("film_stock", "胶片型号边码", "KODAK PORTRA 400 · 36A", max_length=36),
                SlotDef("exif_line", "相机 / 曝光参数", "35MM · F/2.0 · 1/250S", max_length=48, default_source="asset.exif"),
                SlotDef("title", "底部手记标题", "冬日胶卷", max_length=50, default_source="asset.title"),
                SlotDef("date_label", "冲洗日期", "2026.12.22", max_length=24, default_source="ctx.date"),
            ),
            params=_params_schema(default_accent="yellow", default_font="serif"),
        ),
        t_polaroid,
    ),
    (
        TemplateDef(
            id="postcard_v1", name="书店明信片", subtitle_en="Atelier Postcard",
            description="独立书店信纸纹理、干净横线手写区与精致的圆形矢量邮戳。",
            category="handmade", accent="#ae392d", layout_icon="postcard",
            slots=(
                SlotDef("header_tag", "信笺眉题", "CARTE POSTALE", max_length=24),
                SlotDef("title", "收件 / 标题", "见字如面", max_length=48, default_source="asset.title"),
                SlotDef("message", "明信片正文", "把这一刻的光线寄给你。", multiline=True, max_length=180, default_source="asset.story"),
                SlotDef("postmark_city", "邮戳城市", "SHANGHAI", max_length=16, default_source="asset.location"),
                SlotDef("date_label", "寄出日期", "2026.12.22", max_length=20, default_source="ctx.date"),
            ),
            params=_params_schema(default_accent="red", default_font="serif"),
        ),
        t_postcard,
    ),
    (
        TemplateDef(
            id="grid_4_v1", name="画册拼贴", subtitle_en="Editorial Collage",
            description="根据照片数量自动排布双联画、三图杂志页或四格画册，配干净底栏注脚。",
            category="collage", accent="#ae392d", layout_icon="collage",
            slots=(
                SlotDef("title", "组图标题", "周末合集", max_length=48, default_source="asset.title"),
                SlotDef("story", "组图短注", "一页留住四段光线。", max_length=90, default_source="asset.story"),
                SlotDef("date_label", "日期", "2026.12.22", max_length=24, default_source="ctx.date"),
            ),
            params=_params_schema(supports_fit=False, default_accent="red", default_font="serif"),
            supports_gallery=True,
        ),
        t_grid4,
    ),
    (
        TemplateDef(
            id="calendar_v1", name="瑞士月历", subtitle_en="Swiss Calendar",
            description="清晰瑞士网格月历，大号衬线月份、朱红圆点标记今日，兼顾美学与实用。",
            category="utility", accent="#ae392d", layout_icon="calendar",
            slots=(
                SlotDef("month_tag", "年月眉标", "2026 · DECEMBER", max_length=28),
                SlotDef("motto", "本月寄语", "日日是好日", max_length=40, default_source="asset.title"),
                SlotDef("note", "补充备注", "点击可编辑月历底部文字", max_length=70, default_source="asset.story"),
            ),
            params=_params_schema(default_accent="red", default_font="serif"),
        ),
        t_calendar,
    ),
    (
        TemplateDef(
            id="info_panel_v1", name="晨间日报", subtitle_en="Swiss Broadsheet",
            description="报纸头版风格：日期农历、实时天气、板载室内温湿度、纪念日与每日语录/RSS。",
            category="utility", accent="#2e5a8d", layout_icon="broadsheet",
            slots=(
                SlotDef("masthead", "报头名称", "MORNING EDITION · 晨间日报", max_length=36),
                SlotDef("headline", "今日头条 / 标题", "冬日晨光", max_length=56, default_source="asset.title"),
                SlotDef("subnote", "正文 / 语录 / 穿衣提示", "自动填入故事、RSS 或穿衣建议，也可手写", multiline=True, max_length=160, default_source="asset.story"),
                SlotDef("city_label", "城市名称", "上海", max_length=20, default_source="ctx.weather_city"),
            ),
            params=_params_schema(default_accent="red", default_font="serif"),
        ),
        t_info_panel,
    ),
    (
        TemplateDef(
            id="anniversary_v1", name="包豪斯纪念日", subtitle_en="Bauhaus Milestone",
            description="包豪斯几何丝网印刷海报，突出超大号倒计时天数与珍藏合影。",
            category="story", accent="#2e5a8d", layout_icon="bauhaus",
            slots=(
                SlotDef("eyebrow", "顶部标签", "MILESTONE", max_length=24),
                SlotDef("big_counter", "主视觉数字", "12", max_length=12, default_source="ctx.days_until"),
                SlotDef("event_title", "纪念日名称", "在一起三周年", max_length=40, default_source="ctx.special_date"),
                SlotDef("caption", "纪念寄语", "把值得记住的日子挂在墙上。", multiline=True, max_length=140, default_source="asset.story"),
                SlotDef("date_label", "目标日期", "12月22日", max_length=24, default_source="ctx.date"),
            ),
            params=_params_schema(default_accent="blue", default_font="serif"),
        ),
        t_anniversary,
    ),
    (
        TemplateDef(
            id="weather_dress_v1", name="气象画报", subtitle_en="Weather Atelier",
            description="纸白底配雾蓝气象海报、矢量天气图标、室内外温差与穿衣建议。",
            category="utility", accent="#2e5a8d", layout_icon="weather",
            slots=(
                SlotDef("city_label", "城市名称", "上海", max_length=24, default_source="ctx.weather_city"),
                SlotDef("advice", "穿衣 / 出行建议", "大衣配针织衫，早晚添衣。", multiline=True, max_length=120, default_source="ctx.weather_advice"),
                SlotDef("photo_caption", "照片说明", "今日窗外", max_length=48, default_source="asset.title"),
            ),
            params=_params_schema(default_accent="blue", default_font="serif"),
        ),
        t_weather_dress,
    ),
    (
        TemplateDef(
            id="voice_badge_v1", name="留声画框", subtitle_en="Vinyl & Voice",
            description="黑胶唱片封套灵感：照片下方配极简声波条、语音文字与可选扫码听声二维码。",
            category="story", accent="#ae392d", layout_icon="vinyl",
            slots=(
                SlotDef("title", "唱片 / 留声标题", "这一刻的声音", max_length=48, default_source="asset.title"),
                SlotDef("voice_text", "语音内容 / 旁白文字", "按下播放键，听见这一刻。", multiline=True, max_length=150, default_source="ctx.voice_text"),
                SlotDef("date_label", "录制日期", "2026.12.22", max_length=24, default_source="ctx.date"),
            ),
            params=_params_schema(default_accent="red", default_font="serif"),
        ),
        t_voice_badge,
    ),
    (
        TemplateDef(
            id="note_card_v1", name="今日便签", subtitle_en="Typographic Note",
            description="无需照片也能精美上屏！适合家人留言、每日书摘、RSS 资讯与桌面提醒。",
            category="text", accent="#ae392d", layout_icon="note",
            slots=(
                SlotDef("eyebrow", "卡片分类眉题", "DAILY NOTE · 今日便签", max_length=32),
                SlotDef("title", "标题（可选）", "给客厅留一句话", max_length=60, default_source="asset.title"),
                SlotDef("body", "正文内容", "写下一句想在相框上看到的话、书摘或日程提醒…", multiline=True, max_length=320, default_source="asset.story"),
                SlotDef("author", "署名 / 出处（可选）", "例如：小林", max_length=36),
                SlotDef("footer_note", "底栏日期", "2026.12.22 · 农历", max_length=40, default_source="ctx.date"),
            ),
            params=_params_schema(supports_fit=False, default_accent="red", default_font="serif"),
            supports_no_photo=True,
        ),
        t_note_card,
    ),
]

TEMPLATE_MAP: dict[str, TemplateDef] = {}
TEMPLATE_RENDERERS: dict[str, Callable] = {}
for _def, _fn in TEMPLATE_DEFS:
    TEMPLATE_MAP[_def.id] = _def
    TEMPLATE_RENDERERS[_def.id] = _fn


def template_list() -> list[dict]:
    return [
        {
            "id": d.id,
            "name": d.name,
            "subtitle_en": d.subtitle_en,
            "description": d.description,
            "category": d.category,
            "accent": d.accent,
            "layout_icon": d.layout_icon,
            "params_schema": d.params,
            "slots": [
                {
                    "key": s.key,
                    "label": s.label,
                    "placeholder": s.placeholder,
                    "multiline": s.multiline,
                    "max_length": s.max_length,
                    "default_source": s.default_source,
                }
                for s in d.slots
            ],
            "supports_gallery": d.supports_gallery,
            "supports_no_photo": d.supports_no_photo,
        }
        for d, _ in TEMPLATE_DEFS
    ]


def compose_template(
    template_id: str,
    img: Image.Image | None,
    ctx: dict,
    params: dict | None = None,
    extras: list[Image.Image] | None = None,
    *,
    size: tuple[int, int] = (W, H),
) -> ComposedTemplate:
    if template_id not in TEMPLATE_RENDERERS:
        raise ValueError(f"unknown template: {template_id}")
    comp = TEMPLATE_RENDERERS[template_id](img, ctx, params or {}, extras or [], size)
    if (comp.width, comp.height) != size:
        raise ValueError("template returned wrong dimensions")
    return comp


def render_template(
    template_id: str,
    img: Image.Image | None,
    ctx: dict,
    params: dict | None = None,
    extras: list[Image.Image] | None = None,
    *,
    size: tuple[int, int] = (W, H),
) -> Image.Image:
    """Render template to RGB Image (preserves full backward compatibility)."""
    comp = compose_template(template_id, img, ctx, params, extras, size=size)
    return compose_to_rgb(comp)
