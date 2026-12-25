"""Regression contracts for the v3 colour pipeline (no panel measurements implied)."""
from __future__ import annotations

import io

import numpy as np
import pytest
from PIL import Image

from app.services import e6


@pytest.mark.parametrize("palette_id", list(e6.PALETTE_PROFILES))
def test_quantisation_palette_is_white_normalised_but_simulation_is_unchanged(palette_id):
    _, pal_lin, pal_u8 = e6._palette_table(palette_id)
    assert np.allclose(pal_lin[1], [1.0, 1.0, 1.0], atol=1e-6)
    assert np.allclose(pal_u8[1], [255, 255, 255])
    # The public display/export colours still come from the measured profile,
    # not from the white-normalised computing frame.
    wanted = np.array([e6.PALETTE_PROFILES[palette_id]["rgb"][c] for c in e6.ALLOWED_CODES], dtype=np.uint8)
    got = e6.rgb_from_codes(e6.ALLOWED_CODES_ARR[None, :], palette_id)[0]
    assert np.array_equal(got, wanted)


@pytest.mark.parametrize("palette_id", list(e6.PALETTE_PROFILES))
def test_tetrahedral_fan_covers_the_six_ink_hull(palette_id):
    _, pal_lin, _ = e6._palette_table(palette_id)
    # Four positive-volume tetrahedra share only facets.  Their summed volumes
    # are the independently computed convex-hull volumes for the three pins.
    expected_volume = {"e6_default": 0.08618186, "e6_vivid": 0.11142553, "e6_paper": 0.07177774}[palette_id]
    volume = sum(abs(np.linalg.det(pal_lin[list(t)][1:] - pal_lin[list(t)][0])) / 6.0 for t in e6.GAMUT_TETRAHEDRA)
    assert volume == pytest.approx(expected_volume, abs=1e-7)
    rng = np.random.default_rng(20261225)
    bary = rng.dirichlet(np.ones(6), 4000)
    points = bary @ pal_lin
    assert e6._in_gamut_mask(points, pal_lin).all()
    assert e6._in_gamut_mask(pal_lin, pal_lin).all()


def test_neutral_greys_no_longer_gain_the_old_yellow_green_cast():
    _, pal_lin, _ = e6._palette_table()
    greys = np.array([[[64, 64, 64], [128, 128, 128], [175, 175, 175], [224, 224, 224]]], dtype=np.uint8)
    got = e6._gamut_map_linear(greys, pal_lin)
    want = e6._srgb_to_linear(greys.astype(np.float32) / 255.0)
    assert np.allclose(got, want, atol=2e-4)
    assert (np.ptp(got[0], axis=1) < 2e-4).all()


@pytest.mark.parametrize("rgb", [(85, 160, 235), (120, 195, 75), (210, 40, 30), (235, 195, 170), (230, 200, 0)])
def test_saturated_projection_stays_in_hull_and_keeps_hue(rgb):
    _, pal_lin, _ = e6._palette_table()
    target = e6._srgb_to_linear(np.array(rgb, dtype=np.float32) / 255.0)[None, :]
    mapped = e6._gamut_map_linear(np.array([[rgb]], dtype=np.uint8), pal_lin)[0]
    assert e6._in_gamut_mask(mapped, pal_lin)[0]
    mapped = mapped[0]
    # Do not hardcode research DOCX gains: this is the actual hue error of the
    # new projection on a screen-colour patch relative to its own input.
    target_lab = e6._linear_to_oklab(target)[0]
    got_lab = e6._linear_to_oklab(mapped)
    target_h = float(np.arctan2(target_lab[2], target_lab[1]))
    got_h = float(np.arctan2(got_lab[2], got_lab[1]))
    delta = abs((np.degrees(got_h - target_h) + 180.0) % 360.0 - 180.0)
    assert delta < 2.0


@pytest.mark.parametrize("rgb", [(128, 128, 128), (175, 175, 175), (235, 195, 170), (230, 200, 0)])
def test_fan_ordered_dither_preserves_flat_patch_mix(rgb):
    _, pal_lin, _ = e6._palette_table()
    image = np.full((e6.HEIGHT, e6.WIDTH, 3), rgb, dtype=np.uint8)
    codes = e6.quantize(image, dither="spectral_fan", strength=1.0)
    target = e6._gamut_map_linear(image, pal_lin).mean(axis=(0, 1))
    got = pal_lin[np.searchsorted(e6.ALLOWED_CODES_ARR, codes)].mean(axis=(0, 1))
    assert np.max(np.abs(got - target)) < 0.012
    # Ordered sampling is position-deterministic, unlike random large-area
    # stochastic screening.
    assert np.array_equal(codes, e6.quantize(image, dither="spectral_fan", strength=1.0))


def test_fan_strength_is_monotone_and_zero_is_single_ink():
    image = np.full((e6.HEIGHT, e6.WIDTH, 3), (128, 128, 128), dtype=np.uint8)
    hard = e6.quantize(image, dither="spectral_fan", strength=0.0)
    assert len(np.unique(hard)) == 1
    normal = e6.quantize(image, dither="spectral_fan", strength=1.0)
    soft = e6.quantize(image, dither="spectral_fan", strength=2.0)
    assert float((soft == 1).mean()) > float((normal == 1).mean()) > float((hard == 1).mean())


def test_error_limit_scales_vector_without_rotating_hue():
    err = np.array([[0.8, -0.6, 0.3], [0.01, -0.02, 0.01]], dtype=np.float32)
    limited = e6._limit_error_vector(err)
    assert np.allclose(np.linalg.norm(limited[0]), e6.ERROR_LIMIT_L2)
    assert np.allclose(limited[0] / np.linalg.norm(limited[0]), err[0] / np.linalg.norm(err[0]))
    assert np.array_equal(limited[1], err[1])


def test_new_default_is_the_six_ink_fan_and_old_names_remain_accepted():
    assert e6.DEFAULT_DITHER == "spectral_fan"
    assert "spectral_fan" in e6.SUPPORTED_DITHERS
    for name in ("stucki", "floyd_steinberg", "atkinson", "burkes", "blue_noise"):
        assert name in e6.SUPPORTED_DITHERS
    assert e6.RENDERER_VERSION == 3
    default = e6.quantize(np.full((e6.HEIGHT, e6.WIDTH, 3), 180, dtype=np.uint8))
    explicit = e6.quantize(np.full((e6.HEIGHT, e6.WIDTH, 3), 180, dtype=np.uint8), dither="spectral_fan")
    assert np.array_equal(default, explicit)


def test_lossless_webp_preview_is_pixel_identical_to_the_legacy_png():
    rng = np.random.default_rng(41)
    codes = rng.choice(e6.ALLOWED_CODES_ARR, size=(e6.HEIGHT, e6.WIDTH)).astype(np.uint8)
    codes[10:90, 20:200] = 1
    png = e6.preview_png_from_codes(codes)
    webp = e6.preview_webp_from_codes(codes)
    assert png[:8] == b"\x89PNG\r\n\x1a\n"
    assert webp[:4] == b"RIFF" and webp[8:12] == b"WEBP"
    # Encoding is deterministic, decodes in browsers, and does not alter a
    # single palette pixel (this is a lossless transport replacement).
    assert webp == e6.preview_webp_from_codes(codes)
    decoded_png = np.asarray(Image.open(io.BytesIO(png)).convert("RGB"))
    decoded_webp = np.asarray(Image.open(io.BytesIO(webp)).convert("RGB"))
    expected = e6.rgb_from_codes(codes)
    assert np.array_equal(decoded_png, expected)
    assert np.array_equal(decoded_webp, expected)
