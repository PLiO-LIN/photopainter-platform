"""The album wall uses small, uncropped WebP derivatives with a bounded cache."""
from __future__ import annotations

import io

import pytest
from PIL import Image, ImageDraw

from app.services import gallery_images


def _preview(width: int, height: int) -> bytes:
    image = Image.new("RGB", (width, height), "#e9dfcc")
    draw = ImageDraw.Draw(image)
    draw.rectangle((width // 4, height // 5, width * 3 // 4, height * 4 // 5), fill="#416b66")
    draw.line((0, height - 1, width - 1, 0), fill="#bb5533", width=max(3, width // 25))
    output = io.BytesIO()
    image.save(output, "JPEG", quality=88)
    return output.getvalue()


@pytest.mark.parametrize(
    ("source_size", "expected_size"),
    [
        ((1600, 1000), (960, 600)),   # wide
        ((1200, 1800), (640, 960)),   # tall
        ((1500, 1500), (960, 960)),   # square
        ((320, 240), (320, 240)),     # never upscale small originals
    ],
)
def test_gallery_variant_preserves_ratio_and_limits_edge(source_size, expected_size):
    source = _preview(*source_size)
    result = gallery_images.render_gallery_variant(source)
    with Image.open(io.BytesIO(result)) as image:
        assert image.format == "WEBP"
        assert image.size == expected_size
        assert abs(image.width / image.height - source_size[0] / source_size[1]) < 0.005
    assert len(result) < len(source) or source_size == (320, 240)


def test_gallery_variant_cache_hits_and_invalidation(monkeypatch):
    gallery_images.clear_gallery_cache()
    raw = _preview(1600, 1000)
    loads = []

    def loader():
        loads.append(1)
        return raw

    first = gallery_images.get_gallery_variant("preview-1", "sha-1", loader)
    assert gallery_images.get_gallery_variant("preview-1", "sha-1", loader) == first
    assert len(loads) == 1
    gallery_images.get_gallery_variant("preview-1", "sha-2", loader)
    assert len(loads) == 2
    gallery_images.get_gallery_variant("preview-2", "sha-1", loader)
    assert len(loads) == 3

    # A byte budget evicts the least recently used derivative, never growing without bound.
    gallery_images.clear_gallery_cache()
    monkeypatch.setattr(gallery_images, "GALLERY_CACHE_MAX_BYTES", len(first) + 1)
    gallery_images.get_gallery_variant("a", "1", loader)
    gallery_images.get_gallery_variant("b", "2", loader)
    gallery_images.get_gallery_variant("a", "1", loader)
    assert len(loads) == 6
    gallery_images.clear_gallery_cache()
