import type { ReactNode } from 'react'
import { Logo } from './Logo'
import { DeviceFrame } from './device/DeviceFrame'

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
        <section className="flex flex-1 flex-col justify-between gap-10 lg:min-h-[600px]">
          <div className="flex items-center justify-between">
            <Logo />
            <span className="rounded-full bg-surface px-3 py-1.5 text-[12px] text-quiet shadow-soft lg:hidden">800×480 六色墨水屏</span>
          </div>

          <div className="hidden lg:my-auto lg:block lg:py-4">
            <h1 className="text-[42px] leading-[1.2] font-[320] tracking-[-0.02em] text-ink xl:text-[48px]">
              把喜欢的瞬间，
              <br />
              留在看得见的相框里。
            </h1>
            <p className="mt-5 max-w-[40ch] text-[16px] leading-7 text-muted text-pretty">
              上传照片与语音，在云端完成六色 E6 反射校准渲染，安静同步到书桌与客厅里的电子纸画框。
            </p>

            {/* Serene miniature physical frame specimen */}
            <div className="gallery-pedestal mt-8 max-w-[340px] rounded-[24px] squircle p-5 shadow-soft">
              <DeviceFrame alt="PhotoPainter 六色电子纸画框示意" orientation={0}>
                <svg viewBox="0 0 800 480" className="h-full w-full" aria-hidden="true">
                  <rect width="800" height="480" fill="#f3efe6" />
                  <circle cx="578" cy="146" r="68" fill="#e8c53a" />
                  <path d="M 0 338 Q 210 250 430 318 T 800 288 L 800 480 L 0 480 Z" fill="#2e5a8d" />
                  <path d="M 0 388 Q 240 314 500 374 T 800 342 L 800 480 L 0 480 Z" fill="#377753" />
                  <circle cx="230" cy="364" r="18" fill="#ae392d" />
                  <rect x="44" y="42" width="76" height="8" rx="4" fill="#1d1d1b" opacity="0.72" />
                  <rect x="44" y="62" width="44" height="6" rx="3" fill="#1d1d1b" opacity="0.32" />
                </svg>
              </DeviceFrame>
            </div>

            <div className="mt-8">
              <p className="mb-2.5 text-[12px] text-quiet">Spectra 6 · 六色电子纸颜料</p>
              <div className="flex items-center gap-2.5">
                {PALETTE.map((c) => (
                  <span key={c.name} className="group/dot relative flex flex-col items-center">
                    <span
                      title={`${c.name} ${c.hex}`}
                      className="size-8 rounded-full shadow-[0_3px_10px_-3px_rgba(23,42,58,0.28)] ring-1 ring-black/10 transition-transform duration-250 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover/dot:scale-115"
                      style={{ backgroundColor: c.hex }}
                    />
                  </span>
                ))}
                <span className="ml-2 text-[12px] leading-5 text-quiet">
                  六色反射校准
                  <br />
                  柔和不刺眼的纸感显色
                </span>
              </div>
            </div>
          </div>

          <div className="mt-6 hidden text-[12px] text-quiet lg:block">自托管 · 你的照片只属于你</div>
        </section>

        <section className="flex flex-1 items-center justify-center lg:max-w-[460px] lg:flex-none">
          <div className="w-full rounded-[32px] squircle bg-surface p-6 shadow-lift sm:p-8 md:p-9 animate-pop">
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
