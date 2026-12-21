import { useMemo, useState, type FormEvent } from 'react'
import { Bot, Image as ImageIcon, MessageCircle, Pencil, PlugZap, Plus, RefreshCw, Sparkles, Trash2, Volume2, Wrench } from 'lucide-react'
import { Badge, Button, ErrorState, Field, InlineNotice, Input, Modal, SectionHeader, Select, ToggleRow } from '../ui'
import { useConfirm } from '../../context/ConfirmContext'
import { useToast } from '../../context/ToastContext'
import { api, errorMessage } from '../../lib/api'
import { fmtDateTime } from '../../lib/format'
import { useAsync } from '../../lib/hooks'

interface Integration {
  id: string
  kind: 'llm' | 'vlm' | 'image' | 'tts' | string
  provider: string
  name: string
  base_url: string
  model: string
  config: Record<string, unknown>
  enabled: boolean
  is_default: boolean
  has_secret: boolean
  secret_masked: Record<string, string>
  configured: boolean
  created_at: string
  updated_at: string
}
interface TestResult {
  ok?: boolean
  configured?: boolean
  message?: string
  code?: string
  [key: string]: unknown
}

const KIND_META: Record<string, { label: string; icon: typeof Bot; hint: string }> = {
  llm: { label: '对话模型 LLM', icon: MessageCircle, hint: '用于 AI 对话助手；需要 Base URL、模型名与 API Key。' },
  vlm: { label: '视觉理解 VLM', icon: Bot, hint: '可选：用于理解照片画面。' },
  image: { label: '图像生成', icon: ImageIcon, hint: '用于生成工坊；需要 Base URL 与 API Key。' },
  tts: { label: '语音合成 TTS', icon: Volume2, hint: '用于文字转语音；需要 Base URL 与 API Key。' },
}

const EMPTY_FORM = {
  kind: 'llm',
  provider: 'openai_compatible',
  name: '',
  baseUrl: '',
  model: '',
  apiKey: '',
  enabled: true,
  isDefault: false,
}

export function AdminIntegrations() {
  const toast = useToast()
  const confirm = useConfirm()
  const q = useAsync((signal) => api.get<{ items: Integration[] }>('/admin/integrations', { signal }), 'admin-integrations')
  const integrations = useMemo(() => q.data?.items ?? [], [q.data])
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<Integration | null>(null)
  const [form, setForm] = useState(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({})
  const [disablingId, setDisablingId] = useState<string | null>(null)

  function openCreate(kind = 'llm') {
    setEditing(null)
    setForm({ ...EMPTY_FORM, kind })
    setFormError(null)
    setModalOpen(true)
  }
  function openEdit(i: Integration) {
    setEditing(i)
    setForm({
      kind: i.kind,
      provider: i.provider || 'openai_compatible',
      name: i.name,
      baseUrl: i.base_url,
      model: i.model || '',
      apiKey: '',
      enabled: i.enabled,
      isDefault: i.is_default,
    })
    setFormError(null)
    setModalOpen(true)
  }

  async function save(e: FormEvent) {
    e.preventDefault()
    if (saving) return
    const name = form.name.trim()
    const baseUrl = form.baseUrl.trim()
    const model = form.model.trim()
    if (!name) {
      setFormError('请填写集成名称，例如「主对话模型」。')
      return
    }
    if (!/^https?:\/\//i.test(baseUrl)) {
      setFormError('Base URL 必须以 https:// 或 http:// 开头。')
      return
    }
    if ((form.kind === 'llm' || form.kind === 'vlm') && !model) {
      setFormError('对话模型需要填写模型名（model）。')
      return
    }
    setSaving(true)
    setFormError(null)
    try {
      if (editing) {
        const payload: Record<string, unknown> = {
          name,
          base_url: baseUrl,
          model,
          enabled: form.enabled,
          is_default: form.isDefault,
        }
        if (form.apiKey.trim()) payload.api_key = form.apiKey.trim()
        await api.patch<Integration>(`/admin/integrations/${editing.id}`, payload)
        toast.success('集成已更新', form.apiKey.trim() ? '新 API Key 已加密保存；页面不会再显示明文。' : '已保存修改（API Key 保持不变）。')
      } else {
        const payload: Record<string, unknown> = {
          kind: form.kind,
          provider: form.provider,
          name,
          base_url: baseUrl,
          model,
          enabled: form.enabled,
          is_default: form.isDefault,
        }
        if (form.apiKey.trim()) payload.api_key = form.apiKey.trim()
        await api.post<Integration>('/admin/integrations', payload)
        toast.success('集成已添加', form.isDefault ? '已设为该类型的默认 Provider；配置状态以服务端检测为准。' : '集成已保存；设为默认后 AI 页面才会使用它。')
      }
      setModalOpen(false)
      q.reload()
    } catch (err) {
      setFormError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function test(i: Integration) {
    if (testingId) return
    setTestingId(i.id)
    try {
      const res = await api.post<TestResult>(`/admin/integrations/${i.id}/test`)
      setTestResults((prev) => ({ ...prev, [i.id]: res }))
      toast[res.ok ? 'success' : 'info'](res.ok ? '连接测试通过' : '连接测试未通过', res.message || (res.ok ? 'Provider 返回正常。' : '请检查 Base URL、模型名、API Key 与网络。'))
    } catch (err) {
      const t: TestResult = { ok: false, message: errorMessage(err) }
      setTestResults((prev) => ({ ...prev, [i.id]: t }))
      toast.error('连接测试失败', errorMessage(err))
    } finally {
      setTestingId(null)
    }
  }

  async function disable(i: Integration) {
    if (disablingId) return
    const ok = await confirm({
      title: `停用集成「${i.name}」？`,
      message: '停用后它不再参与 AI 能力路由；如果它是默认 Provider，对应能力会变成未配置。密钥仍保留在数据库中，可稍后重新编辑启用。',
      confirmLabel: '停用集成',
      tone: 'danger',
    })
    if (!ok) return
    setDisablingId(i.id)
    try {
      await api.delete(`/admin/integrations/${i.id}`)
      toast.success('集成已停用')
      q.reload()
    } catch (err) {
      toast.error('停用失败', errorMessage(err))
    } finally {
      setDisablingId(null)
    }
  }

  const availability = (['llm', 'image', 'tts', 'vlm'] as const).map((kind) => {
    const active = integrations.find((i) => i.kind === kind && i.is_default && i.enabled && i.configured)
    return { kind, label: KIND_META[kind].label, ok: !!active, name: active?.name || null }
  })
  const allMissing = availability.filter((a) => a.kind !== 'vlm').every((a) => !a.ok)

  return (
    <div className="flex flex-col gap-4">
      <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
        <SectionHeader
          title={
            <span className="flex items-center gap-2">
              <PlugZap className="size-4.5 text-icon" aria-hidden="true" />
              AI 集成（Provider）
            </span>
          }
          subtitle="配置 OpenAI 兼容接口的对话、图像与语音服务。只有启用、设为该类型默认、并具备 Base URL / 模型 / API Key 的集成才会被路由；页面不会回显完整密钥。"
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              <Button variant="ghost" size="sm" onClick={q.reload} loading={q.loading && !!q.data}>
                <RefreshCw className="size-3.5" aria-hidden="true" />
                刷新
              </Button>
              <Button variant="primary" size="sm" onClick={() => openCreate('llm')}>
                <Plus className="size-4" aria-hidden="true" />
                添加集成
              </Button>
            </div>
          }
        />

        <div className="mt-4 grid grid-cols-2 gap-2 lg:grid-cols-4">
          {availability.map((a) => (
            <div key={a.kind} className="rounded-[20px] bg-canvas px-3.5 py-3">
              <p className="text-[11px] text-quiet">{a.label}</p>
              <p className="mt-1 flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
                {a.ok ? <Badge tone="success" dot>已就绪</Badge> : <Badge tone="neutral">未配置</Badge>}
                {a.name ? <span className="truncate text-[11px] font-normal text-muted">{a.name}</span> : null}
              </p>
            </div>
          ))}
        </div>

        {allMissing ? (
          <div className="mt-3">
            <InlineNotice tone="info" title="平台尚未配置任何可用的 AI Provider">
              这是如实状态：AI 页面的对话助手不可用，生成与 TTS 请求会返回 <code className="font-mono text-[11px]">*_NOT_CONFIGURED</code> 且不会创建任务。添加至少一个 LLM、图像或 TTS 集成并设为默认后，对应能力会自动开放。
            </InlineNotice>
          </div>
        ) : !availability.find((a) => a.kind === 'llm')?.ok ? (
          <div className="mt-3">
            <InlineNotice tone="warn" title="对话助手仍不可用">
              还没有已就绪的默认 LLM 集成。已有其他 AI 能力，但「AI 助手」只会在 LLM 配置完成后可用。
            </InlineNotice>
          </div>
        ) : null}

        {q.loading && !q.data ? (
          <div className="mt-4 flex flex-col gap-2">
            <div className="skeleton h-28 rounded-[22px]" />
            <div className="skeleton h-28 rounded-[22px]" />
          </div>
        ) : q.error && !q.data ? (
          <div className="mt-4">
            <ErrorState compact error={q.error} onRetry={q.reload} title="集成列表没有加载出来" />
          </div>
        ) : integrations.length === 0 ? (
          <div className="mt-4 rounded-[24px] bg-canvas px-5 py-8 text-center">
            <span className="mx-auto flex size-12 items-center justify-center rounded-full bg-surface text-quiet shadow-soft">
              <Sparkles className="size-5" strokeWidth={1.4} aria-hidden="true" />
            </span>
            <p className="mt-3 text-[15px] font-medium text-ink">还没有配置任何 AI 集成</p>
            <p className="mx-auto mt-1 max-w-[56ch] text-[12px] leading-5 text-muted">添加一个 OpenAI 兼容的 Provider（例如自建网关、云厂商兼容接口或本地推理服务），填写 Base URL、模型名与 API Key。保存后可以点「测试连接」验证。</p>
            <div className="mt-3 flex flex-wrap justify-center gap-2">
              {(['llm', 'image', 'tts'] as const).map((k) => (
                <Button key={k} variant="secondary" size="sm" onClick={() => openCreate(k)}>
                  <Plus className="size-3.5" aria-hidden="true" />
                  添加{KIND_META[k].label}
                </Button>
              ))}
            </div>
          </div>
        ) : (
          <div className="mt-4 flex flex-col gap-2.5">
            {integrations.map((i) => {
              const meta = KIND_META[i.kind] || { label: i.kind, icon: Wrench, hint: '' }
              const Icon = meta.icon
              const testRes = testResults[i.id]
              return (
                <div key={i.id} className="rounded-[22px] bg-canvas px-3.5 py-3.5">
                  <div className="flex flex-wrap items-start gap-3">
                    <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full bg-surface text-ink shadow-soft">
                      <Icon className="size-4" aria-hidden="true" />
                    </span>
                    <div className="min-w-[220px] flex-1">
                      <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
                        {i.name}
                        <Badge tone="sky">{meta.label}</Badge>
                        {i.is_default ? <Badge tone="ink">默认</Badge> : null}
                        {!i.enabled ? <Badge tone="neutral">已停用</Badge> : i.configured ? <Badge tone="success" dot>已配置</Badge> : <Badge tone="warn" dot>配置不完整</Badge>}
                      </p>
                      <dl className="mt-1.5 grid gap-x-5 gap-y-1 text-[11px] leading-4 sm:grid-cols-2">
                        <div className="min-w-0 sm:col-span-2">
                          <dt className="inline text-quiet">Base URL：</dt>
                          <dd className="inline font-mono break-all text-muted">{i.base_url || '—'}</dd>
                        </div>
                        <div>
                          <dt className="inline text-quiet">模型：</dt>
                          <dd className="inline text-muted">{i.model || '—'}</dd>
                        </div>
                        <div>
                          <dt className="inline text-quiet">适配器：</dt>
                          <dd className="inline text-muted">{i.provider}</dd>
                        </div>
                        <div>
                          <dt className="inline text-quiet">密钥：</dt>
                          <dd className="inline font-mono text-muted">
                            {Object.keys(i.secret_masked || {}).length > 0 ? Object.entries(i.secret_masked).map(([k, v]) => `${k}=${v}`).join(' · ') : i.has_secret ? '已保存（已掩码）' : '未配置'}
                          </dd>
                        </div>
                        <div>
                          <dt className="inline text-quiet">更新时间：</dt>
                          <dd className="inline text-muted">{fmtDateTime(i.updated_at)}</dd>
                        </div>
                      </dl>
                      {testRes ? (
                        <p className={`mt-2 rounded-[14px] px-3 py-2 text-[11px] leading-4 ${testRes.ok ? 'bg-success-soft text-success' : testRes.configured === false ? 'bg-warn-soft text-warn' : 'bg-danger-soft text-danger'}`}>
                          {testRes.message || (testRes.ok ? '连接测试通过' : '连接测试未通过')}
                          {testRes.code ? `（${testRes.code}）` : ''}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button variant="secondary" size="sm" onClick={() => void test(i)} loading={testingId === i.id} disabled={!i.enabled}>
                        <PlugZap className="size-3.5" aria-hidden="true" />
                        测试连接
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => openEdit(i)}>
                        <Pencil className="size-3.5" aria-hidden="true" />
                        编辑
                      </Button>
                      {i.enabled ? (
                        <Button variant="ghost" size="sm" onClick={() => void disable(i)} loading={disablingId === i.id}>
                          <Trash2 className="size-3.5" aria-hidden="true" />
                          停用
                        </Button>
                      ) : (
                        <Button variant="ghost" size="sm" onClick={() => openEdit(i)}>
                          重新启用
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {q.error && q.data ? <p className="mt-2 text-[12px] text-warn">刷新失败：{errorMessage(q.error)}</p> : null}
      </section>

      <section className="rounded-[26px] bg-canvas p-5">
        <h2 className="flex items-center gap-2 text-[14px] font-medium text-ink">
          <Wrench className="size-4 text-icon" aria-hidden="true" />
          配置与安全说明
        </h2>
        <ul className="mt-2 flex list-disc flex-col gap-1.5 pl-4 text-[12px] leading-5 text-muted">
          <li>适配器支持 <span className="font-mono text-[11px]">openai_compatible</span> / <span className="font-mono text-[11px]">openai</span> / <span className="font-mono text-[11px]">custom</span>；Base URL 应指向 OpenAI 兼容 API 的根路径（通常以 <span className="font-mono text-[11px]">/v1</span> 结尾）。</li>
          <li>API Key 会加密保存，接口只返回掩码（如 <span className="font-mono text-[11px]">••••1234</span>）。编辑时留空表示不修改；无需换密钥时不要填写。</li>
          <li>同一类型只应有一个默认集成；将新集成设为默认会自动取消旧默认。停用或删除默认集成后，对应 AI 能力立即变为未配置。</li>
          <li>「测试连接」在未配置 API Key 时不会发起外部请求，会如实返回 <span className="font-mono text-[11px]">configured=false</span>。</li>
          <li>这些集成同样影响 AI 对话、生成工坊、TTS 与 MCP 工具中的 AI 能力；修改会写入审计日志。</li>
        </ul>
      </section>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editing ? `编辑集成：${editing.name}` : '添加 AI 集成'}
        description="填写 OpenAI 兼容服务的连接信息。保存后可在列表中点「测试连接」验证；密钥不会明文回显。"
        size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setModalOpen(false)} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" type="submit" form="integration-form" loading={saving}>
              {editing ? '保存修改' : '添加集成'}
            </Button>
          </>
        }
      >
        <form id="integration-form" onSubmit={save} className="flex flex-col gap-4">
          {formError ? (
            <InlineNotice tone="danger" title="集成没有保存">
              {formError}
            </InlineNotice>
          ) : null}
          {editing && !form.apiKey ? (
            <InlineNotice tone="info">当前已保存密钥（{editing.has_secret ? '已掩码' : '未设置'}）。如需更换 API Key，请在下方填写新值；留空表示保持不变。</InlineNotice>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="能力类型" htmlFor="integration-kind" hint={editing ? '创建后不能更改类型；需要其他类型请新建集成。' : KIND_META[form.kind]?.hint}>
              <Select id="integration-kind" value={form.kind} onChange={(e) => setForm((p) => ({ ...p, kind: e.target.value }))} disabled={!!editing}>
                {(Object.keys(KIND_META) as Array<keyof typeof KIND_META>).map((k) => (
                  <option key={k} value={k}>
                    {KIND_META[k].label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="适配器 Provider" htmlFor="integration-provider" hint="通常选择 openai_compatible。">
              <Select id="integration-provider" value={form.provider} onChange={(e) => setForm((p) => ({ ...p, provider: e.target.value }))} disabled={!!editing}>
                <option value="openai_compatible">openai_compatible</option>
                <option value="openai">openai</option>
                <option value="custom">custom</option>
              </Select>
            </Field>
            <Field label="名称" htmlFor="integration-name" hint="仅管理员可见，用于区分多个服务。" required>
              <Input id="integration-name" value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} maxLength={120} placeholder="例如：主对话模型（DeepSeek）" autoFocus data-autofocus />
            </Field>
            <Field label="模型名" htmlFor="integration-model" hint={form.kind === 'llm' || form.kind === 'vlm' ? '必填，例如 deepseek-chat、gpt-4o-mini。' : '图像/TTS 可留空，取决于 Provider 的接口约定。'}>
              <Input id="integration-model" value={form.model} onChange={(e) => setForm((p) => ({ ...p, model: e.target.value }))} maxLength={160} placeholder="例如：deepseek-chat" />
            </Field>
          </div>
          <Field label="Base URL" htmlFor="integration-base" hint="OpenAI 兼容 API 的根路径，必须以 http(s):// 开头；通常结尾为 /v1。" required>
            <Input id="integration-base" value={form.baseUrl} onChange={(e) => setForm((p) => ({ ...p, baseUrl: e.target.value }))} placeholder="https://api.example.com/v1" inputMode="url" />
          </Field>
          <Field label={editing ? 'API Key（留空则不修改）' : 'API Key'} htmlFor="integration-key" hint="加密保存，不会在页面或接口中回显完整值。">
            <Input id="integration-key" type="password" autoComplete="new-password" value={form.apiKey} onChange={(e) => setForm((p) => ({ ...p, apiKey: e.target.value }))} placeholder={editing ? '留空保持原密钥不变' : 'sk-…'} />
          </Field>
          <div className="grid gap-2 rounded-[20px] bg-canvas p-3.5">
            <ToggleRow label="启用这个集成" description="停用后不参与路由，即使它是默认。" checked={form.enabled} onChange={(v) => setForm((p) => ({ ...p, enabled: v }))} />
            <ToggleRow label={`设为 ${KIND_META[form.kind]?.label || form.kind} 的默认 Provider`} description="同一类型只能有一个默认；设置后会自动取消旧的默认。" checked={form.isDefault} onChange={(v) => setForm((p) => ({ ...p, isDefault: v }))} />
          </div>
          <p className="text-[11px] leading-4 text-quiet">保存后 AI 状态页会读取该集成的启用、默认、Base URL、模型与密钥状态；是否可用以服务端返回为准，不会自动发起生成任务。</p>
        </form>
      </Modal>
    </div>
  )
}
