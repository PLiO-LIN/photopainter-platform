import { cx } from './format'

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'link' | 'danger' | 'soft'
export type ButtonSize = 'sm' | 'md' | 'lg' | 'icon' | 'icon-sm'

const base =
  'inline-flex items-center justify-center gap-2 rounded-full font-medium transition-[background-color,color,box-shadow,transform,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] select-none disabled:opacity-45 disabled:pointer-events-none active:scale-[0.97] whitespace-nowrap'

const variants: Record<ButtonVariant, string> = {
  primary: 'bg-primary text-black hover:bg-primary-deep shadow-[0_1px_2px_rgba(23,42,58,0.08),0_6px_16px_-8px_rgba(57,147,214,0.45)] hover:shadow-[0_2px_6px_rgba(23,42,58,0.1),0_10px_22px_-10px_rgba(57,147,214,0.6)]',
  secondary: 'bg-chip text-black hover:bg-chip-strong',
  ghost: 'bg-transparent text-ink hover:bg-chip',
  link: 'bg-transparent text-link hover:bg-[#eaf2fd] px-2',
  danger: 'bg-danger-soft text-danger hover:bg-[#f6dcd7]',
  soft: 'bg-white text-ink shadow-soft hover:shadow-float',
}

const sizes: Record<ButtonSize, string> = {
  sm: 'h-9 px-3.5 text-[13px]',
  md: 'h-11 px-5 text-[14px]',
  lg: 'h-12 px-6 text-[15px]',
  icon: 'h-10 w-10 max-md:h-11 max-md:w-11 p-0',
  'icon-sm': 'h-8 w-8 p-0',
}

export function buttonClass(opts: { variant?: ButtonVariant; size?: ButtonSize; className?: string } = {}): string {
  const { variant = 'secondary', size = 'md', className } = opts
  return cx(base, variants[variant], sizes[size], className)
}

export const inputClass =
  'w-full h-11 rounded-[14px] squircle bg-chip px-3.5 text-[15px] text-ink placeholder:text-quiet transition-[background-color,box-shadow] duration-200 outline-none focus:bg-surface focus:shadow-[0_0_0_2px_rgba(157,210,255,0.9),0_8px_22px_-10px_rgba(23,42,58,0.18)] disabled:opacity-50'

export const textareaClass =
  'w-full rounded-[16px] squircle bg-chip px-3.5 py-3 text-[15px] leading-6 text-ink placeholder:text-quiet transition-[background-color,box-shadow] duration-200 outline-none focus:bg-surface focus:shadow-[0_0_0_2px_rgba(157,210,255,0.9),0_8px_22px_-10px_rgba(23,42,58,0.18)] resize-none disabled:opacity-50'

export const selectClass =
  'w-full h-11 appearance-none rounded-[14px] squircle bg-chip pl-3.5 pr-9 text-[15px] text-ink outline-none cursor-pointer transition-[background-color,box-shadow] duration-200 focus:bg-surface focus:shadow-[0_0_0_2px_rgba(157,210,255,0.9),0_8px_22px_-10px_rgba(23,42,58,0.18)] disabled:opacity-50'

export const cardClass = 'rounded-card squircle bg-surface shadow-soft'
export const cardLargeClass = 'rounded-card-lg squircle bg-surface shadow-soft'
