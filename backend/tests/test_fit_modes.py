"""Regression tests for aspect-aware photo fitting (cover / contain / smart / blur)."""
from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo

import numpy as np
import pytest
from PIL import Image, ImageDraw, ImageOps

from app.services import e6, templates


def _ctx():
    now = datetime(2026, 12, 22, 8, 30, tzinfo=ZoneInfo("Asia/Shanghai"))
    return {
        "now": now,
        "date_label": "12月22日",
        "date_short": "2026.12.22",
        "weekday": "星期二",
        "lunar": "冬月初四",
        "time_label": "08:30",
        "weather": {
            "kind": "sunny",
            "text": "晴",
            "temp_c": 12,
            "temp_min": 3,
            "temp_max": 15,
            "city": "上海",
            "advice": "适合散步",
        },
        "weather_city": "上海",
        "special_date": None,
        "title": "冬日海边",
        "story": "把这一刻留在纸上。",
        "location": "上海",
        "show_caption": True,
        "voice_text": "你好，这是一段留声。",
        "airdrop_badge": False,
        "widgets": {},
        "battery": 0.86,
        "battery_percent": 86,
        "anniversary": None,
        "days_until": None,
        "days_since": None,
    }


def _patterned(width: int, height: int) -> Image.Image:
    """High-frequency striped print with a distinct border for crop / blur checks."""
    img = Image.new("RGB", (width, height), (238, 232, 219))
    draw = ImageDraw.Draw(img)
    step = max(2, width // 30)
    for i, x in enumerate(range(0, width, step)):
        rgb = (30 + (i * 53) % 150, 70 + (i * 29) % 130, 100 + (i * 17) % 120)
        draw.rectangle((x, 0, min(width - 1, x + step - 1), height - 1), fill=rgb)
    draw.rectangle((0, 0, width - 1, height - 1), outline=(12, 42, 88), width=max(1, min(width, height) // 25))
    return img


def _fit_template_ids() -> list[str]:
    return [
        item["id"]
        for item in templates.template_list()
        if "fit_mode" in item["params_schema"]["properties"]
    ]


FIT_TEMPLATE_IDS = _fit_template_ids()


def _matte_point(region: tuple[int, int, int, int], placed: tuple[int, int, int, int]):
    rx, ry, rw, rh = region
    px, py, pw, ph = placed
    if px - rx >= 2:
        return rx + 1, ry + rh // 2
    if rx + rw - (px + pw) >= 2:
        return rx + rw - 2, ry + rh // 2
    if py - ry >= 2:
        return rx + rw // 2, ry + 1
    if ry + rh - (py + ph) >= 2:
        return rx + rw // 2, ry + rh - 2
    raise AssertionError("contained print has no visible matte strip")


def _matte_pixels(comp: templates.ComposedTemplate, region: tuple[int, int, int, int], code: int) -> int:
    """Count visible matte pixels inside region but outside every placed print."""
    rx, ry, rw, rh = region
    mask = np.zeros((comp.height, comp.width), dtype=bool)
    mask[ry:ry + rh, rx:rx + rw] = True
    for pl in comp.photos:
        px, py, pw, ph = pl.box
        mask[max(0, py):min(comp.height, py + ph), max(0, px):min(comp.width, px + pw)] = False
    return int((mask & comp.crisp_mask & (comp.crisp_codes == code)).sum())


def test_fit_schema_exposes_all_modes_and_keeps_non_fit_templates_clean():
    for item in templates.template_list():
        props = item["params_schema"]["properties"]
        if item["id"] in {"grid_4_v1", "note_card_v1"}:
            assert "fit_mode" not in props
            assert "matte_color" not in props
        else:
            assert props["fit_mode"]["enum"] == ["cover", "contain", "smart", "blur"]
            assert props["fit_mode"]["default"] == "cover"
            assert props["matte_color"]["enum"] == ["paper", "ink", "auto"]
            assert props["matte_color"]["default"] == "paper"
    assert len(FIT_TEMPLATE_IDS) == 12


def test_cover_crop_fraction_and_smart_threshold_are_aspect_based():
    # Same ratio -> no crop, 5:3 print into 800x480 -> no crop.
    assert templates._cover_crop_fraction(800, 480, 800, 480) == pytest.approx(0.0)
    # 16:9 -> 5:3 loses about 6.25% of the area, so smart keeps cover.
    frac = templates._cover_crop_fraction(1600, 900, 800, 480)
    assert frac == pytest.approx(0.0625)
    assert templates._smart_prefers_cover(1600, 900, 800, 480)
    # 3:2 -> 5:3 loses exactly 10% of the area, still within the 12% budget.
    assert templates._cover_crop_fraction(1200, 800, 800, 480) == pytest.approx(0.10)
    assert templates._smart_prefers_cover(1200, 800, 800, 480)
    # Square / portrait mismatches are too large for an acceptable center crop.
    assert templates._cover_crop_fraction(1000, 1000, 800, 480) == pytest.approx(0.40)
    assert not templates._smart_prefers_cover(1000, 1000, 800, 480)
    assert templates._cover_crop_fraction(480, 800, 800, 480) == pytest.approx(0.64)
    assert not templates._smart_prefers_cover(480, 800, 800, 480)
    assert templates._cover_crop_fraction(1000, 1000, 480, 800) == pytest.approx(0.40)
    assert not templates._smart_prefers_cover(1000, 1000, 480, 800)


@pytest.mark.parametrize("size", [(800, 480), (480, 800)])
@pytest.mark.parametrize("shape", [(600, 600), (420, 780), (960, 400)])
def test_pure_canvas_cover_and_contain_fit_landscape_portrait_boxes(size, shape):
    cw, ch = size
    img = _patterned(*shape)
    ctx = _ctx()

    cover = templates.compose_template("pure_canvas_v1", img, ctx, {"fit_mode": "cover"}, size=size)
    cov_pl = cover.photos[-1]
    assert cov_pl.box == (0, 0, cw, ch)
    assert cov_pl.image.size == (cw, ch)

    region = (24, 24, cw - 48, ch - 48)
    contain = templates.compose_template(
        "pure_canvas_v1", img, ctx, {"fit_mode": "contain", "matte_color": "ink"}, size=size
    )
    fx, fy, fw, fh = contain.photos[-1].box
    rx, ry, rw, rh = region
    # Whole print is inside the 24px breathing frame, not stretched, and hits the limiting edge.
    assert rx <= fx and ry <= fy and fx + fw <= rx + rw and fy + fh <= ry + rh
    assert abs(fw / fh - shape[0] / shape[1]) < 0.02
    assert fw == rw or fh == rh
    # Centered inside the photo region.
    assert abs((fx - rx) - (rx + rw - (fx + fw))) <= 1
    assert abs((fy - ry) - (ry + rh - (fy + fh))) <= 1

    # Ink matte fills the entire empty part of the photo region, including after dithering.
    assert _matte_pixels(contain, region, templates.C_INK) > 0
    sample_x, sample_y = _matte_point(region, contain.photos[-1].box)
    assert contain.crisp_mask[sample_y, sample_x]
    assert contain.crisp_codes[sample_y, sample_x] == templates.C_INK
    codes = templates.compose_to_codes(contain, dither="blue_noise")
    assert codes[sample_y, sample_x] == templates.C_INK
    assert set(np.unique(codes).tolist()) <= set(e6.ALLOWED_CODES)


def _solid_edge_image(width: int, height: int, edge_rgb: tuple[int, int, int]) -> Image.Image:
    img = Image.new("RGB", (width, height), edge_rgb)
    draw = ImageDraw.Draw(img)
    band = max(2, min(width, height) // 8)
    draw.rectangle((band, band, width - band - 1, height - band - 1), fill=(70, 100, 130))
    return img


@pytest.mark.parametrize(
    "edge_rgb,expected",
    [
        ((245, 245, 245), templates.C_INK),  # pale / low-chroma -> ink matte
        ((230, 235, 225), templates.C_INK),  # pale green-gray -> ink matte
        ((25, 25, 25), templates.C_PAPER),  # dark -> paper matte
        ((250, 190, 20), templates.C_PAPER),  # bright but saturated -> paper matte
        ((170, 35, 30), templates.C_PAPER),  # deep saturated red -> paper matte
    ],
)
def test_contain_auto_matte_uses_edge_luminance_and_saturation(edge_rgb, expected):
    img = _solid_edge_image(600, 600, edge_rgb)
    comp = templates.compose_template(
        "pure_canvas_v1", img, _ctx(), {"fit_mode": "contain", "matte_color": "auto"}, size=(800, 480)
    )
    region = (24, 24, 800 - 48, 480 - 48)
    sx, sy = _matte_point(region, comp.photos[-1].box)
    assert comp.crisp_mask[sy, sx]
    assert comp.crisp_codes[sy, sx] == expected
    expected_paper = templates.C_PAPER if expected == templates.C_PAPER else templates.C_INK
    assert templates._auto_matte_code(img) == expected_paper


def test_contain_paper_and_ink_codes_match_requested_matte_on_light_and_dark_templates():
    img = _solid_edge_image(600, 600, (245, 245, 245))
    ctx = _ctx()
    region = (24, 24, 800 - 48, 480 - 48)
    for matte, code in (("paper", templates.C_PAPER), ("ink", templates.C_INK)):
        comp = templates.compose_template(
            "pure_canvas_v1", img, ctx, {"fit_mode": "contain", "matte_color": matte}, size=(800, 480)
        )
        sx, sy = _matte_point(region, comp.photos[-1].box)
        assert comp.crisp_mask[sy, sx]
        assert comp.crisp_codes[sy, sx] == code

    # Dark editorial template: paper matte must really paint the photo box, not show its ink background.
    dark = templates.compose_template(
        "magazine_v1", img, ctx, {"fit_mode": "contain", "theme_mode": "dark", "matte_color": "paper"}
    )
    assert dark.crisp_mask[100, 2]
    assert dark.crisp_codes[100, 2] == templates.C_PAPER


def test_smart_covers_modest_mismatch_and_contains_with_auto_matte_for_large_mismatch():
    ctx = _ctx()
    # 16:9 into the 800x480 pure canvas is nearly the same ratio -> smart keeps full-bleed cover.
    near = _patterned(1600, 900)
    smart_near = templates.compose_template("pure_canvas_v1", near, ctx, {"fit_mode": "smart"})
    cover_near = templates.compose_template("pure_canvas_v1", near, ctx, {"fit_mode": "cover"})
    assert smart_near.photos[-1].box == cover_near.photos[-1].box == (0, 0, 800, 480)
    assert smart_near.photos[-1].image.size == (800, 480)

    # Square into 800x480 loses 40% under cover -> smart must contain with automatic matte.
    square = _solid_edge_image(600, 600, (245, 245, 245))
    smart_far = templates.compose_template("pure_canvas_v1", square, ctx, {"fit_mode": "smart"})
    auto_far = templates.compose_template(
        "pure_canvas_v1", square, ctx, {"fit_mode": "contain", "matte_color": "auto"}
    )
    assert smart_far.photos[-1].box == auto_far.photos[-1].box
    assert np.array_equal(smart_far.photos[-1].image, auto_far.photos[-1].image)
    region = (24, 24, 800 - 48, 480 - 48)
    sx, sy = _matte_point(region, smart_far.photos[-1].box)
    assert smart_far.crisp_codes[sy, sx] == templates.C_INK  # pale image -> auto picks ink


def test_blur_mode_builds_soft_backdrop_and_keeps_sharp_contained_foreground():
    src = _patterned(900, 600)
    comp = templates.compose_template("pure_canvas_v1", src, _ctx(), {"fit_mode": "blur"}, size=(800, 480))
    assert len(comp.photos) == 2
    backdrop, foreground = comp.photos
    assert backdrop.box == (0, 0, 800, 480)
    assert backdrop.image.size == (800, 480)
    fx, fy, fw, fh = foreground.box
    assert 0 < fx < fx + fw < 800
    assert 0 < fy < fy + fh < 480
    assert abs(fw / fh - 900 / 600) < 0.02
    assert fw <= 800 - 2 * 4 and fh <= 480 - 2 * 4
    assert foreground.image.size == (fw, fh)

    sharp = np.asarray(ImageOps.fit(src, (800, 480), method=Image.Resampling.LANCZOS), dtype=np.float32)
    soft = np.asarray(backdrop.image, dtype=np.float32)
    sharp_detail = float(np.abs(np.diff(sharp, axis=1)).mean())
    soft_detail = float(np.abs(np.diff(soft, axis=1)).mean())
    assert soft_detail > 0
    assert soft_detail < sharp_detail * 0.45

    codes = templates.compose_to_codes(comp, dither="blue_noise")
    assert codes.shape == (480, 800)
    assert set(np.unique(codes).tolist()) <= set(e6.ALLOWED_CODES)


@pytest.mark.parametrize("tid", FIT_TEMPLATE_IDS)
@pytest.mark.parametrize("size", [(800, 480), (480, 800)])
def test_every_fit_template_honours_contain_ink_and_smart(tid, size):
    cw, ch = size
    img = _patterned(520, 740)
    ctx = _ctx()
    cover = templates.compose_template(tid, img, ctx, {"fit_mode": "cover"}, size=size)
    ink = templates.compose_template(
        tid, img, ctx, {"fit_mode": "contain", "matte_color": "ink"}, size=size
    )
    auto = templates.compose_template(
        tid, img, ctx, {"fit_mode": "contain", "matte_color": "auto"}, size=size
    )
    smart = templates.compose_template(tid, img, ctx, {"fit_mode": "smart"}, size=size)

    cov_pl = cover.photos[-1]
    ink_pl = ink.photos[-1]
    if tid == "pure_canvas_v1":
        region = (24, 24, cw - 48, ch - 48)
    else:
        region = cov_pl.box
    rx, ry, rw, rh = region
    px, py, pw, ph = ink_pl.box
    assert rx <= px and ry <= py and px + pw <= rx + rw and py + ph <= ry + rh
    assert ink_pl.box != cov_pl.box
    assert _matte_pixels(ink, region, templates.C_INK) > 0

    frac = templates._cover_crop_fraction(img.width, img.height, rw, rh)
    if frac > templates.SMART_FIT_MAX_CROP:
        # Large crop loss -> smart behaves exactly like contain + automatic matte.
        assert smart.photos[-1].box == auto.photos[-1].box
        assert np.array_equal(smart.photos[-1].image, auto.photos[-1].image)
    else:
        # Modest mismatch -> smart keeps the cover composition.
        assert smart.photos[-1].box == cov_pl.box
        assert np.array_equal(smart.photos[-1].image, cov_pl.image)


@pytest.mark.parametrize("tid", FIT_TEMPLATE_IDS)
def test_every_fit_template_renders_extended_modes_in_both_orientations(tid):
    img = _patterned(520, 740)
    ctx = _ctx()
    for size in ((800, 480), (480, 800)):
        for params in (
            {"fit_mode": "contain", "matte_color": "paper"},
            {"fit_mode": "contain", "matte_color": "ink"},
            {"fit_mode": "contain", "matte_color": "auto"},
            {"fit_mode": "smart"},
            {"fit_mode": "blur"},
        ):
            comp = templates.compose_template(tid, img, ctx, params, size=size)
            assert comp.width == size[0] and comp.height == size[1]
            assert comp.photos
            for pl in comp.photos:
                x, y, w, h = pl.box
                assert w > 0 and h > 0
                assert x >= 0 and y >= 0 and x + w <= size[0] and y + h <= size[1]
                assert pl.image.size == (w, h)
            # A single-dither smoke check keeps the full template matrix honest without
            # multiplying the slow quantizer over every combination.
            if params in ({"fit_mode": "blur"}, {"fit_mode": "contain", "matte_color": "auto"}):
                codes = templates.compose_to_codes(comp, dither="blue_noise")
                assert codes.shape == (size[1], size[0])
                assert set(np.unique(codes).tolist()) <= set(e6.ALLOWED_CODES)


def test_museum_special_case_supports_new_modes_and_keeps_legacy_defaults():
    img = _patterned(520, 740)
    ctx = _ctx()

    # Landscape museum historically defaults to contain; portrait defaults to cover.
    legacy_land = templates.compose_template("museum_v1", img, ctx, {}, size=(800, 480))
    paper_land = templates.compose_template(
        "museum_v1", img, ctx, {"fit_mode": "contain", "matte_color": "paper"}, size=(800, 480)
    )
    assert [p.box for p in legacy_land.photos] == [p.box for p in paper_land.photos]
    legacy_port = templates.compose_template("museum_v1", img, ctx, {}, size=(480, 800))
    cover_port = templates.compose_template("museum_v1", img, ctx, {"fit_mode": "cover"}, size=(480, 800))
    assert legacy_port.photos[-1].box == cover_port.photos[-1].box

    cover = templates.compose_template("museum_v1", img, ctx, {"fit_mode": "cover"}, size=(800, 480))
    ink = templates.compose_template(
        "museum_v1", img, ctx, {"fit_mode": "contain", "matte_color": "ink"}, size=(800, 480)
    )
    assert _matte_pixels(ink, cover.photos[-1].box, templates.C_INK) > 0

    blur = templates.compose_template("museum_v1", img, ctx, {"fit_mode": "blur"}, size=(800, 480))
    assert len(blur.photos) == 2
    assert blur.photos[0].box == cover.photos[-1].box
    fx, fy, fw, fh = blur.photos[1].box
    bx, by, bw, bh = cover.photos[-1].box
    assert bx < fx and by < fy and fx + fw < bx + bw and fy + fh < by + bh
    assert templates.compose_to_codes(blur, dither="blue_noise").shape == (480, 800)


def test_legacy_values_and_invalid_inputs_fall_back_without_changing_defaults():
    img = _patterned(500, 700)
    ctx = _ctx()
    default = templates.compose_template("pure_canvas_v1", img, ctx, {})
    cover = templates.compose_template("pure_canvas_v1", img, ctx, {"fit_mode": "cover"})
    assert default.photos[-1].box == cover.photos[-1].box
    assert np.array_equal(default.crisp_codes, cover.crisp_codes)
    assert np.array_equal(default.crisp_mask, cover.crisp_mask)

    legacy_contain = templates.compose_template("pure_canvas_v1", img, ctx, {"fit_mode": "contain"})
    paper_contain = templates.compose_template(
        "pure_canvas_v1", img, ctx, {"fit_mode": "contain", "matte_color": "paper"}
    )
    assert legacy_contain.photos[-1].box == paper_contain.photos[-1].box
    assert np.array_equal(legacy_contain.crisp_codes, paper_contain.crisp_codes)
    assert np.array_equal(legacy_contain.crisp_mask, paper_contain.crisp_mask)

    bogus = templates.compose_template(
        "pure_canvas_v1", img, ctx, {"fit_mode": "not-a-mode", "matte_color": "not-a-colour"}
    )
    assert bogus.photos[-1].box == cover.photos[-1].box
    assert np.array_equal(bogus.crisp_codes, cover.crisp_codes)

    bad_matte = templates.compose_template(
        "pure_canvas_v1", img, ctx, {"fit_mode": "contain", "matte_color": 12345}
    )
    assert np.array_equal(bad_matte.crisp_codes, paper_contain.crisp_codes)

    assert templates._fit_mode({}, "contain") == "contain"
    assert templates._fit_mode({"fit_mode": "nonsense"}, "contain") == "contain"
    assert templates._fit_config({"fit_mode": "contain_ink"}) == ("contain", "ink")
    assert templates._fit_config({"fit_mode": "contain_auto"}) == ("contain", "auto")
    assert templates._fit_config({"fit_mode": "fill"})[0] == "cover"


@pytest.mark.parametrize("size", [(800, 480), (480, 800)])
@pytest.mark.parametrize("fit,matte", [("cover", "paper"), ("contain", "ink"), ("contain", "auto"), ("smart", None), ("blur", None)])
def test_small_rgba_images_are_safe_in_every_mode(size, fit, matte):
    for img in (
        Image.new("RGBA", (1, 1), (250, 250, 250, 128)),
        Image.new("RGBA", (3, 2), (15, 20, 25, 0)),
        Image.new("RGB", (7, 11), (120, 150, 170)),
    ):
        params = {"fit_mode": fit}
        if matte is not None:
            params["matte_color"] = matte
        comp = templates.compose_template("pure_canvas_v1", img, _ctx(), params, size=size)
        assert comp.width == size[0] and comp.height == size[1]
        assert comp.photos
        codes = templates.compose_to_codes(comp, dither="blue_noise")
        assert codes.shape == (size[1], size[0])
        assert set(np.unique(codes).tolist()) <= set(e6.ALLOWED_CODES)


def test_tiny_auto_matte_and_extreme_aspect_are_deterministic():
    assert templates._auto_matte_code(Image.new("RGB", (1, 1), (250, 250, 250))) == templates.C_INK
    assert templates._auto_matte_code(Image.new("RGB", (2, 3), (5, 5, 5))) == templates.C_PAPER
    assert templates._auto_matte_code(Image.new("RGBA", (2, 2), (245, 245, 245, 0))) == templates.C_INK
    img = Image.new("RGB", (1, 800), (200, 200, 200))
    comp = templates.compose_template("pure_canvas_v1", img, _ctx(), {"fit_mode": "smart"}, size=(800, 480))
    assert comp.photos[-1].image.height == 432
    assert comp.photos[-1].image.width == 1
