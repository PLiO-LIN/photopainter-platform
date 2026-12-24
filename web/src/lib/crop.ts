import type { PhotoPresetCrop } from './types'

export type CropRotation = 0 | 90 | 180 | 270

export const FULL_CROP: PhotoPresetCrop = { x: 0, y: 0, w: 1, h: 1 }

export function normalizeCropRect(value: unknown): PhotoPresetCrop | null {
  if (!value || typeof value !== 'object') return null
  const { x, y, w, h } = value as Record<string, unknown>
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof w !== 'number' ||
    typeof h !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h)
  ) {
    return null
  }
  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1.0001 || y + h > 1.0001) return null
  return { x, y, w, h }
}

export function isFullCrop(rect: PhotoPresetCrop | null | undefined): boolean {
  return !!rect && rect.x <= 0.000001 && rect.y <= 0.000001 && rect.w >= 0.999999 && rect.h >= 0.999999
}

/** Dimensions of the image as shown after the editor's clockwise rotation. */
export function displaySizeForRotation(width: number, height: number, rotate: CropRotation): { width: number; height: number } {
  const w = Math.max(1, width || 1)
  const h = Math.max(1, height || 1)
  return rotate === 90 || rotate === 270 ? { width: h, height: w } : { width: w, height: h }
}

/**
 * Convert a normalized crop rectangle from source-image coordinates to the
 * rotated/flipped display orientation. Rotation/flip are editor-only previews:
 * the backend crops the original first, then applies rotate and flip.
 */
export function sourceCropToDisplayRect(
  crop: PhotoPresetCrop,
  rotate: CropRotation,
  flipH: boolean,
  flipV: boolean,
): PhotoPresetCrop {
  let minU = Infinity
  let maxU = -Infinity
  let minV = Infinity
  let maxV = -Infinity
  for (const sx of [crop.x, crop.x + crop.w]) {
    for (const sy of [crop.y, crop.y + crop.h]) {
      let rx: number
      let ry: number
      if (rotate === 90) {
        rx = 1 - sy
        ry = sx
      } else if (rotate === 180) {
        rx = 1 - sx
        ry = 1 - sy
      } else if (rotate === 270) {
        rx = sy
        ry = 1 - sx
      } else {
        rx = sx
        ry = sy
      }
      if (flipH) rx = 1 - rx
      if (flipV) ry = 1 - ry
      minU = Math.min(minU, rx)
      maxU = Math.max(maxU, rx)
      minV = Math.min(minV, ry)
      maxV = Math.max(maxV, ry)
    }
  }
  return { x: minU, y: minV, w: maxU - minU, h: maxV - minV }
}

/** Inverse of sourceCropToDisplayRect: display selection -> original-image crop. */
export function displayRectToSourceCrop(
  rect: PhotoPresetCrop,
  rotate: CropRotation,
  flipH: boolean,
  flipV: boolean,
): PhotoPresetCrop {
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const du of [rect.x, rect.x + rect.w]) {
    for (const dv of [rect.y, rect.y + rect.h]) {
      let u = du
      let v = dv
      if (flipH) u = 1 - u
      if (flipV) v = 1 - v
      let sx: number
      let sy: number
      if (rotate === 90) {
        sx = v
        sy = 1 - u
      } else if (rotate === 180) {
        sx = 1 - u
        sy = 1 - v
      } else if (rotate === 270) {
        sx = 1 - v
        sy = u
      } else {
        sx = u
        sy = v
      }
      minX = Math.min(minX, sx)
      maxX = Math.max(maxX, sx)
      minY = Math.min(minY, sy)
      maxY = Math.max(maxY, sy)
    }
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

/** Round to the backend's six-decimal representation without leaving the bounds. */
export function quantizeCropRect(rect: PhotoPresetCrop): PhotoPresetCrop {
  const w = Math.min(1, Math.max(0, Number(rect.w.toFixed(6))))
  const h = Math.min(1, Math.max(0, Number(rect.h.toFixed(6))))
  const x = Math.min(1 - w, Math.max(0, Number(rect.x.toFixed(6))))
  const y = Math.min(1 - h, Math.max(0, Number(rect.y.toFixed(6))))
  return {
    x: Math.max(0, Number(x.toFixed(6))),
    y: Math.max(0, Number(y.toFixed(6))),
    w: Math.max(0, Number(w.toFixed(6))),
    h: Math.max(0, Number(h.toFixed(6))),
  }
}
