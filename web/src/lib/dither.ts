/** Rendering algorithms offered by the API. Keep in sync with e6.SUPPORTED_DITHERS. */
export const DEFAULT_DITHER = 'spectral_fan'

export interface DitherOption {
  id: string
  label: string
  short: string
  hint: string
}

export const DITHER_OPTIONS: DitherOption[] = [
  {
    id: 'spectral_fan',
    label: '六色保彩 · 细粒',
    short: '六色保彩',
    hint: '四种墨色按凸包扇面混合，以有序阈值处理细颗粒；中性灰不偏黄绿，默认推荐。',
  },
  {
    id: 'floyd_steinberg',
    label: 'Floyd–Steinberg',
    short: 'Floyd–Steinberg',
    hint: '保留更多连续层次，适合想要柔和过渡和经典颗粒感的照片。',
  },
  {
    id: 'stucki',
    label: 'Stucki',
    short: 'Stucki',
    hint: '覆盖更宽的误差扩散核，细节丰富，但某些高饱和区域容易出现方向纹。',
  },
  {
    id: 'atkinson',
    label: 'Atkinson',
    short: 'Atkinson',
    hint: '有意的反差与较少中间调，适合想要复古版画颗粒的题材。',
  },
  {
    id: 'burkes',
    label: 'Burkes',
    short: 'Burkes',
    hint: '介于 Stucki 与 Floyd–Steinberg 之间的扩散范围，轮廓更利落。',
  },
  {
    id: 'blue_noise',
    label: '双色有序',
    short: '双色有序',
    hint: '两种墨色之间按有序阈值混点，适合平面插画与海报；细纹并非随机噪点。',
  },
]

export function isDitherId(value: unknown): value is string {
  return typeof value === 'string' && DITHER_OPTIONS.some((option) => option.id === value)
}

export function ditherLabel(id: string): string {
  return DITHER_OPTIONS.find((option) => option.id === id)?.short || id
}
