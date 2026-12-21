#!/usr/bin/env node
/**
 * PhotoPainter UI QA — real Chromium smoke + screenshots against a running preview build.
 *
 * Usage:
 *   npm run qa:ui                      # desktop 1440×1000 + mobile 390×844, all routes
 *   PP_QA_VIEWPORTS=desktop npm run qa:ui
 *   PP_QA_ONLY=admin,device-detail npm run qa:ui   # filter steps by name substring
 *
 * Environment:
 *   PP_QA_BASE          default http://127.0.0.1:4173 (vite preview; proxies /api to the real backend)
 *   PP_QA_ACCOUNT_FILE  required path to a private JSON file {email,password,base_url}, kept outside the repo
 *   PP_QA_VIEWPORTS     default "desktop,mobile"
 *
 * Safety:
 *   - The password is read from the account file and typed into the real login form; it is never logged or written.
 *   - Raw share-link tokens are never written to the report or console; they are redacted.
 *   - Read-only browsing except: it logs in, creates temporary "UI QA" share links (d + f) and possibly a temporary
 *     album when the account has none, only so the public and album-detail routes can be captured against real data.
 *     All temporary resources are revoked/deleted in a finally block.
 */
import { chromium } from 'playwright'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webDir = path.resolve(__dirname, '..')
const repoRoot = path.resolve(webDir, '..')
const evidenceDir = path.join(repoRoot, 'docs', 'evidence', 'ui')
const BASE = (process.env.PP_QA_BASE || 'http://127.0.0.1:4173').replace(/\/+$/, '')
const ACCOUNT_FILE = process.env.PP_QA_ACCOUNT_FILE || ''
const VIEWPORTS = (process.env.PP_QA_VIEWPORTS || 'desktop,mobile').split(',').map((s) => s.trim()).filter(Boolean)
const ONLY = (process.env.PP_QA_ONLY || '').split(',').map((s) => s.trim()).filter(Boolean)

const VP_DEFS = {
  desktop: { width: 1440, height: 1000, isMobile: false, hasTouch: false, deviceScaleFactor: 1, label: 'desktop 1440×1000' },
  mobile: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 1, label: 'mobile 390×844' },
}

const report = {
  generatedAt: new Date().toISOString(),
  target: 'live deployment (origin read from PP_QA_BASE, intentionally not persisted here)',
  node: process.version,
  browser: null,
  viewports: [],
  steps: [],
  summary: {},
  notes: [],
  cleanup: [],
}
const notes = report.notes
let bucket = { consoleErrors: [], pageErrors: [], httpErrors: [], requestFailures: [], consoleWarnings: [] }

function resetBucket() {
  bucket = { consoleErrors: [], pageErrors: [], httpErrors: [], requestFailures: [], consoleWarnings: [] }
}
function redact(value) {
  let s = String(value ?? '')
  s = s.replace(/ppshare_[A-Za-z0-9_-]+/g, 'ppshare_[redacted]')
  s = s.replace(/\/(f|d)\/[A-Za-z0-9_-]{16,}/g, '/$1/[redacted]')
  s = s.replace(/((?:token|claim_token|code|invite)=)[^&\s]+/gi, '$1[redacted]')
  // Never persist the deployment origin, its host/IP, or the local preview address in the report.
  s = s.replace(/https?:\/\/[^\s"'<>`]+/g, (raw) => {
    try {
      const u = new URL(raw)
      const search = u.search.replace(/((?:token|claim_token|code|invite)=)[^&]+/gi, '$1[redacted]')
      return '<origin>' + u.pathname + search
    } catch {
      return '<redacted-url>'
    }
  })
  s = s.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<redacted-host>')
  return s
}
function attachDiagnostics(page) {
  page.on('console', (msg) => {
    const type = msg.type()
    if (type === 'error') {
      bucket.consoleErrors.push({ text: redact(msg.text()).slice(0, 500), location: redact(msg.location()?.url || '') })
    } else if (type === 'warning') {
      const t = redact(msg.text()).slice(0, 300)
      if (!/Download the React DevTools/i.test(t)) bucket.consoleWarnings.push(t)
    }
  })
  page.on('pageerror', (err) => {
    bucket.pageErrors.push(redact(err?.stack || err?.message || err).slice(0, 1200))
  })
  page.on('response', (res) => {
    const status = res.status()
    if (status >= 400) {
      bucket.httpErrors.push({ status, method: res.request().method(), url: redact(res.url()), resourceType: res.request().resourceType() })
    }
  })
  page.on('requestfailed', (req) => {
    const err = req.failure()?.errorText || 'unknown'
    if (/ERR_ABORTED|NS_BINDING_ABORTED/i.test(err)) return // normal on navigation / closing a modal
    bucket.requestFailures.push({ url: redact(req.url()), method: req.method(), error: err })
  })
}

function settle(page, ms = 650) {
  return page.waitForTimeout(ms)
}
async function waitForApp(page) {
  try {
    await page.waitForLoadState('networkidle', { timeout: 8000 })
  } catch {
    /* long-polling endpoints may keep the network busy; continue */
  }
  try {
    await page.waitForFunction(() => !document.querySelector('.skeleton'), null, { timeout: 14000 })
  } catch {
    /* page may legitimately keep a skeleton for an unavailable block; capture it and report */
  }
}
async function waitForImages(page, maxMs = 3500) {
  await page
    .evaluate((limit) => {
      const imgs = Array.from(document.images).filter((i) => !i.complete)
      return Promise.race([
        Promise.all(
          imgs.map(
            (i) =>
              new Promise((resolve) => {
                i.addEventListener('load', resolve, { once: true })
                i.addEventListener('error', resolve, { once: true })
              }),
          ),
        ),
        new Promise((resolve) => setTimeout(resolve, limit)),
      ])
    }, maxMs)
    .catch(() => {})
}

function expectedHttpError(stepName, e) {
  // Logged-out contexts always probe /auth/me once (it answers 401 by design).
  if (stepName === 'login' && e.status === 401 && /\/api\/v1\/auth\/me$/.test(e.url.split('?')[0])) return true
  return false
}
function expectedConsoleError(stepName, e) {
  return stepName === 'login' && /\/api\/v1\/auth\/me$/.test(e.location || '') && /\b401\b/.test(e.text || '')
}

function shouldRun(name) {
  if (ONLY.length === 0) return true
  return ONLY.some((f) => name.includes(f))
}

async function captureStep(page, vpName, name, route, opts = {}) {
  if (!shouldRun(name)) return null
  resetBucket()
  const started = Date.now()
  const step = { name, viewport: vpName, route: redact(opts.displayRoute || route), screenshot: `docs/evidence/ui/${name}-${vpName}.png`, status: 'ok' }
  try {
    // A gateway error (e.g. 502 while the API/nginx is restarting during a deploy) returns a
    // normal HTML response instead of throwing. Retry the navigation, and fail the step if the
    // document still is not the app — otherwise the script would happily screenshot an error page.
    let nav = null
    let attempts = 0
    while (attempts < 3) {
      attempts += 1
      resetBucket()
      try {
        nav = await page.goto(BASE + route, { waitUntil: 'domcontentloaded', timeout: 30000 })
      } catch (err) {
        nav = null
        if (attempts < 3) {
          await settle(page, 2500)
          continue
        }
        throw err
      }
      const code = nav?.status() ?? 0
      if (code >= 500 && attempts < 3) {
        await settle(page, 2500)
        continue
      }
      break
    }
    if (attempts > 1) step.navigationAttempts = attempts
    const navStatus = nav?.status() ?? 0
    if (!nav || navStatus >= 400) {
      throw new Error(`navigation to ${step.route} returned HTTP ${navStatus || 'no response'}`)
    }
    await waitForApp(page)
    await settle(page, opts.waitMs ?? 700)
    if (opts.prepare) {
      await opts.prepare(page)
    }
    await waitForImages(page, opts.imageWaitMs ?? 3000)
    await settle(page, 350)
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {})
    await settle(page, 150)

    await page.screenshot({ path: path.join(evidenceDir, `${name}-${vpName}.png`), fullPage: false })

    const meta = await page.evaluate(() => ({
      title: document.title,
      h1: document.querySelector('h1')?.textContent?.trim()?.slice(0, 140) || null,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      bodyTextLength: document.body.innerText.length,
      dialogs: document.querySelectorAll('[role="dialog"]').length,
    }))
    step.title = meta.title
    step.h1 = meta.h1
    step.scrollWidth = meta.scrollWidth
    step.innerWidth = meta.innerWidth
    step.overflow = Math.max(0, meta.scrollWidth - meta.innerWidth)
    step.dialogs = meta.dialogs
    step.url = redact(new URL(page.url()).pathname + new URL(page.url()).search)

    await settle(page, 350) // collect any console errors that arrive just after paint
    step.consoleErrors = bucket.consoleErrors.filter((e) => !expectedConsoleError(name, e))
    step.expectedConsoleErrors = bucket.consoleErrors.length - step.consoleErrors.length
    step.pageErrors = bucket.pageErrors
    step.httpErrors = bucket.httpErrors.filter((e) => !expectedHttpError(name, e))
    step.expectedHttpErrors = bucket.httpErrors.filter((e) => expectedHttpError(name, e))
    step.requestFailures = bucket.requestFailures
    step.consoleWarnings = bucket.consoleWarnings.slice(0, 10)
    step.durationMs = Date.now() - started
  } catch (err) {
    step.status = 'failed'
    step.error = redact(err?.message || err).slice(0, 900)
    step.durationMs = Date.now() - started
    try {
      await page.screenshot({ path: path.join(evidenceDir, `${name}-${vpName}.png`), fullPage: false })
    } catch {
      step.screenshot = null
    }
    step.consoleErrors = bucket.consoleErrors
    step.pageErrors = bucket.pageErrors
    step.httpErrors = bucket.httpErrors
    step.requestFailures = bucket.requestFailures
  }
  report.steps.push(step)
  const issues = (step.consoleErrors?.length || 0) + (step.pageErrors?.length || 0) + (step.httpErrors?.length || 0) + (step.requestFailures?.length || 0) + (step.status === 'failed' ? 1 : 0) + (step.overflow > 1 ? 1 : 0)
  console.log(`[${step.status === 'ok' ? (issues ? 'WARN' : ' OK ') : 'FAIL'}] ${vpName.padEnd(7)} ${name.padEnd(24)} ${String(step.durationMs).padStart(5)}ms  overflow=${step.overflow ?? '?'}${step.status === 'failed' ? `  ${step.error}` : ''}`)
  return step
}

/* ------------------------------------------------------------------ API helpers */
async function apiJson(context, method, apiPath, { data, csrf } = {}) {
  const headers = { Accept: 'application/json' }
  if (csrf) headers['X-CSRF-Token'] = csrf
  if (data !== undefined) headers['Content-Type'] = 'application/json'
  const res = await context.request.fetch(BASE + '/api/v1' + apiPath, { method, headers, data: data === undefined ? undefined : JSON.stringify(data), timeout: 30000 })
  let json = null
  try {
    json = await res.json()
  } catch {
    /* non-JSON */
  }
  return { ok: res.ok(), status: res.status(), json }
}

async function loginThroughUi(context, page) {
  await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded', timeout: 30000 })
  await waitForApp(page)
  await settle(page, 700)
  await page.fill('#login-email', account.email)
  await page.fill('#login-password', account.password)
  const submit = page.locator('form button[type="submit"]').first()
  await submit.click()
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 25000 })
  await waitForApp(page)
  await settle(page, 800)
  const me = await apiJson(context, 'GET', '/auth/me')
  if (!me.ok || !me.json?.csrf_token) throw new Error(`login did not establish an API session (auth/me HTTP ${me.status})`)
  return me.json
}

async function prepareFixtures(context, me) {
  const fx = { csrf: me.csrf_token, deviceId: null, albumId: null, tempAlbumId: null, shareD: null, shareF: null, assetIds: [] }
  const meUser = me.user || {}
  fx.userId = meUser.id || null

  const dev = await apiJson(context, 'GET', '/devices')
  const devices = Array.isArray(dev.json?.items) ? dev.json.items : []
  const preferred = devices.find((d) => d.role === 'owner') || devices.find((d) => d.role === 'manager') || devices[0]
  fx.deviceId = preferred?.id || null
  fx.deviceName = preferred?.name || null

  // Temp share links so the public /f and /d pages can be exercised against real data.
  if (fx.deviceId) {
    for (const [mode, key, label] of [
      ['d', 'shareD', '客厅的相框'],
      ['f', 'shareF', '来自家人的留言'],
    ]) {
      const r = await apiJson(context, 'POST', `/devices/${fx.deviceId}/share-links`, {
        csrf: fx.csrf,
        data: { mode, label, expires_in_days: 1, max_uses: 50 },
      })
      if (r.ok && r.json?.token) {
        fx[key] = { id: r.json.id, token: r.json.token }
      } else {
        notes.push(`Could not create temporary ${mode} share link (HTTP ${r.status}: ${r.json?.error?.code || 'unknown'}); public ${mode} route will be skipped.`)
      }
    }
  } else {
    notes.push('No device available for the QA account; device-detail and public share pages were skipped.')
  }

  // Existing album, or a temporary one with a few photos so /albums/:id is captured with real data.
  const albums = await apiJson(context, 'GET', '/albums')
  const albumItems = Array.isArray(albums.json?.items) ? albums.json.items : []
  if (albumItems.length > 0) {
    fx.albumId = albumItems[0].id
  } else {
    const media = await apiJson(context, 'GET', '/media?limit=5')
    fx.assetIds = (media.json?.items || []).map((a) => a.id).filter(Boolean).slice(0, 3)
    const created = await apiJson(context, 'POST', '/albums', { csrf: fx.csrf, data: { name: '周末的海边', description: '周末海边随手拍的照片，收进相册留给客厅的相框轮播。' } })
    if (created.ok && created.json?.id) {
      fx.tempAlbumId = created.json.id
      fx.albumId = created.json.id
      if (fx.assetIds.length > 0) {
        const added = await apiJson(context, 'POST', `/albums/${fx.albumId}/items`, { csrf: fx.csrf, data: { asset_ids: fx.assetIds } })
        if (!added.ok) notes.push(`Temporary album created but adding items failed (HTTP ${added.status}).`)
      }
    } else {
      notes.push(`No albums exist and temporary album creation failed (HTTP ${created.status}: ${created.json?.error?.code || 'unknown'}); album-detail screenshot skipped.`)
    }
  }
  return fx
}

async function cleanupFixtures(context, fx) {
  if (!fx) return
  // CSRF tokens are per-session: the retained context may be the mobile one, whose token differs
  // from the desktop session that created the fixtures. Refresh it from this context's /auth/me.
  try {
    const fresh = await apiJson(context, 'GET', '/auth/me')
    if (fresh.ok && fresh.json?.csrf_token) fx.csrf = fresh.json.csrf_token
  } catch {
    /* keep the previous token */
  }
  const del = async (label, apiPath) => {
    try {
      const r = await apiJson(context, 'DELETE', apiPath, { csrf: fx.csrf })
      report.cleanup.push({ action: label, ok: r.ok, status: r.status })
    } catch (err) {
      report.cleanup.push({ action: label, ok: false, error: redact(err?.message || err).slice(0, 200) })
    }
  }
  if (fx.shareD) await del('revoke temporary d share link', `/devices/${fx.deviceId}/share-links/${fx.shareD.id}`)
  if (fx.shareF) await del('revoke temporary f share link', `/devices/${fx.deviceId}/share-links/${fx.shareF.id}`)
  if (fx.deviceId && (fx.shareD || fx.shareF)) {
    // Verify independently that no temporary link is still active.
    try {
      const list = await apiJson(context, 'GET', `/devices/${fx.deviceId}/share-links`)
      const items = Array.isArray(list.json?.items) ? list.json.items : []
      for (const [key, mode] of [
        ['shareD', 'd'],
        ['shareF', 'f'],
      ]) {
        if (!fx[key]) continue
        const found = items.find((l) => l.id === fx[key].id)
        const revoked = !found || found.enabled === false
        report.cleanup.push({ action: `verify temporary ${mode} share link revoked`, ok: revoked, status: list.status, detail: revoked ? (found ? 'enabled=false (row retained, soft-disabled)' : 'not listed') : 'STILL ENABLED' })
      }
    } catch (err) {
      report.cleanup.push({ action: 'verify temporary share links revoked', ok: false, error: redact(err?.message || err).slice(0, 200) })
    }
  }
  if (fx.tempAlbumId) {
    // Historical bug (fixed by the backend on 2026-12-22): DELETE /albums/{id} used to return 500
    // while album_items existed. Emptying first keeps cleanup robust on older deployments; the
    // regression itself is covered by scripts/ui-journey-album.mjs against a non-empty album.
    try {
      const detail = await apiJson(context, 'GET', `/albums/${fx.tempAlbumId}`)
      const items = Array.isArray(detail.json?.items) ? detail.json.items : []
      for (const item of items) {
        if (item?.id) await apiJson(context, 'DELETE', `/albums/${fx.tempAlbumId}/items/${item.id}`, { csrf: fx.csrf })
      }
    } catch (err) {
      report.cleanup.push({ action: 'empty temporary album before delete', ok: false, error: redact(err?.message || err).slice(0, 200) })
    }
    await del('delete temporary album', `/albums/${fx.tempAlbumId}`)
    try {
      const check = await apiJson(context, 'GET', `/albums/${fx.tempAlbumId}`)
      report.cleanup.push({ action: 'verify temporary album removed (GET returns 404)', ok: check.status === 404, status: check.status })
    } catch (err) {
      report.cleanup.push({ action: 'verify temporary album removed', ok: false, error: redact(err?.message || err).slice(0, 200) })
    }
  }
}

/* ------------------------------------------------------------------ route plans */
function buildPlan(vp, fx) {
  const adminTabs = vp === 'desktop'
    ? ['users', 'audit', 'integrations', 'firmware', 'content', 'settings']
    : ['users', 'integrations', 'firmware']
  const accountTabs = vp === 'desktop' ? ['dates', 'developer', 'sources'] : ['developer']
  const deviceTabs = vp === 'desktop' ? ['config', 'share', 'data'] : ['config', 'share']
  const steps = []
  steps.push({ name: 'home', route: '/' })
  steps.push({ name: 'gallery', route: '/gallery' })
  steps.push({
    name: 'gallery-detail',
    route: '/gallery',
    prepare: async (page) => {
      const card = page.locator('button[aria-label^="查看 "]').first()
      await card.waitFor({ state: 'visible', timeout: 10000 })
      await card.click()
      await page.waitForSelector('[role="dialog"]', { timeout: 10000 })
      await settle(page, 900)
      await waitForImages(page, 2500)
    },
  })
  steps.push({ name: 'albums', route: '/albums' })
  if (fx.albumId) steps.push({ name: 'albums-detail', route: `/albums/${fx.albumId}` })
  steps.push({
    name: 'studio',
    route: '/studio',
    prepare: async (page) => {
      await page.waitForFunction(
        () => {
          const img = document.querySelector('section[aria-label="E6 实时预览"] img')
          return !!img && img.complete && img.naturalWidth > 0
        },
        null,
        { timeout: 26000 },
      )
      await settle(page, 500)
    },
    imageWaitMs: 2000,
  })
  steps.push({ name: 'devices', route: '/devices' })
  if (fx.deviceId) {
    steps.push({ name: 'device-detail', route: `/devices/${fx.deviceId}` })
    for (const tab of deviceTabs) steps.push({ name: `device-${tab}`, route: `/devices/${fx.deviceId}?tab=${tab}` })
  }
  steps.push({ name: 'pair', route: '/pair' })
  steps.push({ name: 'account', route: '/account' })
  for (const tab of accountTabs) steps.push({ name: `account-${tab}`, route: `/account?tab=${tab}` })
  steps.push({ name: 'ai', route: '/ai' })
  steps.push({ name: 'ai-create', route: '/ai?tab=create' })
  steps.push({ name: 'ai-tts', route: '/ai?tab=tts' })
  steps.push({ name: 'admin', route: '/admin' })
  for (const tab of adminTabs) {
    const name = tab === 'content' ? 'admin-content' : `admin-${tab}`
    steps.push({ name, route: `/admin?tab=${tab}` })
  }
  if (fx.shareF) steps.push({ name: 'guest-upload', route: `/f/${fx.shareF.token}`, displayRoute: '/f/[redacted]' })
  if (fx.shareD) steps.push({ name: 'public-device', route: `/d/${fx.shareD.token}`, displayRoute: '/d/[redacted]', waitMs: 1200 })
  steps.push({ name: 'not-found', route: '/this-page-does-not-exist' })
  return steps
}

/* ----------------------------------------------------------------------- main */
let account = null
try {
  if (!ACCOUNT_FILE) throw new Error('PP_QA_ACCOUNT_FILE is not set')
  const raw = fs.readFileSync(ACCOUNT_FILE, 'utf8').replace(/^\uFEFF/, '')
  account = JSON.parse(raw)
  if (!account.email || !account.password) throw new Error('account JSON is missing email/password')
} catch (err) {
  console.error(`Unable to read QA account file (${ACCOUNT_FILE}): ${err.message}`)
  process.exit(2)
}

fs.mkdirSync(evidenceDir, { recursive: true })

const browser = await chromium.launch({ headless: true })
report.browser = `Chromium ${browser.version()}`
let fx = null
const openContexts = []
let activeContext = null

try {
  for (const vp of VIEWPORTS) {
    const def = VP_DEFS[vp]
    if (!def) {
      notes.push(`Unknown viewport "${vp}" — skipped.`)
      continue
    }
    report.viewports.push({ id: vp, width: def.width, height: def.height, isMobile: def.isMobile, hasTouch: def.hasTouch, deviceScaleFactor: def.deviceScaleFactor })
    const context = await browser.newContext({
      viewport: { width: def.width, height: def.height },
      isMobile: def.isMobile,
      hasTouch: def.hasTouch,
      deviceScaleFactor: def.deviceScaleFactor,
      ignoreHTTPSErrors: true,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      reducedMotion: 'reduce',
    })
    const page = await context.newPage()
    openContexts.push(context)
    attachDiagnostics(page)

    // 1) unauthenticated login screen
    const loginStep = await captureStep(page, vp, 'login', '/login', { waitMs: 900 })
    let me = null
    try {
      me = await loginThroughUi(context, page)
      report.login = { ...(report.login || {}), [vp]: { ok: true, userId: me.user?.id || null, role: me.user?.role || null } }
    } catch (err) {
      report.login = { ...(report.login || {}), [vp]: { ok: false, error: redact(err?.message || err).slice(0, 400) } }
      console.error(`login failed for ${vp}: ${redact(err?.message || err).slice(0, 300)}`)
      continue
    }
    activeContext = context
    if (loginStep) {
      // The login screen stays useful even when redirect happened quickly; already captured before typing.
    }

    if (!fx) {
      fx = await prepareFixtures(context, me)
      report.fixtures = {
        deviceIdPresent: !!fx.deviceId,
        albumIdPresent: !!fx.albumId,
        temporaryAlbum: !!fx.tempAlbumId,
        publicUploadLink: !!fx.shareF,
        publicShowcaseLink: !!fx.shareD,
      }
    } else {
      // Share links and album already created by the desktop pass; the mobile context only needs csrf for cleanup if desktop failed midway.
      fx = { ...fx, csrf: fx.csrf || me.csrf_token }
    }

    const plan = buildPlan(vp, fx)
    for (const step of plan) {
      await captureStep(page, vp, step.name, step.route, { prepare: step.prepare, displayRoute: step.displayRoute, waitMs: step.waitMs, imageWaitMs: step.imageWaitMs })
    }
    console.log(`— ${vp} pass complete —`)
  }
} catch (err) {
  notes.push(`QA run interrupted: ${redact(err?.stack || err).slice(0, 900)}`)
  console.error('QA run error:', redact(err?.stack || err).slice(0, 900))
} finally {
  // Clean up temporary share links / album using the desktop context's session when available.
  if (fx && activeContext) {
    try {
      await cleanupFixtures(activeContext, fx)
    } catch (err) {
      report.cleanup.push({ action: 'cleanup', ok: false, error: redact(err?.message || err).slice(0, 300) })
    }
  }
  for (const ctx of openContexts) await ctx.close().catch(() => {})
  await browser.close().catch(() => {})
}

/* ------------------------------------------------------------------- summary */
const steps = report.steps
const sum = {
  stepsTotal: steps.length,
  stepsOk: steps.filter((s) => s.status === 'ok').length,
  stepsFailed: steps.filter((s) => s.status === 'failed').length,
  screenshots: steps.filter((s) => s.screenshot && s.status === 'ok').length,
  consoleErrors: steps.reduce((n, s) => n + (s.consoleErrors?.length || 0), 0),
  pageErrors: steps.reduce((n, s) => n + (s.pageErrors?.length || 0), 0),
  httpErrors: steps.reduce((n, s) => n + (s.httpErrors?.length || 0), 0),
  expectedAuthProbes: steps.reduce((n, s) => n + (s.expectedHttpErrors?.length || 0), 0),
  requestFailures: steps.reduce((n, s) => n + (s.requestFailures?.length || 0), 0),
  cleanupActions: report.cleanup.length,
  cleanupFailures: report.cleanup.filter((c) => c.ok !== true).length,
  overflowViolations: steps.filter((s) => typeof s.overflow === 'number' && s.overflow > 1).map((s) => ({ name: s.name, viewport: s.viewport, overflow: s.overflow, scrollWidth: s.scrollWidth, innerWidth: s.innerWidth })),
  stepsWithIssues: [],
}
for (const s of steps) {
  const issueCount = (s.consoleErrors?.length || 0) + (s.pageErrors?.length || 0) + (s.httpErrors?.length || 0) + (s.requestFailures?.length || 0) + (s.status === 'failed' ? 1 : 0) + (s.overflow > 1 ? 1 : 0)
  if (issueCount > 0) sum.stepsWithIssues.push({ name: s.name, viewport: s.viewport, issues: issueCount })
}
report.summary = sum
report.finishedAt = new Date().toISOString()
report.durationMs = new Date(report.finishedAt).getTime() - new Date(report.generatedAt).getTime()
report.status = sum.stepsFailed === 0 && sum.consoleErrors === 0 && sum.pageErrors === 0 && sum.httpErrors === 0 && sum.requestFailures === 0 && sum.overflowViolations.length === 0 && sum.cleanupFailures === 0 ? 'passed' : 'needs-attention'

const reportPath = path.join(evidenceDir, 'qa-report.json')
// Final safety net: walk every string so nothing sensitive (host/IP, account path, tokens) can leak
// even through fields added later. The report is the only artifact written here.
const safeReport = JSON.parse(JSON.stringify(report), (_key, value) => (typeof value === 'string' ? redact(value) : value))
fs.writeFileSync(reportPath, JSON.stringify(safeReport, null, 2), 'utf8')

console.log('\n================ UI QA SUMMARY ================')
console.log(JSON.stringify({ status: report.status, ...sum, overflowViolations: sum.overflowViolations }, null, 2))
console.log(`report: ${reportPath}`)
console.log(`screenshots: ${evidenceDir}`)
if (notes.length) console.log('notes:', notes)
if (report.cleanup.length) console.log('cleanup:', report.cleanup)
process.exitCode = report.status === 'passed' ? 0 : 1
