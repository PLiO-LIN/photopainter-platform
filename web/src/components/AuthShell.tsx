import type { ReactNode } from 'react'
import { Aperture, Sparkles, Upload, Frame } from 'lucide-react'
import { Logo } from './Logo'

const PALETTE = [
  { name: '墨黑', hex: '#1d1d1b' },
  { name: '纸白', hex: '#f2eee4' },
  { name: '明黄', hex: '#e8c53a' },
  { name: '朱红', hex: '#ae392d' },
  { name: '雾蓝', hex: '#2e5a8d' },
  { name: '松绿', hex: '#377753' },
]

/** Shared frame for /login, /setup and /register: warm canvas, soft glow, one white card. */
export function AuthShell({
  title,
  subtitle,
  children,
  footer,
}: {
  title: ReactNode
  subtitle?: ReactNode
  children: ReactNode
  footer?: ReactNode
}) {
  return (
    <div className="relative min-h-dvh overflow-hidden bg-canvas">
      <div className="glow pointer-events-none absolute top-[14%] -right-[10%] h-[560px] w-[760px] opacity-70" aria-hidden="true" />
      <div className="glow-soft pointer-events-none absolute -bottom-40 -left-32 h-[520px] w-[620px] opacity-60" aria-hidden="true" />

      <div className="relative mx-auto flex min-h-dvh w-full max-w-[1240px] flex-col px-5 py-6 md:px-8 lg:flex-row lg:items-center lg:gap-16 lg:px-12 lg:py-10">
        <section className="flex flex-1 flex-col justify-between lg:min-h-[600px]">
          <div className="flex items-center justify-between">
            <Logo />
            <span className="rounded-full bg-surface px-3 py-1.5 text-[12px] text-quiet shadow-soft lg:hidden">800×480 六色墨水屏</span>
          </div>

          <div className="hidden lg:block">
            <p className="mb-5 inline-flex items-center gap-2 rounded-full bg-surface/80 px-3.5 py-1.5 text-[12px] font-medium text-muted shadow-soft backdrop-blur">
              <Sparkles className="size-3.5 text-link" aria-hidden="true" />
              为 PhotoPainter 六色墨水屏打造的云端相框
            </p>
            <h1 className="max-w-[13ch] text-[44px] leading-[1.14] font-[320] tracking-[-0.025em] text-ink text-balance xl:text-[52px]">
              把喜欢的瞬间，留在看得见的相框里。
            </h1>
            <p className="mt-5 max-w-[42ch] text-[16px] leading-7 text-muted text-pretty">
              上传照片与语音，在服务端完成六色 E6 渲染，再同步到客厅里那台安静发光的墨水屏。
            </p>

            <div className="mt-8 flex flex-wrap gap-2">
              {[
                { icon: Upload, text: '原图与故事' },
                { icon: Aperture, text: '12 款 E6 模板' },
                { icon: Frame, text: '设备数字孪生' },
              ].map((item) => (
                <span key={item.text} className="inline-flex items-center gap-2 rounded-full bg-surface px-4 py-2 text-[13px] text-muted shadow-soft">
                  <item.icon className="size-4 text-ink" aria-hidden="true" />
                  {item.text}
                </span>
              ))}
            </div>

            <div className="mt-10">
              <p className="mb-2.5 text-[11px] font-medium tracking-[0.1em] text-quiet">SIX COLOURS · E6R1</p>
              <div className="flex items-center gap-2.5">
                {PALETTE.map((c) => (
                  <span
                    key={c.name}
                    title={`${c.name} ${c.hex}`}
                    className="size-9 rounded-full shadow-[0_3px_10px_-3px_rgba(23,42,58,0.35)] ring-2 ring-white transition-transform duration-300 hover:-translate-y-1"
                    style={{ backgroundColor: c.hex }}
                  />
                ))}
                <span className="ml-2 text-[12px] leading-5 text-quiet">
                  六色反射校准
                  <br />
                  不是冰冷的 RGB
                </span>
              </div>
            </div>
          </div>

          <div className="mt-6 hidden text-[12px] text-quiet lg:block">自托管 · 你的照片只属于你</div>
        </section>

        <section className="flex flex-1 items-center justify-center lg:max-w-[460px] lg:flex-none">
          <div className="w-full rounded-[36px] bg-surface p-6 shadow-soft sm:p-8 md:p-9">
            <div className="mb-6">
              <h2 className="text-[26px] leading-9 font-[380] tracking-[-0.015em] text-ink">{title}</h2>
              {subtitle ? <p className="mt-2 text-[14px] leading-6 text-muted text-pretty">{subtitle}</p> : null}
            </div>
            {children}
            {footer ? <div className="mt-6 text-center text-[13px] leading-5 text-quiet">{footer}</div> : null}
          </div>
        </section>
      </div>
    </div>
  )
}

export default AuthShell
