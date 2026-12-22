import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import {
  Bot,
  CheckCircle2,
  Clock3,
  Image as ImageIcon,
  MessageCircle,
  RefreshCw,
  RotateCcw,
  SendHorizontal,
  Sparkles,
  Square,
  UserRound,
  Volume2,
  Wand2,
  Wrench,
  XCircle,
} from 'lucide-react'
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  Field,
  InlineNotice,
  Input,
  PageHeader,
  SectionHeader,
  Select,
  Tabs,
  Textarea,
} from '../components/ui'
import { useAuth } from '../context/AuthContext'
import { useToast } from '../context/ToastContext'
import { api, appUrl, errorMessage } from '../lib/api'
import { cx, fmtDateTime, timeAgo } from '../lib/format'
import { useAsync, useDocumentTitle } from '../lib/hooks'
import type { DeviceSummary } from '../lib/types'

type AiTab = 'chat' | 'create' | 'tts'

interface ProviderStatus {
  configured: boolean
  name: string | null
  model: string | null
  provider?: string | null
}
interface AiTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}
interface AiStatus {
  llm: ProviderStatus
  image: ProviderStatus
  tts: ProviderStatus
  vlm: ProviderStatus
  chat_available: boolean
  generate_available: boolean
  tts_available: boolean
  tools?: AiTool[]
  mcp?: { endpoint?: string; auth?: string; protocol?: string }
  honesty?: string[]
}
interface AiJob {
  id: string
  kind: string
  status: string
  prompt: string
  style: string
  device_id: string | null
  provider_id: string | null
  result_asset_id: string | null
  error_code: string | null
  error_message: string | null
  result: Record<string, unknown>
  created_at: string
  started_at: string | null
  finished_at: string | null
}
interface ChatTool {
  id?: string
  name: string
  arguments?: unknown
  ok?: boolean
  result?: unknown
  error?: string
}
interface ChatTurn {
  id: string
  role: 'user' | 'assistant'
  content: string
  tools?: ChatTool[]
  status?: 'streaming' | 'done' | 'error'
  error?: string
  model?: string
  durationMs?: number
  rounds?: number
}

const JOB_STATUS: Record<string, { label: string; tone: 'sky' | 'success' | 'warn' | 'danger' | 'neutral' }> = {
  queued: { label: '排队中', tone: 'sky' },
  running: { label: '生成中', tone: 'warn' },
  succeeded: { label: '已完成', tone: 'success' },
  completed: { label: '已完成', tone: 'success' },
  done: { label: '已完成', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'neutral' },
  canceled: { label: '已取消', tone: 'neutral' },
}

const newTurnId = (prefix: string): string => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

const TOOL_LABELS: Record<string, string> = {
  'pp.get_device_status': '查看相框在线与电量',
  'pp.list_devices': '列出可用相框',
  'pp.list_photos': '搜索照片图库',
  'pp.list_albums': '查看相册列表',
  'pp.get_play_history': '查看最近播放记录',
  'pp.show_next': '切换到下一张照片',
  'pp.show_previous': '切换到上一张照片',
  'pp.airdrop_photo': '空投照片或留言',
  'pp.lock_display': '锁定当前画面',
  'pp.unlock_display': '解除画面锁定',
  'pp.set_volume': '调节扬声器音量',
  'pp.speak': '语音合成并播报',
  'pp.create_reminder': '创建定时提醒',
  'pp.update_config': '调整相框显示配置',
  'pp.generate_card': '生成图文卡片',
}

const CHAT_SUGGESTIONS = [
  '相框现在在线吗？电量怎么样？',
  '最近屏幕上播放过哪些照片？',
  '把屏幕亮度调低一点，并告诉我是否已生效。',
]

function ProviderCard({ label, status, icon: Icon, configHint }: { label: string; status: ProviderStatus | undefined; icon: typeof Bot; configHint: string }) {
  const ok = !!status?.configured
  return (
    <div className="flex items-start gap-3 rounded-[22px] bg-canvas p-3.5">
      <span className={cx('flex size-9 shrink-0 items-center justify-center rounded-full', ok ? 'bg-primary/60 text-ink' : 'bg-surface text-quiet shadow-soft')}>
        <Icon className="size-4" strokeWidth={1.7} aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
          {label}
          {ok ? <Badge tone="success" dot>已配置</Badge> : <Badge tone="neutral">未配置</Badge>}
        </p>
        {ok ? (
          <p className="mt-0.5 truncate text-[12px] text-muted">{status?.name || '已配置的 Provider'}{status?.model ? ` · ${status.model}` : ''}</p>
        ) : (
          <p className="mt-0.5 text-[11px] leading-4 text-quiet">{configHint}</p>
        )}
      </div>
    </div>
  )
}

export default function AiPage() {
  useDocumentTitle('AI 助手与创作')
  const toast = useToast()
  const { csrfToken } = useAuth()
  const [searchParams, setSearchParams] = useSearchParams()
  const rawTab = searchParams.get('tab')
  const tab: AiTab = rawTab === 'create' || rawTab === 'tts' ? rawTab : 'chat'
  const setTab = (next: AiTab) => {
    const params = new URLSearchParams(searchParams)
    if (next === 'chat') params.delete('tab')
    else params.set('tab', next)
    setSearchParams(params, { replace: true })
  }

  const statusQ = useAsync((signal) => api.get<AiStatus>('/ai/status', { signal }), 'ai-status')
  const jobsQ = useAsync((signal) => api.get<{ items: AiJob[] }>('/ai/jobs', { signal, query: { limit: 30 } }), 'ai-jobs')
  const devicesQ = useAsync((signal) => api.get<{ items: DeviceSummary[] }>('/devices', { signal }), 'ai-devices')
  const status = statusQ.data
  const jobs = useMemo(() => jobsQ.data?.items ?? [], [jobsQ.data])
  const devices = useMemo(() => devicesQ.data?.items ?? [], [devicesQ.data])
  const hasActiveJobs = jobs.some((j) => j.status === 'queued' || j.status === 'running')
  const reloadJobs = jobsQ.reload

  useEffect(() => {
    if (!hasActiveJobs) return
    const timer = window.setInterval(() => reloadJobs(), 5000)
    return () => window.clearInterval(timer)
  }, [hasActiveJobs, reloadJobs])

  /* --------------------------------------------------------------- chat state */
  const [messages, setMessages] = useState<ChatTurn[]>([])
  const [input, setInput] = useState('')
  const [deviceId, setDeviceId] = useState('')
  const [conversationId, setConversationId] = useState<string | null>(null)
  const [streaming, setStreaming] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [messages])

  useEffect(() => {
    return () => abortRef.current?.abort()
  }, [])

  const chatAvailable = !!status?.chat_available
  const generateAvailable = !!status?.generate_available
  const ttsAvailable = !!status?.tts_available
  const tools = status?.tools ?? []
  const anyAvailable = chatAvailable || generateAvailable || ttsAvailable
  const deviceName = (id: string | null): string | null => (id ? devices.find((d) => d.id === id)?.name || null : null)

  function stopStreaming() {
    abortRef.current?.abort()
  }

  function clearConversation() {
    if (streaming) stopStreaming()
    setMessages([])
    setConversationId(null)
  }

  async function sendChat(e?: FormEvent) {
    e?.preventDefault()
    const text = input.trim()
    if (!text || streaming || !chatAvailable) return
    if (text.length > 2000) {
      toast.error('消息过长', '单条消息最多 2000 字。')
      return
    }
    const history = messages
      .filter((m) => m.content.trim() && m.status !== 'error')
      .slice(-10)
      .map((m) => ({ role: m.role, content: m.content }))
    const userTurn: ChatTurn = { id: newTurnId('u'), role: 'user', content: text }
    const assistantId = newTurnId('a')
    const assistantTurn: ChatTurn = { id: assistantId, role: 'assistant', content: '', status: 'streaming', tools: [] }
    setMessages((prev) => [...prev, userTurn, assistantTurn])
    setInput('')
    setStreaming(true)
    const ctrl = new AbortController()
    abortRef.current = ctrl
    const apply = (updater: (t: ChatTurn) => ChatTurn) => {
      setMessages((prev) => prev.map((m) => (m.id === assistantId ? updater(m) : m)))
    }
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (csrfToken) headers['X-CSRF-Token'] = csrfToken
      const res = await fetch(appUrl('/api/v1/ai/chat'), {
        method: 'POST',
        credentials: 'include',
        headers,
        signal: ctrl.signal,
        body: JSON.stringify({ message: text, device_id: deviceId || undefined, conversation_id: conversationId || undefined, history }),
      })
      if (!res.ok) {
        let msg = `请求失败（HTTP ${res.status}）`
        try {
          const body = (await res.json()) as { error?: { message?: string; code?: string }; detail?: string }
          msg = body?.error?.message || body?.detail || msg
          if (body?.error?.code) msg = `${msg}（${body.error.code}）`
        } catch {
          // ignore non-JSON error body
        }
        throw new Error(msg)
      }
      const reader = res.body?.getReader()
      if (!reader) throw new Error('当前浏览器不支持流式读取响应。')
      const decoder = new TextDecoder('utf-8')
      let buffer = ''
      let sawDone = false
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let sep = buffer.indexOf('\n\n')
        while (sep >= 0) {
          const block = buffer.slice(0, sep)
          buffer = buffer.slice(sep + 2)
          sep = buffer.indexOf('\n\n')
          let eventName = 'message'
          const dataLines: string[] = []
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim()
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
          }
          if (dataLines.length === 0) continue
          let payload: Record<string, unknown>
          try {
            payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>
          } catch {
            continue
          }
          if (eventName === 'meta') {
            if (typeof payload.model === 'string') apply((t) => ({ ...t, model: payload.model as string }))
            if (typeof payload.conversation_id === 'string') setConversationId(payload.conversation_id)
          } else if (eventName === 'tool_call') {
            apply((t) => ({ ...t, tools: [...(t.tools || []), { id: typeof payload.id === 'string' ? payload.id : undefined, name: String(payload.name || 'tool'), arguments: payload.arguments }] }))
          } else if (eventName === 'tool_result') {
            apply((t) => ({
              ...t,
              tools: (t.tools || []).map((tool) =>
                payload.id && tool.id === payload.id ? { ...tool, ok: !!payload.ok, result: payload.result, error: typeof payload.error === 'string' ? payload.error : undefined } : tool,
              ),
            }))
          } else if (eventName === 'delta') {
            if (typeof payload.text === 'string') apply((t) => ({ ...t, content: t.content + (payload.text as string) }))
          } else if (eventName === 'done') {
            sawDone = true
            if (typeof payload.conversation_id === 'string') setConversationId(payload.conversation_id)
            apply((t) => ({
              ...t,
              status: 'done',
              content: t.content || (typeof payload.message === 'string' ? payload.message : ''),
              durationMs: typeof payload.duration_ms === 'number' ? payload.duration_ms : undefined,
              rounds: typeof payload.rounds === 'number' ? payload.rounds : undefined,
            }))
          } else if (eventName === 'error') {
            apply((t) => ({ ...t, status: 'error', error: typeof payload.message === 'string' ? payload.message : 'AI 服务返回了错误。' }))
          }
        }
      }
      if (!sawDone) {
        apply((t) => (t.status === 'streaming' ? { ...t, status: 'done', content: t.content || '（回复已结束，但没有收到完成事件）' } : t))
      }
      jobsQ.reload()
    } catch (err) {
      const name = (err as { name?: string })?.name
      if (name === 'AbortError') {
        apply((t) => ({ ...t, status: 'done', content: t.content || '（已停止生成）' }))
      } else {
        apply((t) => ({ ...t, status: 'error', error: errorMessage(err) }))
      }
    } finally {
      abortRef.current = null
      setStreaming(false)
    }
  }

  /* ------------------------------------------------------------ generate state */
  const [genPrompt, setGenPrompt] = useState('')
  const [genKind, setGenKind] = useState<'card' | 'image'>('card')
  const [genStyle, setGenStyle] = useState('')
  const [genTitle, setGenTitle] = useState('')
  const [genDevice, setGenDevice] = useState('')
  const [genBusy, setGenBusy] = useState(false)
  const [genError, setGenError] = useState<string | null>(null)
  const [lastQueued, setLastQueued] = useState<string | null>(null)
  const [cancellingJob, setCancellingJob] = useState<string | null>(null)

  async function submitGenerate(e: FormEvent) {
    e.preventDefault()
    if (genBusy || !generateAvailable) return
    const prompt = genPrompt.trim()
    if (!prompt) {
      setGenError('请描述你想生成的内容。')
      return
    }
    if (prompt.length > 500) {
      setGenError('描述最多 500 个字符。')
      return
    }
    setGenBusy(true)
    setGenError(null)
    setLastQueued(null)
    try {
      const res = await api.post<{ job_id: string; status: string; kind: string; message: string }>('/ai/generate', {
        prompt,
        kind: genKind,
        style: genStyle.trim(),
        title: genTitle.trim(),
        device_id: genDevice || undefined,
      })
      setLastQueued(res.job_id)
      toast.success('生成任务已排队', res.message || '排队成功不代表已完成，完成后可在任务列表查看结果。')
      jobsQ.reload()
    } catch (err) {
      setGenError(errorMessage(err))
    } finally {
      setGenBusy(false)
    }
  }

  async function cancelJob(job: AiJob) {
    if (cancellingJob) return
    setCancellingJob(job.id)
    try {
      await api.post<AiJob>(`/ai/jobs/${job.id}/cancel`)
      toast.success('任务已取消')
      jobsQ.reload()
    } catch (err) {
      toast.error('取消任务失败', errorMessage(err))
      jobsQ.reload()
    } finally {
      setCancellingJob(null)
    }
  }

  /* ----------------------------------------------------------------- tts state */
  const [ttsText, setTtsText] = useState('')
  const [ttsTitle, setTtsTitle] = useState('')
  const [ttsDevice, setTtsDevice] = useState('')
  const [ttsBusy, setTtsBusy] = useState(false)
  const [ttsError, setTtsError] = useState<string | null>(null)
  const [ttsResult, setTtsResult] = useState<{ voice_clip_id: string; title: string; duration_ms: number | null; note?: string; delivered_hint?: boolean } | null>(null)

  async function submitTts(e: FormEvent) {
    e.preventDefault()
    if (ttsBusy || !ttsAvailable) return
    const text = ttsText.trim()
    if (!text) {
      setTtsError('请输入要合成的文字。')
      return
    }
    if (text.length > 200) {
      setTtsError('最多 200 个字符。')
      return
    }
    setTtsBusy(true)
    setTtsError(null)
    setTtsResult(null)
    try {
      const res = await api.post<{ voice_clip_id: string; title: string; duration_ms: number | null; note?: string; delivered_hint?: boolean }>('/ai/tts', {
        text,
        title: ttsTitle.trim(),
        device_id: ttsDevice || undefined,
      })
      setTtsResult(res)
      toast.success('语音已生成', res.note || '已生成一段语音，可在投送或提醒里选用。')
      setTtsText('')
      jobsQ.reload()
    } catch (err) {
      setTtsError(errorMessage(err))
    } finally {
      setTtsBusy(false)
    }
  }

  const tabs: Array<{ id: AiTab; label: string; icon: typeof Bot }> = [
    { id: 'chat', label: '对话助手', icon: MessageCircle },
    { id: 'create', label: '生成工坊', icon: ImageIcon },
    { id: 'tts', label: '语音合成', icon: Volume2 },
  ]

  return (
    <div className="flex flex-col gap-5 md:gap-6">
      <PageHeader
        eyebrow="智能助手与创作"
        title="AI 助手与创作"
        subtitle="用自然语言查看和操作已绑定的相框，或生成图文卡片与语音。所有调用都遵循设备角色权限，未接入服务时保持诚实提示。"
        icon={Sparkles}
        actions={
          <Button variant="secondary" onClick={() => { statusQ.reload(); jobsQ.reload() }} loading={statusQ.loading && !!statusQ.data}>
            <RefreshCw className="size-4" aria-hidden="true" />
            刷新状态
          </Button>
        }
      />

      {statusQ.error && !status ? (
        <ErrorState error={statusQ.error} onRetry={statusQ.reload} title="AI 状态没有加载出来" />
      ) : statusQ.loading && !status ? (
        <div className="skeleton h-[92px] rounded-card-lg" />
      ) : (
        <>
          <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
            <ProviderCard label="对话模型（LLM）" status={status?.llm} icon={MessageCircle} configHint="用于自然语言对话与工具调用" />
            <ProviderCard label="图像生成" status={status?.image} icon={ImageIcon} configHint="用于生成电子纸图文卡片与插画" />
            <ProviderCard label="语音合成（TTS）" status={status?.tts} icon={Volume2} configHint="用于把文字合成为相框语音" />
            <ProviderCard label="视觉理解（VLM）" status={status?.vlm} icon={Bot} configHint="用于自动理解照片画面内容（可选）" />
          </div>

          {!anyAvailable ? (
            <InlineNotice tone="info" title="AI 服务尚未接入">
              管理员在「管理后台 → AI 集成」填写并启用 OpenAI 兼容服务与 API Key 后，下方对话、生图与语音合成功能将自动开启；未配置前不会模拟回复或扣减配额。
            </InlineNotice>
          ) : null}

          <Tabs items={tabs} value={tab} onChange={setTab} ariaLabel="AI 功能分区" />

          {/* ============================================================== CHAT */}
          {tab === 'chat' ? (
            <div className="grid gap-4 xl:grid-cols-[minmax(0,1.45fr)_minmax(280px,0.55fr)] xl:items-start">
              <section className="flex min-h-[520px] min-w-0 flex-col rounded-card-lg bg-surface p-4 shadow-soft md:p-5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h2 className="flex items-center gap-2 text-[18px] leading-7 font-[450] text-ink">
                      <MessageCircle className="size-4.5 text-icon" aria-hidden="true" />
                      对话助手
                    </h2>
                    <p className="mt-0.5 max-w-[62ch] text-[12px] leading-5 text-quiet">助手只能通过工具读取和操作当前账号有权访问的设备；它不会声称「已显示」或「已调好」，除非设备回执确认。工具返回 queued / accepted 只表示已排队。</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Select aria-label="对话绑定的设备" value={deviceId} onChange={(e) => setDeviceId(e.target.value)} className="h-9 w-[150px] text-[12px]" disabled={streaming}>
                      <option value="">不指定设备</option>
                      {devices.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}
                        </option>
                      ))}
                    </Select>
                    <Button variant="ghost" size="sm" onClick={clearConversation} disabled={messages.length === 0 && !conversationId}>
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                      新对话
                    </Button>
                  </div>
                </div>

                {!chatAvailable ? (
                  <div className="mt-4 flex flex-1 flex-col items-center justify-center rounded-[24px] bg-canvas px-5 py-10 text-center">
                    <span className="flex size-14 items-center justify-center rounded-full bg-surface text-quiet shadow-soft">
                      <Bot className="size-6" strokeWidth={1.4} aria-hidden="true" />
                    </span>
                    <h3 className="mt-3 text-[17px] leading-6 font-[430] text-ink">等待接入对话模型</h3>
                    <p className="mx-auto mt-1.5 max-w-[44ch] text-[13px] leading-6 text-muted text-pretty">
                      接入 LLM 服务后，可以直接在这里查询相框状态、切换画面或安排提醒。
                    </p>
                    {tools.length > 0 ? (
                      <p className="mt-3 rounded-full bg-surface px-3.5 py-1.5 text-[11px] text-quiet shadow-soft">已就绪 {tools.length} 项相框能力，接入模型后立即可用</p>
                    ) : null}
                  </div>
                ) : (
                  <>
                    <div className="scroll-slim mt-3 flex max-h-[520px] min-h-[260px] flex-1 flex-col gap-3 overflow-y-auto rounded-[24px] bg-canvas p-3.5" aria-live="polite">
                      {messages.length === 0 ? (
                        <div className="flex flex-1 flex-col items-center justify-center py-8 text-center">
                          <span className="flex size-12 items-center justify-center rounded-full bg-surface text-ink shadow-soft">
                            <Bot className="size-5" strokeWidth={1.5} aria-hidden="true" />
                          </span>
                          <p className="mt-3 text-[15px] font-medium text-ink">今天想对相框做点什么？</p>
                          <p className="mt-1 max-w-[44ch] text-[12px] leading-5 text-muted">可以问它相框的状态、电量或最近播放，也可以让它调整设置、投送照片。它会在执行前遵守你的设备角色权限。</p>
                          <div className="mt-4 flex flex-wrap justify-center gap-2">
                            {CHAT_SUGGESTIONS.map((s) => (
                              <button key={s} type="button" onClick={() => setInput(s)} className="rounded-full bg-surface px-3.5 py-2 text-[12px] text-muted shadow-soft transition-colors hover:bg-chip hover:text-ink">
                                {s}
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : (
                        messages.map((m) => (
                          <div key={m.id} className={cx('flex gap-2.5', m.role === 'user' ? 'flex-row-reverse' : 'flex-row')}>
                            <span className={cx('mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full', m.role === 'user' ? 'bg-chip text-ink' : 'bg-primary/60 text-ink')}>
                              {m.role === 'user' ? <UserRound className="size-4" aria-hidden="true" /> : <Bot className="size-4" aria-hidden="true" />}
                            </span>
                            <div className={cx('max-w-[86%] min-w-0', m.role === 'user' ? 'items-end' : 'items-start')}>
                              <div className={cx('rounded-[22px] px-4 py-2.5 text-[13px] leading-6 whitespace-pre-wrap text-pretty', m.role === 'user' ? 'bg-ink text-white' : 'bg-surface text-ink shadow-soft')}>
                                {m.content || (m.status === 'streaming' ? <span className="inline-flex items-center gap-1.5 text-quiet"><span className="size-3 animate-spin rounded-full border-2 border-primary border-t-transparent" aria-hidden="true" />正在思考…</span> : null)}
                                {m.status === 'streaming' && m.content ? <span className="ml-0.5 inline-block h-4 w-1.5 animate-pulse bg-ink/50 align-middle" aria-hidden="true" /> : null}
                              </div>
                              {m.role === 'assistant' && m.tools && m.tools.length > 0 ? (
                                <div className="mt-1.5 flex flex-col gap-1">
                                  {m.tools.map((tool, i) => (
                                    <div key={`${tool.id || i}-${tool.name}`} className="flex flex-wrap items-center gap-1.5 rounded-full bg-surface/80 px-2.5 py-1 text-[11px] text-muted shadow-soft">
                                      <Wrench className="size-3 text-icon" aria-hidden="true" />
                                      <span className="font-mono">{tool.name}</span>
                                      {tool.ok === undefined ? <span className="text-quiet">执行中…</span> : tool.ok ? <Badge tone="success">成功</Badge> : <Badge tone="danger">失败</Badge>}
                                      {tool.error ? <span className="max-w-[30ch] truncate text-danger">{tool.error}</span> : null}
                                    </div>
                                  ))}
                                </div>
                              ) : null}
                              {m.status === 'error' ? (
                                <p className="mt-1.5 flex items-start gap-1.5 rounded-[16px] bg-danger-soft px-3 py-2 text-[12px] leading-5 text-danger">
                                  <XCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                                  <span>{m.error || '回复失败，请稍后重试。'}</span>
                                </p>
                              ) : null}
                              {m.role === 'assistant' && m.status === 'done' && (m.model || m.durationMs || m.rounds) ? (
                                <p className="mt-1 px-1 text-[10px] text-quiet">
                                  {m.model ? `${m.model}` : ''}
                                  {m.rounds ? ` · ${m.rounds} 轮工具调用` : ''}
                                  {typeof m.durationMs === 'number' ? ` · ${(m.durationMs / 1000).toFixed(1)} 秒` : ''}
                                </p>
                              ) : null}
                            </div>
                          </div>
                        ))
                      )}
                      <div ref={bottomRef} />
                    </div>
                    <form onSubmit={sendChat} className="mt-3">
                      <div className="flex items-end gap-2 rounded-[24px] bg-canvas p-2 pl-4">
                        <Textarea
                          aria-label="给 AI 助手的消息"
                          value={input}
                          onChange={(e) => setInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                              e.preventDefault()
                              void sendChat()
                            }
                          }}
                          rows={1}
                          maxLength={2000}
                          placeholder="问问相框的状态，或让它帮你做点什么…（Enter 发送，Shift+Enter 换行）"
                          className="min-h-[44px] flex-1 border-0 bg-transparent px-0 py-2.5 shadow-none focus:ring-0"
                          disabled={streaming}
                        />
                        {streaming ? (
                          <Button type="button" variant="secondary" size="md" onClick={stopStreaming} className="shrink-0">
                            <Square className="size-3.5" aria-hidden="true" />
                            停止
                          </Button>
                        ) : (
                          <Button type="submit" variant="primary" size="md" disabled={!input.trim()} className="shrink-0">
                            <SendHorizontal className="size-4" aria-hidden="true" />
                            发送
                          </Button>
                        )}
                      </div>
                      <p className="mt-1.5 px-2 text-[11px] leading-4 text-quiet">AI 可能会犯错；涉及删除照片、成员权限、解绑、OTA、密钥等操作请到相应页面完成。{conversationId ? ` 对话 ID：${conversationId.slice(0, 12)}…` : ''}</p>
                    </form>
                  </>
                )}
              </section>

              <aside className="flex min-w-0 flex-col gap-4">
                <section className="rounded-card-lg bg-surface p-5 shadow-soft">
                  <SectionHeader title="它能做什么" subtitle={`共 ${tools.length} 个通过权限过滤的工具。只读成员只能使用查询类工具。`} />
                  {tools.length === 0 ? (
                    <p className="mt-3 text-[12px] leading-5 text-quiet">暂无工具清单。{statusQ.error ? `状态读取失败：${errorMessage(statusQ.error)}` : ''}</p>
                  ) : (
                    <div className="mt-3 flex max-h-[360px] flex-col gap-1.5 overflow-y-auto pr-1 scroll-slim">
                      {tools.map((t) => (
                        <div key={t.name} className="rounded-[18px] bg-canvas px-3.5 py-2.5">
                          <p className="text-[12px] font-medium text-ink">{TOOL_LABELS[t.name] || t.name}</p>
                          {t.description ? <p className="mt-0.5 text-[11px] leading-4 text-muted">{t.description}</p> : null}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
                <section className="rounded-[26px] bg-canvas p-5">
                  <h2 className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
                    <Wrench className="size-4 text-icon" aria-hidden="true" />
                    给开发者：MCP
                  </h2>
                  <p className="mt-1.5 text-[12px] leading-5 text-muted">
                    同一套工具也通过 MCP 端点 <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px]">{status?.mcp?.endpoint || '/mcp'}</code> 暴露给外部 AI 助手。在「账户与设置 → 开发者」创建 scope 含 <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px]">mcp</code> 的 API 令牌即可接入。
                  </p>
                  <Link to="/account?tab=developer" className="mt-3 inline-flex items-center gap-1 text-[12px] font-medium text-link hover:underline">
                    去创建 API 令牌
                    <span aria-hidden="true">→</span>
                  </Link>
                </section>
              </aside>
            </div>
          ) : null}

          {/* ============================================================ CREATE */}
          {tab === 'create' ? (
            <div className="grid gap-4 xl:grid-cols-[minmax(0,1.1fr)_minmax(300px,0.9fr)] xl:items-start">
              <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
                <SectionHeader title="生成一张新画面" subtitle="用一句话描述你想生成的卡片或图片。任务会先进入队列，由后台 Worker 调用图像 Provider 处理；排队成功不等于已生成，请以任务状态为准。" />
                {!generateAvailable && anyAvailable ? (
                  <div className="mt-4">
                    <InlineNotice tone="neutral" title="图像生成服务尚未配置">
                      请管理员在「管理后台 → AI 集成」启用图像生成服务后再提交任务。
                    </InlineNotice>
                  </div>
                ) : null}
                <form onSubmit={submitGenerate} className="mt-4 flex flex-col gap-4">
                  {genError ? (
                    <InlineNotice tone="danger" title="任务没有提交成功">
                      {genError}
                    </InlineNotice>
                  ) : null}
                  {lastQueued ? (
                    <InlineNotice tone="success" title="已排入生成队列">
                      任务 ID <span className="font-mono text-[11px]">{lastQueued}</span>。它现在只是排队状态，完成后会出现在右侧任务列表；也可以稍后回来查看。
                    </InlineNotice>
                  ) : null}
                  <Field label="画面描述" htmlFor="gen-prompt" hint={`必填，最多 500 字，当前 ${genPrompt.length} / 500。`} required>
                    <Textarea id="gen-prompt" value={genPrompt} onChange={(e) => setGenPrompt(e.target.value)} maxLength={500} rows={3} placeholder="例如：一只橘猫趴在洒满阳光的窗台上，水彩插画，暖色调，留出右侧空白" disabled={!generateAvailable} />
                  </Field>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="类型" htmlFor="gen-kind" hint="card 生成适合电子纸的图文卡片；image 生成纯图片。">
                      <Select id="gen-kind" value={genKind} onChange={(e) => setGenKind(e.target.value as 'card' | 'image')} disabled={!generateAvailable}>
                        <option value="card">图文卡片（card）</option>
                        <option value="image">图片（image）</option>
                      </Select>
                    </Field>
                    <Field label="风格（可选）" htmlFor="gen-style" hint="例如：水彩、胶片、极简摄影。最多 80 字。">
                      <Input id="gen-style" value={genStyle} onChange={(e) => setGenStyle(e.target.value)} maxLength={80} placeholder="例如：水彩插画" disabled={!generateAvailable} />
                    </Field>
                    <Field label="标题（可选）" htmlFor="gen-title" hint="会记录在任务里，最多 120 字。">
                      <Input id="gen-title" value={genTitle} onChange={(e) => setGenTitle(e.target.value)} maxLength={120} placeholder="例如：周末的窗台" disabled={!generateAvailable} />
                    </Field>
                    <Field label="完成后投送到（可选）" htmlFor="gen-device" hint="只记录目标设备；生成完成后仍会进入图库，不会自动推送，需要你确认。">
                      <Select id="gen-device" value={genDevice} onChange={(e) => setGenDevice(e.target.value)} disabled={!generateAvailable}>
                        <option value="">不指定设备</option>
                        {devices.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name}
                          </option>
                        ))}
                      </Select>
                    </Field>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="primary" type="submit" loading={genBusy} disabled={!generateAvailable}>
                      <Sparkles className="size-4" aria-hidden="true" />
                      {genBusy ? '正在提交…' : '提交生成任务'}
                    </Button>
                    <span className="text-[11px] text-quiet">生成任务会消耗平台配额与外部 Provider 额度。</span>
                  </div>
                </form>
              </section>

              <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
                <SectionHeader
                  title={
                    <span className="flex items-center gap-2">
                      <Clock3 className="size-4.5 text-icon" aria-hidden="true" />
                      生成任务
                    </span>
                  }
                  subtitle="最近 30 个任务；排队中与运行中的任务每 5 秒自动刷新。只有 queued / running 可以取消。"
                  action={
                    <Button variant="ghost" size="sm" onClick={jobsQ.reload} loading={jobsQ.loading && !!jobsQ.data}>
                      <RefreshCw className="size-3.5" aria-hidden="true" />
                      刷新
                    </Button>
                  }
                />
                {jobsQ.loading && !jobsQ.data ? (
                  <div className="mt-4 flex flex-col gap-2">
                    <div className="skeleton h-24 rounded-[20px]" />
                    <div className="skeleton h-24 rounded-[20px]" />
                  </div>
                ) : jobsQ.error && !jobsQ.data ? (
                  <div className="mt-4">
                    <ErrorState compact error={jobsQ.error} onRetry={jobsQ.reload} title="任务列表没有加载出来" />
                  </div>
                ) : jobs.length === 0 ? (
                  <div className="mt-4">
                    <EmptyState compact icon={Wand2} title="还没有生成任务" description={generateAvailable ? '在左侧写下描述并提交，任务会出现在这里。' : '配置图像生成 Provider 后，可以在这里查看生成进度与结果。'} />
                  </div>
                ) : (
                  <div className="mt-4 flex flex-col gap-2">
                    {jobs.map((j) => {
                      const st = JOB_STATUS[j.status] || { label: j.status, tone: 'neutral' as const }
                      const cancellable = j.status === 'queued' || j.status === 'running'
                      return (
                        <div key={j.id} className="rounded-[20px] bg-canvas px-3.5 py-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone={st.tone} dot>{st.label}</Badge>
                            <span className="rounded-full bg-surface px-2 py-0.5 text-[10px] text-quiet">{j.kind === 'card' ? '图文卡片' : j.kind === 'image' ? '图片' : j.kind}</span>
                            <span className="text-[11px] text-quiet">{timeAgo(j.created_at)}</span>
                            {cancellable ? (
                              <Button variant="ghost" size="sm" className="ml-auto" onClick={() => void cancelJob(j)} loading={cancellingJob === j.id}>
                                取消任务
                              </Button>
                            ) : null}
                          </div>
                          <p className="mt-1.5 line-clamp-3 text-[13px] leading-5 text-ink">{j.prompt}</p>
                          {j.style ? <p className="mt-0.5 text-[11px] text-quiet">风格：{j.style}</p> : null}
                          {j.error_message ? (
                            <p className="mt-1.5 rounded-[12px] bg-danger-soft px-2.5 py-1.5 text-[11px] leading-4 text-danger">
                              {j.error_code ? <span className="font-mono">{j.error_code}</span> : null} {j.error_message}
                            </p>
                          ) : null}
                          <p className="mt-1.5 text-[11px] leading-4 text-quiet">
                            {fmtDateTime(j.created_at)}
                            {j.finished_at ? ` → ${fmtDateTime(j.finished_at)}` : ''}
                            {j.device_id ? ` · 目标设备 ${deviceName(j.device_id) || j.device_id.slice(0, 8)}` : ''}
                          </p>
                          {j.status === 'succeeded' || j.status === 'completed' || j.status === 'done' ? (
                            j.result_asset_id ? (
                              <Link to={`/gallery?asset=${j.result_asset_id}`} className="mt-1.5 inline-flex items-center gap-1 text-[12px] font-medium text-link hover:underline">
                                查看生成结果
                                <span aria-hidden="true">→</span>
                              </Link>
                            ) : (
                              <p className="mt-1 text-[11px] text-quiet">任务完成，但未返回素材 ID；结果可能已保存在任务结果中。</p>
                            )
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                )}
                {jobsQ.error && jobsQ.data ? <p className="mt-2 text-[12px] text-warn">刷新失败：{errorMessage(jobsQ.error)}</p> : null}
              </section>
            </div>
          ) : null}

          {/* =============================================================== TTS */}
          {tab === 'tts' ? (
            <div className="grid gap-4 xl:grid-cols-[minmax(0,1.1fr)_minmax(300px,0.9fr)] xl:items-start">
              <section className="rounded-card-lg bg-surface p-5 shadow-soft md:p-6">
                <SectionHeader title="文字转语音" subtitle="把一段文字合成为语音，保存为可用的语音片段；也可以选择目标设备，让它在生成后自动排入相框的下一张队列。最多 200 个字符。" />
                {!ttsAvailable && anyAvailable ? (
                  <div className="mt-4">
                    <InlineNotice tone="neutral" title="语音合成服务尚未配置">
                      请管理员在「管理后台 → AI 集成」启用语音合成（TTS）服务后再试。
                    </InlineNotice>
                  </div>
                ) : null}
                <form onSubmit={submitTts} className="mt-4 flex flex-col gap-4">
                  {ttsError ? (
                    <InlineNotice tone="danger" title="语音没有生成">
                      {ttsError}
                    </InlineNotice>
                  ) : null}
                  {ttsResult ? (
                    <InlineNotice tone="success" title="语音已生成">
                      {ttsResult.title || '语音片段'} 已保存{ttsResult.duration_ms ? `（约 ${(ttsResult.duration_ms / 1000).toFixed(1)} 秒）` : ''}。{ttsResult.note || '可在投送、提醒或图库的语音区使用。'}
                      {ttsResult.delivered_hint ? ' 已通知在线相框。' : ''}
                    </InlineNotice>
                  ) : null}
                  <Field label="要朗读的文字" htmlFor="tts-text" hint={`必填，最多 200 字，当前 ${ttsText.length} / 200。`} required>
                    <Textarea id="tts-text" value={ttsText} onChange={(e) => setTtsText(e.target.value)} maxLength={200} rows={3} placeholder="例如：晚上好，今天也要早点休息。" disabled={!ttsAvailable} />
                  </Field>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="语音标题（可选）" htmlFor="tts-title" hint="最多 120 字，用于在语音列表里辨认。">
                      <Input id="tts-title" value={ttsTitle} onChange={(e) => setTtsTitle(e.target.value)} maxLength={120} placeholder="例如：晚安语音" disabled={!ttsAvailable} />
                    </Field>
                    <Field label="生成后投送到（可选）" htmlFor="tts-device" hint="选择后语音会直接排入该设备的下一张队列（需要至少投送者角色）。">
                      <Select id="tts-device" value={ttsDevice} onChange={(e) => setTtsDevice(e.target.value)} disabled={!ttsAvailable}>
                        <option value="">只保存语音，不投送</option>
                        {devices.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name}
                          </option>
                        ))}
                      </Select>
                    </Field>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="primary" type="submit" loading={ttsBusy} disabled={!ttsAvailable}>
                      <Volume2 className="size-4" aria-hidden="true" />
                      {ttsBusy ? '正在合成…' : '合成语音'}
                    </Button>
                    <span className="text-[11px] text-quiet">语音合成会调用外部 TTS 服务并消耗额度。</span>
                  </div>
                </form>
              </section>

              <aside className="flex min-w-0 flex-col gap-4">
                <section className="rounded-[26px] bg-canvas p-5">
                  <h2 className="flex items-center gap-2 text-[14px] font-medium text-ink">
                    <CheckCircle2 className="size-4 text-icon" aria-hidden="true" />
                    使用说明与边界
                  </h2>
                  <ul className="mt-2 flex list-disc flex-col gap-1.5 pl-4 text-[12px] leading-5 text-muted">
                    <li>合成成功只代表语音片段已生成；只有选择了目标设备并返回接管事件时，才会排入相框队列。</li>
                    <li>相框在线时通常会在下次同步时取回语音；休眠设备会在下一次唤醒 / 轮询时取回，不承诺秒级送达。</li>
                    <li>文字提醒不一定带语音；只有在提醒里实际选择了语音片段（或返回了 voice_clip_id）时才会播放。</li>
                    <li>生成的语音可在「图库 → 语音」中查看、试听与删除，也可以在投送弹窗里选择。</li>
                  </ul>
                  <Link to="/gallery" className="mt-3 inline-flex items-center gap-1 text-[12px] font-medium text-link hover:underline">
                    打开图库与语音
                    <span aria-hidden="true">→</span>
                  </Link>
                </section>
                <section className="rounded-[26px] bg-canvas p-5">
                  <h2 className="text-[14px] font-medium text-ink">Provider 状态</h2>
                  <p className="mt-1.5 text-[12px] leading-5 text-muted">当前 TTS：{status?.tts?.configured ? `${status.tts.name || '已配置'}${status.tts.model ? ` · ${status.tts.model}` : ''}` : '未配置'}。状态变更后点右上角「刷新状态」。</p>
                </section>
              </aside>
            </div>
          ) : null}
        </>
      )}

      {tab !== 'chat' && jobs.some((j) => j.device_id) ? (
        <p className="px-1 text-[11px] text-quiet">提示：生成任务与语音任务会显示在对应标签页；任务列表每 5 秒自动刷新。</p>
      ) : null}
    </div>
  )
}
