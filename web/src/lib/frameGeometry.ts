/**
 * Measured PhotoPainter gift frame (unit: mm).
 *
 * Outer wood frame: 214 x 154 (31 deep)
 * Paper mat opening: 174 x 114 (20 mm wood border on every side)
 * Active 6-colour display: 160 x 96 (7 mm mat left/right, 9 mm mat top/bottom)
 *
 * A portrait mount is the same physical frame rotated 90 degrees, so the
 * measurements swap instead of being stretched into a generic 4:5 card.
 */
export const FRAME_MM = {
  outerWidth: 214,
  outerHeight: 154,
  matWidth: 174,
  matHeight: 114,
  screenWidth: 160,
  screenHeight: 96,
} as const

export interface FrameInsets {
  left: string
  right: string
  top: string
  bottom: string
}

function pct(part: number, total: number): string {
  return `${((part / total) * 100).toFixed(4)}%`
}

function equalInsets(horizontal: string, vertical: string): FrameInsets {
  return { left: horizontal, right: horizontal, top: vertical, bottom: vertical }
}

export function frameOuterAspect(portrait: boolean): string {
  return portrait ? '154 / 214' : '214 / 154'
}

export function screenAspect(portrait: boolean): string {
  return portrait ? '3 / 5' : '5 / 3'
}

/** Offset from the outer frame to the paper-mat opening. */
export function frameMatInsets(portrait: boolean): FrameInsets {
  if (portrait) {
    return equalInsets(pct(20, FRAME_MM.outerHeight), pct(20, FRAME_MM.outerWidth))
  }
  return equalInsets(pct(20, FRAME_MM.outerWidth), pct(20, FRAME_MM.outerHeight))
}

/** Offset from the paper-mat opening to the active display. */
export function screenInsetsInMat(portrait: boolean): FrameInsets {
  if (portrait) {
    return equalInsets(pct(9, FRAME_MM.matHeight), pct(7, FRAME_MM.matWidth))
  }
  return equalInsets(pct(7, FRAME_MM.matWidth), pct(9, FRAME_MM.matHeight))
}
