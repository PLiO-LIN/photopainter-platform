"""Built-in E6 composition templates. All output is 800×480 RGB, then dithered by E6R1."""
from __future__ import annotations

import calendar
import os
from dataclasses import dataclass
from datetime import datetime
from functools import lru_cache
from typing import Callable

from PIL import Image, ImageDraw, ImageFont, ImageOps

from .e6 import CALIBRATED_RGB

W, H = 800, 480
INK = CALIBRATED_RGB[0]
PAPER = CALIBRATED_RGB[1]
YELLOW = CALIBRATED_RGB[2]
RED = CALIBRATED_RGB[3]
BLUE = CALIBRATED_RGB[5]
GREEN = CALIBRATED_RGB[6]
CREAM = PAPER
MUTED = (104, 103, 98)  # approximates a softer ink after dithering


@lru_cache(maxsize=256)
def _font(size: int, weight: str = "regular", family: str = "sans") -> ImageFont.FreeTypeFont:
    if family == "serif":
        env = os.environ.get("PP_FONT_SERIF_BOLD" if weight == "bold" else "PP_FONT_SERIF", "")
        candidates = [env] + [
            "/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc" if weight == "bold" else "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc",
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc" if weight == "bold" else "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
            "C:/Windows/Fonts/simsun.ttc", "C:/Windows/Fonts/msyhbd.ttc" if weight == "bold" else "C:/Windows/Fonts/msyh.ttc",
            "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf",
        ]
    else:
        env = os.environ.get("PP_FONT_BOLD" if weight == "bold" else "PP_FONT_REGULAR", "")
        candidates = [env] + [
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc" if weight == "bold" else "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
            "C:/Windows/Fonts/msyhbd.ttc" if weight == "bold" else "C:/Windows/Fonts/msyh.ttc",
            "C:/Windows/Fonts/simhei.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if weight == "bold" else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        ]
    for path in candidates:
        if path and os.path.isfile(path):
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                continue
    return ImageFont.load_default()


def _wrap(draw: ImageDraw.ImageDraw, text: str, font, max_width: int, max_lines: int = 3) -> list[str]:
    text = " ".join((text or "").replace("\r", " ").split("\n")).strip()
    if not text:
        return []
    lines: list[str] = []
    cur = ""
    for ch in text:
        trial = cur + ch
        if draw.textlength(trial, font=font) <= max_width:
            cur = trial
            continue
        if cur:
            lines.append(cur.rstrip())
        cur = ch.lstrip()
        if len(lines) >= max_lines:
            break
    if len(lines) < max_lines and cur:
        lines.append(cur)
    if len(lines) == max_lines and len("".join(lines)) < len(text):
        last = lines[-1]
        while last and draw.textlength(last + "…", font=font) > max_width:
            last = last[:-1]
        lines[-1] = last.rstrip() + "…"
    return lines


def _text(draw, xy, text, font, fill=INK, anchor="la", max_width: int | None = None, max_lines: int = 1) -> int:
    if not text:
        return xy[1]
    lines = _wrap(draw, text, font, max_width, max_lines) if max_width else [text]
    x, y = xy
    step = int(getattr(font, "size", 16) * 1.38)
    for line in lines:
        draw.text((x, y), line, font=font, fill=fill, anchor=anchor)
        y += step
    return y


def _fit_cover(img: Image.Image, w: int, h: int) -> Image.Image:
    return ImageOps.fit(img.convert("RGB"), (w, h), method=Image.Resampling.LANCZOS, centering=(0.5, 0.42))


def _fit_contain(img: Image.Image, w: int, h: int) -> Image.Image:
    im = img.convert("RGB")
    im.thumbnail((w, h), Image.Resampling.LANCZOS)
    return im


def _paste_rounded(canvas: Image.Image, img: Image.Image, box: tuple[int, int, int, int], radius: int = 0):
    x, y, w, h = box
    layer = Image.new("RGB", (w, h), PAPER)
    if radius:
        mask = Image.new("L", (w, h), 0)
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, w - 1, h - 1), radius=radius, fill=255)
        layer.paste(img.convert("RGB"), (0, 0))
        canvas.paste(layer, (x, y), mask)
    else:
        layer.paste(img.convert("RGB"), (0, 0))
        canvas.paste(layer, (x, y))


def _photo_contain(canvas: Image.Image, img: Image.Image, box: tuple[int, int, int, int], bg=PAPER):
    x, y, w, h = box
    layer = Image.new("RGB", (w, h), bg)
    fitted = _fit_contain(img, w, h)
    layer.paste(fitted, ((w - fitted.width) // 2, (h - fitted.height) // 2))
    canvas.paste(layer, (x, y))


def _title_block(draw, x: int, y: int, w: int, ctx: dict, *, title_size=27, body_size=15, title_font="serif", title_color=INK, body_color=MUTED, max_title=2, max_body=2) -> int:
    if not ctx.get("show_caption", True):
        return y
    title = ctx.get("title") or ctx.get("location") or ""
    if title:
        y = _text(draw, (x, y), title, _font(title_size, "bold", title_font), title_color, max_width=w, max_lines=max_title)
    story = ctx.get("story") or ""
    if story:
        y = _text(draw, (x, y + 2), story, _font(body_size), body_color, max_width=w, max_lines=max_body)
    return y


def _footer(draw, ctx: dict, x: int, y: int, w: int, color=MUTED) -> None:
    right = ctx.get("date_short", "")
    loc = ctx.get("location", "")
    left = " · ".join([s for s in (loc, ctx.get("date_short", "")) if s])
    draw.text((x, y), left, font=_font(12), fill=color)
    if ctx.get("airdrop_badge"):
        draw.text((x + w, y), "AIRDROP", font=_font(11, "bold"), fill=color, anchor="ra")


def _weather_icon(draw, x: int, y: int, kind: str, color=INK):
    if kind in ("sunny", "clear", "晴"):
        draw.ellipse((x + 10, y + 10, x + 42, y + 42), fill=color)
        for dx, dy in ((25, 1), (25, 51), (1, 25), (49, 25), (8, 8), (43, 43), (43, 8), (8, 43)):
            draw.ellipse((x + dx - 3, y + dy - 3, x + dx + 3, y + dy + 3), fill=color)
    elif kind in ("rain", "rainy", "小雨", "中雨", "大雨", "阵雨"):
        draw.rounded_rectangle((x + 8, y + 14, x + 44, y + 32), radius=8, fill=color)
        for i in range(3):
            draw.line((x + 15 + i * 10, y + 37, x + 11 + i * 10, y + 47), fill=color, width=3)
    else:
        draw.ellipse((x + 10, y + 14, x + 32, y + 36), fill=color)
        draw.ellipse((x + 24, y + 7, x + 46, y + 29), fill=color)
        draw.rounded_rectangle((x + 8, y + 24, x + 46, y + 40), radius=9, fill=color)


# ---------------------------------------------------------------- templates


def t_full_bleed(img: Image.Image, ctx: dict, params: dict, extras: list[Image.Image]) -> Image.Image:
    canvas = _fit_cover(img, W, H).convert("RGBA")
    if ctx.get("show_caption", True) and (ctx.get("title") or ctx.get("story")):
        overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        od = ImageDraw.Draw(overlay)
        od.rectangle((0, H - 158, W, H), fill=(20, 20, 18, 172))
        od.rectangle((0, H - 158, W, H - 151), fill=(232, 197, 58, 255))
        canvas = Image.alpha_composite(canvas, overlay)
        draw = ImageDraw.Draw(canvas)
        y = _title_block(draw, 42, H - 134, W - 84, ctx, title_size=31, body_size=15, title_color=(242, 238, 228), body_color=(218, 214, 204), max_title=1, max_body=1)
        draw.text((42, H - 36), ctx.get("date_short", ""), font=_font(12), fill=(218, 214, 204))
        draw.text((W - 42, H - 36), "PHOTOPAINTER", font=_font(11, "bold"), fill=(232, 197, 58), anchor="ra")
    return canvas.convert("RGB")


def t_museum(img: Image.Image, ctx: dict, params: dict, extras: list[Image.Image]) -> Image.Image:
    canvas = Image.new("RGB", (W, H), CREAM)
    draw = ImageDraw.Draw(canvas)
    # subtle matte card shadow
    draw.rounded_rectangle((26, 22, W - 22, 356), radius=12, fill=(222, 216, 203))
    card = Image.new("RGB", (W - 64, 330), PAPER)
    _photo_contain(card, img, (0, 0, W - 64, 330), bg=PAPER)
    canvas.paste(card, (32, 20))
    draw.rectangle((32, 358, 112, 363), fill=RED)
    align = params.get("caption_align", "left")
    if align == "center":
        _title_block(draw, W // 2, 374, W - 120, ctx, title_size=29, body_size=15)
        # center alignment is approximated by re-rendering lines centered
        canvas2 = canvas.copy()
        d2 = ImageDraw.Draw(canvas2)
        y = 372
        title = ctx.get("title", "")
        if ctx.get("show_caption", True) and title:
            for ln in _wrap(d2, title, _font(29, "bold", "serif"), W - 120, 2):
                d2.text((W // 2, y), ln, font=_font(29, "bold", "serif"), fill=INK, anchor="ma")
                y += 40
            story = ctx.get("story", "")
            for ln in _wrap(d2, story, _font(15), W - 160, 2):
                d2.text((W // 2, y + 2), ln, font=_font(15), fill=MUTED, anchor="ma")
                y += 21
        return canvas2
    _title_block(draw, 34, 374, W - 180, ctx, title_size=29, body_size=15, max_title=1, max_body=1)
    draw.text((W - 34, 378), ctx.get("date_short", ""), font=_font(12), fill=MUTED, anchor="ra")
    draw.text((W - 34, 400), ctx.get("lunar", ""), font=_font(12), fill=MUTED, anchor="ra")
    _footer(draw, ctx, 34, H - 27, W - 68)
    return canvas


def t_minimal(img: Image.Image, ctx: dict, params: dict, extras: list[Image.Image]) -> Image.Image:
    canvas = Image.new("RGB", (W, H), PAPER)
    draw = ImageDraw.Draw(canvas)
    box = (46, 30, 708, 354)
    _photo_contain(canvas, img, box, bg=PAPER)
    if ctx.get("show_caption", True):
        y = 404
        title = ctx.get("title", "")
        if title:
            draw.text((W // 2, y), title, font=_font(25, "bold", "serif"), fill=INK, anchor="ma")
            y += 36
        story = ctx.get("story", "")
        if story:
            for ln in _wrap(draw, story, _font(14), 600, 1):
                draw.text((W // 2, y), ln, font=_font(14), fill=MUTED, anchor="ma")
        draw.ellipse((W // 2 - 3, H - 20, W // 2 + 3, H - 14), fill=RED)
    draw.text((30, H - 24), ctx.get("date_short", ""), font=_font(11), fill=MUTED)
    return canvas


def t_polaroid(img: Image.Image, ctx: dict, params: dict, extras: list[Image.Image]) -> Image.Image:
    canvas = Image.new("RGB", (W, H), (226, 220, 206))
    draw = ImageDraw.Draw(canvas)
    draw.rounded_rectangle((152, 16, 650, 466), radius=5, fill=(196, 188, 170))
    draw.rectangle((144, 10, 642, 460), fill=PAPER)
    draw.polygon([(322, 6), (466, 2), (472, 27), (328, 31)], fill=(232, 197, 58))
    _photo_contain(canvas, img, (162, 32, 462, 302), bg=(30, 30, 28))
    draw = ImageDraw.Draw(canvas)
    title = ctx.get("title", "") if ctx.get("show_caption", True) else ""
    if title:
        for ln in _wrap(draw, title, _font(25, "bold", "serif"), 450, 1):
            draw.text((166, 348), ln, font=_font(25, "bold", "serif"), fill=INK)
    story = ctx.get("story", "") if ctx.get("show_caption", True) else ""
    if story:
        for i, ln in enumerate(_wrap(draw, story, _font(14), 452, 2)):
            draw.text((166, 388 + i * 21), ln, font=_font(14), fill=MUTED)
    draw.text((620, 350), ctx.get("date_short", ""), font=_font(11), fill=MUTED, anchor="ra")
    draw.text((620, 434), "a small moment, kept.", font=_font(10), fill=MUTED, anchor="ra")
    return canvas


def t_magazine(img: Image.Image, ctx: dict, params: dict, extras: list[Image.Image]) -> Image.Image:
    canvas = Image.new("RGB", (W, H), INK)
    photo = _fit_cover(img, 530, H)
    canvas.paste(photo, (0, 0))
    draw = ImageDraw.Draw(canvas)
    draw.rectangle((530, 0, 538, H), fill=RED)
    draw.text((566, 24), "PORTRAIT", font=_font(12, "bold"), fill=YELLOW)
    draw.text((566, 44), "No. 01", font=_font(12), fill=(210, 205, 192))
    y = 96
    title = ctx.get("title", "") if ctx.get("show_caption", True) else ""
    for ln in _wrap(draw, title or "Untitled", _font(34, "bold", "serif"), 218, 4):
        draw.text((566, y), ln, font=_font(34, "bold", "serif"), fill=PAPER)
        y += 44
    y += 12
    draw.rectangle((566, y, 610, y + 4), fill=YELLOW)
    y += 20
    story = ctx.get("story", "") if ctx.get("show_caption", True) else ""
    for ln in _wrap(draw, story, _font(15), 212, 5):
        draw.text((566, y), ln, font=_font(15), fill=(218, 214, 204))
        y += 23
    draw.text((566, H - 48), ctx.get("date_short", ""), font=_font(12), fill=(218, 214, 204))
    draw.text((566, H - 28), ctx.get("lunar", ""), font=_font(11), fill=(170, 165, 154))
    return canvas


def t_grid4(img: Image.Image, ctx: dict, params: dict, extras: list[Image.Image]) -> Image.Image:
    canvas = Image.new("RGB", (W, H), CREAM)
    draw = ImageDraw.Draw(canvas)
    photos = [img] + list(extras)
    while len(photos) < 4:
        photos.append(img)
    cells = [(14, 14, 380, 218), (406, 14, 380, 218), (14, 248, 380, 218), (406, 248, 380, 218)]
    for i, (x, y, w, h) in enumerate(cells):
        p = _fit_cover(photos[i], w, h)
        if i == 0:
            draw.rounded_rectangle((x - 3, y - 3, x + w + 2, y + h + 2), radius=7, fill=INK)
        canvas.paste(p, (x, y))
    if ctx.get("show_caption", True) and (ctx.get("title") or ctx.get("story")):
        draw.rectangle((0, H - 32, W, H), fill=INK)
        label = ctx.get("title", "") or ctx.get("story", "")
        draw.text((18, H - 24), label[:42], font=_font(14, "bold"), fill=PAPER)
        draw.text((W - 18, H - 22), ctx.get("date_short", ""), font=_font(11), fill=YELLOW, anchor="ra")
    return canvas


def t_postcard(img: Image.Image, ctx: dict, params: dict, extras: list[Image.Image]) -> Image.Image:
    canvas = Image.new("RGB", (W, H), CREAM)
    draw = ImageDraw.Draw(canvas)
    _photo_contain(canvas, img, (24, 20, 485, 440), bg=(223, 217, 203))
    draw.rectangle((531, 28, 772, 452), fill=PAPER)
    draw.text((554, 48), "POST CARD", font=_font(12, "bold"), fill=RED)
    draw.rectangle((718, 54, 762, 98), fill=YELLOW)
    draw.polygon([(740, 62), (749, 82), (740, 90), (731, 82)], fill=INK)
    y = 122
    title = ctx.get("title", "") if ctx.get("show_caption", True) else ""
    for ln in _wrap(draw, title, _font(24, "bold", "serif"), 194, 3):
        draw.text((554, y), ln, font=_font(24, "bold", "serif"), fill=INK)
        y += 34
    y += 8
    story = ctx.get("story", "") if ctx.get("show_caption", True) else ""
    for ln in _wrap(draw, story, _font(13), 192, 5):
        draw.text((554, y), ln, font=_font(13), fill=MUTED)
        y += 20
    draw.line((554, 402, 748, 402), fill=(160, 155, 144), width=1)
    draw.text((554, 414), ctx.get("date_short", ""), font=_font(11), fill=MUTED)
    draw.text((554, 432), (ctx.get("location") or "from somewhere quiet")[:32], font=_font(11), fill=MUTED)
    return canvas


def t_calendar(img: Image.Image, ctx: dict, params: dict, extras: list[Image.Image]) -> Image.Image:
    canvas = Image.new("RGB", (W, H), PAPER)
    draw = ImageDraw.Draw(canvas)
    _photo_contain(canvas, img, (18, 18, 400, 444), bg=(225, 219, 206))
    x0 = 446
    now: datetime = ctx["now"]
    month_cn = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二"]
    draw.text((x0, 24), f"{now.year}", font=_font(28, "bold", "serif"), fill=INK)
    draw.text((x0 + 88, 34), f"{month_cn[now.month - 1]}月", font=_font(20), fill=RED)
    draw.text((788, 38), ctx.get("lunar", ""), font=_font(12), fill=MUTED, anchor="ra")
    draw.line((x0, 74, 784, 74), fill=INK, width=2)
    cw = (784 - x0) / 7
    weekdays = ["一", "二", "三", "四", "五", "六", "日"]
    for i, wd in enumerate(weekdays):
        draw.text((x0 + cw * i + cw / 2, 90), wd, font=_font(12, "bold"), fill=(RED if i >= 5 else MUTED), anchor="ma")
    weeks = calendar.Calendar(firstweekday=0).monthdayscalendar(now.year, now.month)
    for r, week in enumerate(weeks[:6]):
        for c, day in enumerate(week):
            if day == 0:
                continue
            cx = x0 + cw * c + cw / 2
            cy = 120 + r * 40
            is_today = day == now.day
            if is_today:
                draw.ellipse((cx - 16, cy - 3, cx + 16, cy + 29), fill=RED)
            draw.text((cx, cy), str(day), font=_font(16 if is_today else 15, "bold" if is_today else "regular"), fill=PAPER if is_today else (RED if c >= 5 else INK), anchor="ma")
    draw.line((x0, 368, 784, 368), fill=(196, 190, 178), width=1)
    if ctx.get("title"):
        draw.text((x0, 384), ctx["title"][:24], font=_font(17, "bold", "serif"), fill=INK)
    draw.text((x0, 414), ctx.get("story", "")[:38], font=_font(12), fill=MUTED)
    draw.text((788, 448), ctx.get("date_short", ""), font=_font(11), fill=MUTED, anchor="ra")
    return canvas


def t_info_panel(img: Image.Image, ctx: dict, params: dict, extras: list[Image.Image]) -> Image.Image:
    canvas = Image.new("RGB", (W, H), CREAM)
    draw = ImageDraw.Draw(canvas)
    _photo_contain(canvas, img, (22, 22, 410, 430), bg=(223, 217, 203))
    x0 = 462
    now: datetime = ctx["now"]
    draw.text((x0, 20), ctx.get("date_label", now.strftime("%m月%d日")), font=_font(32, "bold", "serif"), fill=INK)
    draw.text((x0, 66), f"{ctx.get('weekday', '')}  ·  {ctx.get('lunar', '')}", font=_font(13), fill=MUTED)
    draw.line((x0, 96, 778, 96), fill=INK, width=2)
    weather = ctx.get("weather") or {}
    y = 116
    if weather:
        _weather_icon(draw, x0, y, weather.get("condition", "cloudy"), BLUE)
        draw.text((x0 + 64, y + 2), f"{weather.get('temperature_c', '--')}°", font=_font(38, "bold"), fill=INK)
        draw.text((x0 + 190, y + 4), f"{weather.get('city', '')} · {weather.get('condition', '')}", font=_font(14, "bold"), fill=INK)
        draw.text((x0 + 190, y + 28), f"{weather.get('low', '')}° / {weather.get('high', '')}°", font=_font(12), fill=MUTED)
        y += 64
        if weather.get("dress_advice"):
            y = _text(draw, (x0, y), weather["dress_advice"], _font(13), MUTED, max_width=314, max_lines=2) + 6
    else:
        draw.text((x0, y), "天气数据待联网更新", font=_font(15), fill=MUTED)
        y += 38
    if ctx.get("special_date"):
        sd = ctx["special_date"]
        draw.rounded_rectangle((x0, y + 4, 778, y + 62), radius=10, fill=YELLOW)
        draw.text((x0 + 14, y + 14), sd.get("title", "纪念日")[:18], font=_font(16, "bold"), fill=INK)
        draw.text((x0 + 14, y + 38), sd.get("caption", ""), font=_font(12), fill=INK)
        y += 76
    title = ctx.get("title", "") if ctx.get("show_caption", True) else ""
    if title:
        y = _text(draw, (x0, y), title, _font(19, "bold", "serif"), INK, max_width=314, max_lines=1) + 2
    story = ctx.get("story", "") if ctx.get("show_caption", True) else ""
    if story:
        y = _text(draw, (x0, y), story, _font(13), MUTED, max_width=312, max_lines=2)
    draw.text((x0, H - 44), ctx.get("date_short", ""), font=_font(11), fill=MUTED)
    draw.text((778, H - 44), "PHOTOPAINTER", font=_font(10, "bold"), fill=RED, anchor="ra")
    return canvas


def t_anniversary(img: Image.Image, ctx: dict, params: dict, extras: list[Image.Image]) -> Image.Image:
    canvas = Image.new("RGB", (W, H), BLUE)
    draw = ImageDraw.Draw(canvas)
    sd = ctx.get("special_date") or {}
    draw.text((38, 32), "A DAY TO REMEMBER", font=_font(12, "bold"), fill=YELLOW)
    draw.text((38, 74), sd.get("title", "每一天都值得纪念")[:12], font=_font(36, "bold", "serif"), fill=PAPER)
    if sd.get("days_until") is not None:
        n = sd["days_until"]
        label = "就是今天" if n == 0 else f"还有 {n} 天"
        draw.text((40, 156), label, font=_font(52, "bold", "serif"), fill=YELLOW)
        draw.text((44, 238), sd.get("date_label", ""), font=_font(16), fill=PAPER)
        if sd.get("caption"):
            _text(draw, (44, 276), sd["caption"], _font(14), (216, 224, 232), max_width=352, max_lines=3)
    else:
        draw.text((40, 164), ctx.get("date_label", ""), font=_font(46, "bold", "serif"), fill=YELLOW)
        draw.text((44, 238), ctx.get("weekday", ""), font=_font(18), fill=PAPER)
        _text(draw, (44, 280), "把今天认真记住。", _font(16), (216, 224, 232), max_width=340, max_lines=2)
    draw.rounded_rectangle((448, 24, 772, 456), radius=8, fill=PAPER)
    _photo_contain(canvas, img, (462, 38, 296, 346), bg=PAPER)
    draw.text((462, 398), (ctx.get("title") or ctx.get("location") or "")[:24], font=_font(14, "bold", "serif"), fill=INK)
    draw.text((462, 426), ctx.get("date_short", ""), font=_font(11), fill=MUTED)
    return canvas


def t_weather_dress(img: Image.Image, ctx: dict, params: dict, extras: list[Image.Image]) -> Image.Image:
    canvas = Image.new("RGB", (W, H), (194, 226, 253))
    draw = ImageDraw.Draw(canvas)
    weather = ctx.get("weather") or {}
    draw.text((40, 28), "WEATHER & DRESS", font=_font(12, "bold"), fill=BLUE)
    draw.text((40, 58), (weather.get("city") or ctx.get("weather_city") or "今日天气"), font=_font(30, "bold", "serif"), fill=INK)
    if weather:
        _weather_icon(draw, 42, 118, weather.get("condition", "cloudy"), BLUE)
        draw.text((128, 108), f"{weather.get('temperature_c', '--')}°", font=_font(78, "bold", "serif"), fill=INK)
        draw.text((322, 128), weather.get("condition", ""), font=_font(22, "bold"), fill=BLUE)
        draw.text((322, 166), f"{weather.get('low', '--')}° — {weather.get('high', '--')}°", font=_font(15), fill=INK)
        draw.rounded_rectangle((40, 248, 426, 414), radius=22, fill=PAPER)
        draw.text((62, 266), "今日穿搭", font=_font(13, "bold"), fill=BLUE)
        _text(draw, (62, 294), weather.get("dress_advice", "按体感增减一件薄外套。"), _font(18, "bold", "serif"), INK, max_width=342, max_lines=3)
        draw.text((62, 382), f"{ctx.get('weekday', '')} · {ctx.get('lunar', '')}", font=_font(11), fill=MUTED)
    else:
        draw.rounded_rectangle((40, 148, 426, 388), radius=22, fill=PAPER)
        draw.text((62, 178), "天气服务暂未取到数据", font=_font(23, "bold", "serif"), fill=INK)
        _text(draw, (62, 224), "联网刷新后自动更新。你仍可以看看今天的照片。", _font(16), MUTED, max_width=332, max_lines=3)
    _photo_contain(canvas, img, (458, 28, 314, 424), bg=PAPER)
    draw.text((40, H - 30), ctx.get("date_short", ""), font=_font(11), fill=BLUE)
    return canvas


def t_voice_badge(img: Image.Image, ctx: dict, params: dict, extras: list[Image.Image]) -> Image.Image:
    canvas = _fit_cover(img, W, H)
    draw = ImageDraw.Draw(canvas)
    draw.rectangle((0, H - 142, W, H), fill=INK)
    draw.rectangle((0, H - 142, W, H - 134), fill=YELLOW)
    draw.ellipse((36, H - 108, 96, H - 48), fill=YELLOW)
    draw.polygon([(58, H - 92), (58, H - 64), (82, H - 78)], fill=INK)
    draw.text((116, H - 108), "留声照片", font=_font(22, "bold", "serif"), fill=PAPER)
    text = ctx.get("voice_text") or ctx.get("story") or "扫码或按下播放键，听见这一刻。"
    _text(draw, (116, H - 72), text, _font(14), (218, 214, 204), max_width=W - 156, max_lines=2)
    draw.text((W - 40, H - 110), ctx.get("date_short", ""), font=_font(11), fill=YELLOW, anchor="ra")
    return canvas


@dataclass(frozen=True)
class TemplateDef:
    id: str
    name: str
    description: str
    category: str
    accent: str
    params: dict
    supports_gallery: bool
    render: Callable | None = None


def _meta(tid, name, description, category, accent, supports_gallery=False):
    return TemplateDef(
        id=tid, name=name, description=description, category=category, accent=accent,
        params={
            "type": "object",
            "properties": {
                "caption_align": {"type": "string", "enum": ["left", "center", "right"], "default": "left", "label": "标题对齐"},
                "show_caption": {"type": "boolean", "default": True, "label": "显示标题与故事"},
            },
        },
        supports_gallery=supports_gallery,
    )


TEMPLATE_DEFS = [
    (_meta("full_bleed_v1", "满幅电影", "让照片铺满整块画布，底部以电影字幕式排版讲述这一刻。", "photo", "#1d1d1b"), t_full_bleed),
    (_meta("museum_v1", "美术馆", "暖白卡纸与留白，像在美术馆里安静地看一张照片。", "editorial", "#ae392d"), t_museum),
    (_meta("minimal_v1", "留白", "照片与文字都克制地居中，适合最纯粹的一眼。", "minimal", "#f2eee4"), t_minimal),
    (_meta("polaroid_v1", "拍立得", "白边相纸、黄色胶带与手写式注脚，把瞬间贴在冰箱上。", "handmade", "#e8c53a"), t_polaroid),
    (_meta("magazine_v1", "杂志封面", "黑白强对比封面，大标题与大留白，像一本只关于你的刊物。", "editorial", "#1d1d1b"), t_magazine),
    (_meta("grid_4_v1", "四格故事", "四张照片拼成一组故事，适合一次投送多张喜欢的画面。", "collage", "#e8c53a", True), t_grid4),
    (_meta("postcard_v1", "明信片", "一张从此时此刻寄出的明信片，保留邮票与落款。", "handmade", "#ae392d"), t_postcard),
    (_meta("calendar_v1", "月历", "把照片做成当月月历，今天被醒目地圈出来。", "utility", "#ae392d"), t_calendar),
    (_meta("info_panel_v1", "生活信息板", "日期、农历、天气、纪念日与照片并排呈现的日常面板。", "utility", "#2e5a8d"), t_info_panel),
    (_meta("anniversary_v1", "纪念日", "把重要日子的倒计时写在蓝色画布上，旁边留给最想记住的照片。", "story", "#2e5a8d"), t_anniversary),
    (_meta("weather_dress_v1", "天气与穿搭", "根据实时天气给出穿衣提示，配一张今天的照片。", "utility", "#2e5a8d"), t_weather_dress),
    (_meta("voice_badge_v1", "留声照片", "照片下方留出声音播放条与一句话，让画面可以被听见。", "story", "#1d1d1b"), t_voice_badge),
]

TEMPLATE_MAP: dict[str, TemplateDef] = {}
TEMPLATE_RENDERERS: dict[str, Callable] = {}
for _def, _fn in TEMPLATE_DEFS:
    TEMPLATE_MAP[_def.id] = _def
    TEMPLATE_RENDERERS[_def.id] = _fn


def template_list() -> list[dict]:
    return [
        {
            "id": d.id, "name": d.name, "description": d.description,
            "category": d.category, "accent": d.accent,
            "params_schema": d.params, "supports_gallery": d.supports_gallery,
        }
        for d, _ in TEMPLATE_DEFS
    ]


def render_template(template_id: str, img: Image.Image, ctx: dict, params: dict | None = None, extras: list[Image.Image] | None = None) -> Image.Image:
    if template_id not in TEMPLATE_RENDERERS:
        raise ValueError(f"unknown template: {template_id}")
    out = TEMPLATE_RENDERERS[template_id](img, ctx, params or {}, extras or [])
    if out.size != (W, H):
        raise ValueError("template returned wrong dimensions")
    return out.convert("RGB")
