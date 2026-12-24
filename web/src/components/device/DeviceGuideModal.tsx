import { useEffect, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowRight,
  BookOpen,
  Info,
  KeyRound,
  Power,
  QrCode,
  RefreshCw,
  Router,
  ShieldAlert,
  Smartphone,
  Wifi,
  Wrench,
} from 'lucide-react'
import { Button, InlineNotice, Modal } from '../ui'
import { cx } from '../../lib/format'

type GuideTab = 'setup' | 'pair' | 'reprovision' | 'buttons' | 'recovery'

const GUIDE_TABS = [
  { id: 'setup' as const, label: '首次配网', icon: Wifi },
  { id: 'pair' as const, label: '配对', icon: QrCode },
  { id: 'reprovision' as const, label: '重新配网', icon: RefreshCw },
  { id: 'buttons' as const, label: '按键表', icon: KeyRound },
  { id: 'recovery' as const, label: '解绑与排查', icon: Wrench },
]

function KeyChip({ children }: { children: ReactNode }) {
  return (
    <kbd className="mx-0.5 inline-flex items-center rounded-md border border-black/10 bg-white px-1.5 py-0.5 align-baseline font-sans text-[11px] font-semibold text-ink shadow-[0_1px_0_rgba(0,0,0,0.06)]">
      {children}
    </kbd>
  )
}

function StepList({ steps }: { steps: Array<{ title: ReactNode; text: ReactNode }> }) {
  return (
    <ol className="flex flex-col gap-3.5">
      {steps.map((step, index) => (
        <li key={index} className="flex gap-3">
          <span className="tabular flex size-6 shrink-0 items-center justify-center rounded-full bg-primary-soft text-[12px] font-medium text-ink">
            {index + 1}
          </span>
          <div className="min-w-0 flex-1 pt-0.5">
            <p className="text-[13px] leading-5 font-medium text-ink">{step.title}</p>
            <p className="mt-0.5 text-[12px] leading-5 text-muted">{step.text}</p>
          </div>
        </li>
      ))}
    </ol>
  )
}

function KeyCard({
  name,
  location,
  rows,
  highlight,
}: {
  name: string
  location: string
  rows: Array<{ gesture: string; action: ReactNode }>
  highlight?: boolean
}) {
  return (
    <div className={highlight ? 'rounded-[20px] squircle bg-primary-soft/70 p-4' : 'rounded-[20px] squircle bg-canvas p-4'}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-2">
          <KeyChip>{name}</KeyChip>
          <span className="text-[13px] font-medium text-ink">{location}</span>
        </span>
      </div>
      <dl className="mt-3 flex flex-col gap-2">
        {rows.map((row) => (
          <div key={row.gesture} className="grid grid-cols-[3.5rem_minmax(0,1fr)] items-baseline gap-2 text-[12px] leading-5">
            <dt className="text-quiet">{row.gesture}</dt>
            <dd className="text-muted">{row.action}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

/**
 * Clickable operating manual for the paired-device area. The physical-button
 * details mirror the Cloud firmware confirmation/provisioning screens.
 */
export function DeviceGuideModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [tab, setTab] = useState<GuideTab>('setup')

  useEffect(() => {
    if (open) setTab('setup')
  }, [open])

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <BookOpen className="size-5 text-ink" aria-hidden="true" />
          相框操作说明
        </span>
      }
      description="配网、配对、重新联网和实体按键，按步骤操作即可。"
      size="xl"
      footer={
        <Button variant="secondary" onClick={onClose}>
          关闭说明
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="rounded-[20px] squircle bg-canvas p-4">
          <p className="text-[12px] leading-5 text-muted">
            <span className="font-medium text-ink">先认准按键：</span>
            配网只认机身正面的 <KeyChip>KEY</KeyChip> 键（也叫 KEY1）。长按约 1 秒进入确认，20 秒内再长按一次确认；取消请短按侧/背面的{' '}
            <KeyChip>BOOT</KeyChip>。BOOT 不会进入配网，PWR 是电源键。
          </p>
        </div>

        <div
          role="tablist"
          aria-label="操作说明分类"
          className="no-scrollbar grid grid-cols-3 gap-1 rounded-[14px] squircle bg-chip p-1 sm:inline-flex sm:max-w-full sm:items-center"
        >
          {GUIDE_TABS.map((item) => {
            const active = item.id === tab
            const Icon = item.icon
            return (
              <button
                key={item.id}
                id={`guide-tab-${item.id}`}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={`guide-panel-${item.id}`}
                onClick={() => setTab(item.id)}
                className={cx(
                  'inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-[11px] squircle px-2 text-[12px] transition-all duration-200 sm:h-9 sm:px-3.5 sm:text-[13px]',
                  active ? 'bg-surface font-medium text-ink shadow-[0_1px_4px_rgba(23,42,58,0.12)]' : 'text-muted hover:text-ink',
                )}
              >
                <Icon className="hidden size-4 sm:block" aria-hidden="true" />
                {item.label}
              </button>
            )
          })}
        </div>

        {tab === 'setup' ? (
          <div id="guide-panel-setup" role="tabpanel" aria-labelledby="guide-tab-setup" className="flex flex-col gap-4">
            <div>
              <h3 className="text-[16px] leading-6 font-medium text-ink">第一次使用：先配网，再配对</h3>
              <p className="mt-1 text-[12px] leading-5 text-muted">
                「配网」是让相框连上家里的 Wi-Fi；「配对」是把它认领到你的 PhotoPainter 账号。新相框或还没连过 Wi-Fi 的相框按下面做。
              </p>
            </div>
            <StepList
              steps={[
                {
                  title: '开机，看到配网引导页',
                  text: '新相框第一次开机会进入配网引导。如果屏幕已经显示配对码，说明它已经连过网，直接看「配对」。',
                },
                {
                  title: '长按正面 KEY，打开确认页',
                  text: (
                    <>
                      按住机身正面的 <KeyChip>KEY</KeyChip>（KEY1）约 1 秒，直到屏幕出现「开启配网热点？」确认页。
                    </>
                  ),
                },
                {
                  title: '20 秒内再长按一次 KEY 确认',
                  text: (
                    <>
                      再次长按 <KeyChip>KEY</KeyChip> 约 1 秒确认。屏幕随后显示 Wi-Fi 二维码、热点名和随机密码。短按{' '}
                      <KeyChip>BOOT</KeyChip> 可取消；超过 20 秒未确认会自动取消。
                    </>
                  ),
                },
                {
                  title: '手机扫码连接相框热点',
                  text: (
                    <>
                      用手机相机扫描屏幕上的 Wi-Fi 二维码，加入 <code className="rounded bg-canvas px-1 py-0.5 text-[11px]">PhotoPainter-XXXX</code>{' '}
                      临时热点；扫不了就手动输入屏幕上的热点名和密码。热点密码是随机生成的，不是固定密码。
                    </>
                  ),
                },
                {
                  title: '在手机浏览器完成配网',
                  text: (
                    <>
                      连接热点后打开 <code className="rounded bg-canvas px-1 py-0.5 text-[11px]">http://192.168.4.1</code>
                      （没有自动弹出就手动输入）。选择家里的 Wi-Fi，填写密码和云端服务器地址，保存。相框会自动重启。
                    </>
                  ),
                },
                {
                  title: '连上 Wi-Fi 后，去配对',
                  text: '重启后屏幕会显示 6 位配对码和二维码。继续看「配对」标签页，用手机扫码或输入配对码。',
                },
              ]}
            />
            <InlineNotice tone="warn" title="只支持 2.4 GHz Wi-Fi">
              5 GHz Wi-Fi 搜不到也连不上，请选择 2.4 GHz 的网络名称。配网热点最长开放约 10 分钟，设置成功或超时后会自动关闭。
            </InlineNotice>
          </div>
        ) : null}

        {tab === 'pair' ? (
          <div id="guide-panel-pair" role="tabpanel" aria-labelledby="guide-tab-pair" className="flex flex-col gap-4">
            <div>
              <h3 className="text-[16px] leading-6 font-medium text-ink">把相框认领到你的账号</h3>
              <p className="mt-1 text-[12px] leading-5 text-muted">相框连上 Wi-Fi 后，屏幕会显示「用手机扫码绑定这台相框」、二维码和 6 位数字配对码。</p>
            </div>
            <StepList
              steps={[
                {
                  title: '确认屏幕上的配对码',
                  text: '屏幕右侧显示 6 位配对码，左侧是二维码。配对码有时效，请保持相框屏幕点亮。',
                },
                {
                  title: '手机扫码，或手动输入配对码',
                  text: (
                    <>
                      用手机相机扫屏幕上的二维码；也可以打开本网站的「设备 → 配对设备」，输入屏幕上的 6 位配对码。
                    </>
                  ),
                },
                {
                  title: '核对相框，确认认领',
                  text: '核对型号和硬件 ID，确认认领并给相框起个名字。一台相框同一时间只能属于一个账号。',
                },
                {
                  title: '等相框下一次唤醒同步',
                  text: '认领后，相框下一次联网同步时会完成绑定。电池供电的相框在睡眠中不会立刻联网，稍等它醒来，设备列表状态就会更新。',
                },
              ]}
            />
            <InlineNotice tone="info" title="配对码 10 分钟内有效">
              过期后相框会自动刷新新的配对码，用新码重试即可。如果提示「已被其他账号绑定」，需要原账号所有者在「设备详情 → 硬件与维护 → 维护命令」里点击「解绑此相框」。
            </InlineNotice>
            <Link
              to="/pair"
              onClick={onClose}
              className="inline-flex h-10 w-fit items-center gap-1.5 rounded-full bg-primary px-4 text-[13px] font-medium text-black transition-colors hover:bg-primary-deep"
            >
              打开配对设备页
              <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </div>
        ) : null}

        {tab === 'reprovision' ? (
          <div id="guide-panel-reprovision" role="tabpanel" aria-labelledby="guide-tab-reprovision" className="flex flex-col gap-4">
            <div>
              <h3 className="text-[16px] leading-6 font-medium text-ink">换了 Wi-Fi 或密码，重新联网</h3>
              <p className="mt-1 text-[12px] leading-5 text-muted">已经配对过的相框，同样在相框上操作，不需要在网页里找配网按钮。</p>
            </div>
            <StepList
              steps={[
                {
                  title: '在相框正常开机时，长按正面 KEY',
                  text: (
                    <>
                      按住机身正面的 <KeyChip>KEY</KeyChip>（KEY1）约 1 秒，直到屏幕出现「开启配网热点？」确认页。
                    </>
                  ),
                },
                {
                  title: '20 秒内再次长按 KEY 确认',
                  text: (
                    <>
                      再次长按 <KeyChip>KEY</KeyChip> 约 1 秒。短按 <KeyChip>BOOT</KeyChip> 可取消，超时会自动取消。
                    </>
                  ),
                },
                {
                  title: '手机连接临时热点，打开配网页',
                  text: (
                    <>
                      用手机相机扫屏幕上的 Wi-Fi 二维码，或手动连接 <code className="rounded bg-canvas px-1 py-0.5 text-[11px]">PhotoPainter-XXXX</code>
                      ；然后打开 <code className="rounded bg-canvas px-1 py-0.5 text-[11px]">http://192.168.4.1</code>。
                    </>
                  ),
                },
                {
                  title: '填写新的 Wi-Fi，保存',
                  text: '选择 2.4 GHz Wi-Fi、输入新密码和云端地址，保存后相框重启并重新连接。',
                },
              ]}
            />
            <InlineNotice tone="info" title="重新配网不会解除账号配对">
              已配对相框重新配网只更新 Wi-Fi 和服务器地址，保留设备令牌，一般不需要重新扫码配对。如果想换绑账号，请看「解绑与排查」。
            </InlineNotice>
            <p className="text-[12px] leading-5 text-muted">
              热点页面上也可以长按 <KeyChip>KEY</KeyChip> 3 秒取消配网并重启；临时热点最长开放约 10 分钟。
            </p>
          </div>
        ) : null}

        {tab === 'buttons' ? (
          <div id="guide-panel-buttons" role="tabpanel" aria-labelledby="guide-tab-buttons" className="flex flex-col gap-4">
            <div>
              <h3 className="text-[16px] leading-6 font-medium text-ink">实体按键一览</h3>
              <p className="mt-1 text-[12px] leading-5 text-muted">先看按键上的丝印字母，再决定按哪个。配网认准正面 KEY，不要长按 BOOT。</p>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <KeyCard
                name="KEY"
                location="机身正面快捷键（KEY / KEY1）"
                highlight
                rows={[
                  { gesture: '短按', action: '下一张照片（默认）' },
                  { gesture: '双击', action: '播放语音（默认）' },
                  { gesture: '长按', action: '进入配网确认（固定，不能改）' },
                ]}
              />
              <KeyCard
                name="BOOT"
                location="机身侧/背面按键"
                rows={[
                  { gesture: '短按', action: '立即同步（默认）；在配网确认页：取消' },
                  { gesture: '双击', action: '显示电量（默认）' },
                  { gesture: '长按', action: '不会进入配网' },
                ]}
              />
            </div>
            <div className="rounded-[20px] squircle bg-canvas p-4">
              <div className="flex items-start gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-surface text-muted shadow-soft">
                  <Power className="size-4" aria-hidden="true" />
                </span>
                <div>
                  <p className="text-[13px] font-medium text-ink">
                    <KeyChip>PWR</KeyChip> 电源键
                  </p>
                  <p className="mt-1 text-[12px] leading-5 text-muted">电源键，不参与配网、配对或取消确认；配网时不要按它。</p>
                </div>
              </div>
            </div>
            <div className="rounded-[20px] squircle border border-chip bg-surface p-4">
              <p className="flex items-start gap-2 text-[12px] leading-5 text-muted">
                <Info className="mt-0.5 size-4 shrink-0 text-icon" aria-hidden="true" />
                <span>
                  短按和双击的日常动作可以在「设备详情 → 硬件与维护 → 按键与缓存」里调整，上表是默认值。无论怎么改，<strong className="font-medium text-ink">KEY 长按始终固定为进入配网</strong>
                  ，BOOT 长按不会进入配网；确认页和热点页上的取消动作也不受自定义影响。
                </span>
              </p>
            </div>
          </div>
        ) : null}

        {tab === 'recovery' ? (
          <div id="guide-panel-recovery" role="tabpanel" aria-labelledby="guide-tab-recovery" className="flex flex-col gap-4">
            <div>
              <h3 className="text-[16px] leading-6 font-medium text-ink">解绑、换账号与常见问题</h3>
              <p className="mt-1 text-[12px] leading-5 text-muted">相框本身没有一键恢复出厂或配网复位键，下面是最稳妥的处理方式。</p>
            </div>
            <div className="flex flex-col gap-3">
              <div className="rounded-[20px] squircle bg-canvas p-4">
                <p className="flex items-center gap-2 text-[13px] font-medium text-ink">
                  <ShieldAlert className="size-4 text-icon" aria-hidden="true" />
                  解绑相框 / 换账号
                </p>
                <p className="mt-1.5 text-[12px] leading-5 text-muted">
                  由原账号所有者打开该相框的「设备详情」，在「硬件与维护 → 维护命令」里点击底部的「解绑此相框」。解绑后设备令牌会失效，需要重新配对；如果 Wi-Fi
                  也变了，再按「重新配网」操作。解绑不可撤销。
                </p>
              </div>
              <div className="rounded-[20px] squircle bg-canvas p-4">
                <p className="flex items-center gap-2 text-[13px] font-medium text-ink">
                  <Smartphone className="size-4 text-icon" aria-hidden="true" />
                  找不到热点或配网页？
                </p>
                <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[12px] leading-5 text-muted">
                  <li>确认长按的是机身正面的 KEY（KEY1），约 1 秒；不是 BOOT，也不是 PWR。</li>
                  <li>确认第二次长按在 20 秒内完成，屏幕要出现 Wi-Fi 二维码才算进入配网。</li>
                  <li>家里的 Wi-Fi 必须是 2.4 GHz；手机先连接 PhotoPainter-XXXX 热点，再打开 http://192.168.4.1。</li>
                  <li>热点或配对码超过约 10 分钟会失效，回到第一步重新长按 KEY 即可。</li>
                </ul>
              </div>
              <div className="rounded-[20px] squircle bg-canvas p-4">
                <p className="flex items-center gap-2 text-[13px] font-medium text-ink">
                  <Router className="size-4 text-icon" aria-hidden="true" />
                  网页里看不到在线状态？
                </p>
                <p className="mt-1.5 text-[12px] leading-5 text-muted">
                  电池供电的相框会休眠，只有醒来同步时才联网。刚配对或刚改完配网时，等它下一次唤醒同步，状态就会更新；USB
                  供电时通常会更及时。屏幕上的配对码/热点页需要保持点亮，长时间无操作会超时。
                </p>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
