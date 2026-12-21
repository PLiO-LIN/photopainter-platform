import { useState, type InputHTMLAttributes } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { cx } from '../lib/format'
import { inputClass } from '../lib/style'

interface Props extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  showLabel?: string
  hideLabel?: string
}

/** Pill password input with an accessible visibility toggle. */
export function PasswordInput({ className, showLabel = '显示密码', hideLabel = '隐藏密码', ...rest }: Props) {
  const [visible, setVisible] = useState(false)
  return (
    <div className="relative">
      <input {...rest} type={visible ? 'text' : 'password'} className={cx(inputClass, 'pr-12', className)} />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? hideLabel : showLabel}
        title={visible ? hideLabel : showLabel}
        className="absolute top-1/2 right-1 flex size-9 -translate-y-1/2 items-center justify-center rounded-full text-icon transition-colors hover:bg-white/70 hover:text-ink"
      >
        {visible ? <EyeOff className="size-[18px]" aria-hidden="true" /> : <Eye className="size-[18px]" aria-hidden="true" />}
      </button>
    </div>
  )
}
