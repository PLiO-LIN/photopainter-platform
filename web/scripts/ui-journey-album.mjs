#!/usr/bin/env node
/**
 * PhotoPainter UI journey — album lifecycle regression check.
 *
 * Exercises through the real browser UI against the deployed site:
 *   login → 相册 → 新建相册 → 从图库添加 2 张照片 → 删除相册（非空）→ 确认 → 回到 /albums
 * and verifies via the API that the non-empty album DELETE returned 200 and the album is gone (404).
 *
 * This is the regression check for the backend bug found 2026-12-22 where deleting a non-empty
 * album returned 500 (FK album_items_album_id_fkey). Lead fixed the backend; this proves the fix
 * through the actual UI. It is intentionally separate from ui-qa.mjs (which is read-only apart from
 * temporary fixtures).
 *
 * Usage:  PP_QA_BASE=<live-origin> npm run qa:journey
 * Env:    PP_QA_BASE (default http://127.0.0.1:4173), PP_QA_ACCOUNT_FILE (same as ui-qa.mjs)
 *
 * Privacy: password is read from the account file and typed into the login form, never logged or
 * persisted. The report is sanitized: origin/IP, account file path and tokens are never written.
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

function redact(value) {
  let s = String(value ?? '')
  s = s.replace(/ppshare_[A-Za-z0-9_-]+/g, 'ppshare_[redacted]')
  s = s.replace(/\/(f|d)\/[A-Za-z0-9_-]{16,}/g, '/$1/[redacted]')
  s = s.replace(/((?:token|claim_token|code|invite|password)=)[^&\s]+/gi, '$1[redacted]')
  s = s.replace(/https?:\/\/[^\s"'<>`]+/g, (raw) => {
    try {
      const u = new URL(raw)
      const search = u.search.replace(/((?:token|claim_token|code|invite|password)=)[^&]+/gi, '$1[redacted]')
      return '<origin>' + u.pathname + search
    } catch {
      return '<redacted-url>'
    }
  })
  s = s.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<redacted-host>')
  return s
}

function apiPath(url) {
  try {
    return new URL(url).pathname
  } catch {
    return redact(url)
  }
}

const report = {
  generatedAt: new Date().toISOString(),
  target: 'live deployment (origin read from PP_QA_BASE, intentionally not persisted here)',
  browser: null,
  viewport: 'desktop 1440×1000',
  result: 'failed',
  checks: [],
  steps: [],
  network: [],
  httpErrors: [],
  expectedHttpErrors: [],
  consoleErrors: [],
  expectedConsoleErrors: [],
  pageErrors: [],
  requestFailures: [],
  cleanup: [],
  notes: [],
}
const checks = report.checks
function check(name, ok, detail) {
  checks.push({ name, ok: !!ok, detail: detail === undefined ? undefined : redact(detail) })
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`)
}
function step(name, ok, detail) {
  report.steps.push({ name, ok: !!ok, detail: detail === undefined ? undefined : redact(detail) })
  console.log(`  step ${ok ? 'ok' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

let account = null
try {
  if (!ACCOUNT_FILE) throw new Error('PP_QA_ACCOUNT_FILE is not set')
  account = JSON.parse(fs.readFileSync(ACCOUNT_FILE, 'utf8').replace(/^\uFEFF/, ''))
  if (!account.email || !account.password) throw new Error('missing email/password')
} catch (err) {
  console.error(`Unable to read QA account file (path redacted): ${err.message}`)
  process.exit(2)
}
fs.mkdirSync(evidenceDir, { recursive: true })

const albumName = '海边的傍晚'
const albumDescription = '傍晚在海边散步时拍下的几张照片，收进相册留个纪念。'
let albumId = null
let deleted = false
let expected404Path = null
let deleteStatus = null
let csrf = null
let loggedIn = false

const browser = await chromium.launch({ headless: true })
report.browser = `Chromium ${browser.version()}`
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  isMobile: false,
  hasTouch: false,
  deviceScaleFactor: 1,
  ignoreHTTPSErrors: true,
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
  reducedMotion: 'reduce',
})
const page = await context.newPage()

function isExpectedHttp(method, pathname, status) {
  if (deleted && method === 'GET' && pathname === expected404Path && status === 404) return true
  // Logged-out AuthProvider always probes /auth/me once; 401 is the designed answer before login.
  if (!loggedIn && method === 'GET' && pathname === '/api/v1/auth/me' && status === 401) return true
  return false
}
page.on('console', (msg) => {
  if (msg.type() !== 'error') return
  const location = msg.location()?.url || ''
  const text = msg.text()
  if (deleted && /\/api\/v1\/albums\/[0-9a-f-]{36}$/.test(apiPath(location)) && /\b404\b/.test(text)) {
    report.expectedConsoleErrors.push({ text: redact(text), location: redact(location) })
  } else if (!loggedIn && apiPath(location) === '/api/v1/auth/me' && /\b401\b/.test(text)) {
    report.expectedConsoleErrors.push({ text: redact(text), location: redact(location) })
  } else {
    report.consoleErrors.push({ text: redact(text).slice(0, 600), location: redact(location) })
  }
})
page.on('pageerror', (err) => report.pageErrors.push(redact(err?.stack || err?.message || err).slice(0, 1200)))
page.on('requestfailed', (req) => {
  const err = req.failure()?.errorText || 'unknown'
  if (/ERR_ABORTED|NS_BINDING_ABORTED/i.test(err)) return
  report.requestFailures.push({ method: req.method(), path: redact(apiPath(req.url())), error: err })
})
page.on('response', (res) => {
  const req = res.request()
  const method = req.method()
  const url = res.url()
  const pathname = apiPath(url)
  const status = res.status()
  if (/^\/api\/v1\//.test(pathname)) {
    if (['POST', 'PATCH', 'DELETE'].includes(method) || /\/albums(\/|$)/.test(pathname)) {
      // Only record album-related reads/mutations in the journey network evidence.
      if (/\/albums(\/|$)/.test(pathname)) report.network.push({ method, path: redact(pathname), status })
    }
  }
  if (status >= 400) {
    if (isExpectedHttp(method, pathname, status)) {
      const note =
        method === 'GET' && pathname === '/api/v1/auth/me' && status === 401
          ? 'logged-out /auth/me probe before UI login (the designed 401, excluded from errors)'
          : 'intentional verification GET after deleting the album (the designed 404, excluded from errors)'
      report.expectedHttpErrors.push({ method, path: redact(pathname), status, note })
    }
    else report.httpErrors.push({ method, path: redact(pathname), status })
  }
})

const shot = async (name) => {
  const rel = `docs/evidence/ui/${name}.png`
  await page.screenshot({ path: path.join(evidenceDir, `${name}.png`), fullPage: false })
  return rel
}
async function settle(ms = 600) {
  await page.waitForTimeout(ms)
}
async function waitForApp() {
  try {
    await page.waitForLoadState('networkidle', { timeout: 8000 })
  } catch {
    /* polling may keep network busy */
  }
  try {
    await page.waitForFunction(() => !document.querySelector('.skeleton'), null, { timeout: 14000 })
  } catch {
    /* ignore */
  }
}
async function api(method, apiPathStr, data) {
  const headers = { Accept: 'application/json' }
  if (csrf && method !== 'GET') headers['X-CSRF-Token'] = csrf
  if (data !== undefined) headers['Content-Type'] = 'application/json'
  const res = await context.request.fetch(BASE + '/api/v1' + apiPathStr, {
    method,
    headers,
    data: data === undefined ? undefined : JSON.stringify(data),
    timeout: 30000,
  })
  let json = null
  try {
    json = await res.json()
  } catch {
    /* non-JSON */
  }
  return { status: res.status(), ok: res.ok(), json }
}

function screenshotList() {
  return report.steps.filter((s) => s.screenshot).map((s) => s.screenshot)
}

try {
  /* ---------------------------------------------------------------- login */
  await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded', timeout: 30000 })
  await waitForApp()
  await settle(700)
  await page.fill('#login-email', account.email)
  await page.fill('#login-password', account.password)
  await page.locator('form button[type="submit"]').first().click()
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 25000 })
  await waitForApp()
  await settle(700)
  const me = await api('GET', '/auth/me')
  csrf = me.json?.csrf_token || null
  loggedIn = me.ok && !!csrf
  check('login: UI form establishes an authenticated session', loggedIn, `GET /api/v1/auth/me → ${me.status}`)
  if (!loggedIn) throw new Error('login did not establish an API session')

  /* ------------------------------------------------------------- /albums */
  const listResp = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/albums' && r.request().method() === 'GET')
  await page.goto(BASE + '/albums', { waitUntil: 'domcontentloaded', timeout: 30000 })
  await waitForApp()
  await listResp.catch(() => {})
  await settle(700)
  await page.getByRole('heading', { name: '相册', exact: true }).first().waitFor({ timeout: 10000 })
  report.steps.push({ name: 'open albums page', ok: true, screenshot: await shot('journey-album-01-list-before') })

  /* ---------------------------------------------------------- create album */
  await page.getByRole('button', { name: '新建相册', exact: true }).first().click()
  const createDialog = page.getByRole('dialog').filter({ has: page.locator('#album-name') })
  await createDialog.waitFor({ state: 'visible', timeout: 10000 })
  await page.locator('#album-name').fill(albumName)
  await page.locator('#album-description').fill(albumDescription)
  await settle(250)
  const createShot = await shot('journey-album-02-create-modal')
  report.steps.push({ name: 'open create-album modal and fill name/description', ok: true, screenshot: createShot })

  const createRespPromise = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/albums' && r.request().method() === 'POST')
  await createDialog.getByRole('button', { name: '创建相册', exact: true }).click()
  const createResp = await createRespPromise
  if (createResp.ok()) {
    try {
      albumId = (await createResp.json()).id || null
    } catch {
      /* fall back to URL below */
    }
  }
  await page.waitForURL((u) => /^\/albums\/[0-9a-f-]{36}$/i.test(u.pathname), { timeout: 20000 })
  if (!albumId) albumId = new URL(page.url()).pathname.split('/').pop()
  await waitForApp()
  await settle(1000)
  check('create album: POST /api/v1/albums returns 201', createResp.status() === 201 && !!albumId, `status ${createResp.status()}, album id captured=${!!albumId}`)
  check('album detail route renders (no /api/v1/albums/ 404)', (await page.getByRole('heading', { name: albumName, exact: true }).count()) > 0, `URL ${redact(new URL(page.url()).pathname)}`)

  /* ------------------------------------------------------- add two photos */
  await page.getByRole('button', { name: '添加照片', exact: true }).first().click()
  const pickerDialog = page.getByRole('dialog').filter({ hasText: '从图库添加照片' })
  await pickerDialog.waitFor({ state: 'visible', timeout: 10000 })
  const optionButtons = pickerDialog.locator('button[aria-label^="选择 "]')
  await optionButtons.first().waitFor({ state: 'visible', timeout: 15000 })
  const optionCount = await optionButtons.count()
  check('photo picker lists candidate photos', optionCount >= 2, `${optionCount} candidates`)
  if (optionCount < 2) throw new Error(`need at least 2 candidate photos, found ${optionCount}`)
  await optionButtons.nth(0).click()
  // After selecting the first photo its label becomes "取消选择 …", so `.first()` now points at
  // the next unselected candidate.
  const secondOption = pickerDialog.locator('button[aria-label^="选择 "]').first()
  await secondOption.waitFor({ state: 'visible', timeout: 8000 })
  await secondOption.click()
  await settle(300)
  const addButton = pickerDialog.getByRole('button', { name: /加入相册/ })
  await addButton.waitFor({ state: 'visible', timeout: 8000 })
  const addLabel = await addButton.innerText()
  report.steps.push({ name: 'photo picker: select 2 photos', ok: true, screenshot: await shot('journey-album-03-picker') })
  check('photo picker: 2 photos selected and confirm enabled', /2/.test(addLabel) && (await addButton.isEnabled()), `button label: ${addLabel.trim()}`)

  const addRespPromise = page.waitForResponse(
    (r) => /^\/api\/v1\/albums\/[0-9a-f-]{36}\/items$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST',
  )
  await addButton.click()
  const addResp = await addRespPromise
  let addedJson = null
  try {
    addedJson = await addResp.json()
  } catch {
    /* ignore */
  }
  await pickerDialog.waitFor({ state: 'detached', timeout: 15000 }).catch(async () => {
    await pickerDialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
  })
  await waitForApp()
  await settle(800)
  check('add photos: POST /albums/{id}/items returns 200 and item_count=2', addResp.status() === 200 && addedJson?.item_count === 2, `status ${addResp.status()}, item_count ${addedJson?.item_count}`)

  const detailAfterAdd = await api('GET', `/albums/${albumId}`)
  const itemNames = (detailAfterAdd.json?.items || []).map((it) => it.title || it.id)
  check('album detail shows 2 photos persisted', detailAfterAdd.status === 200 && detailAfterAdd.json?.item_count === 2 && (detailAfterAdd.json?.items || []).length === 2, `GET /albums/{id} → ${detailAfterAdd.status}, item_count ${detailAfterAdd.json?.item_count}`)
  await page.getByText('2 张照片', { exact: false }).first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {})
  await settle(350)
  report.steps.push({ name: 'non-empty album detail (2 photos, ready to delete)', ok: true, screenshot: await shot('journey-album-04-two-photos'), detail: `photos: ${itemNames.join(' / ')}` })

  /* ------------------------------------------------- delete non-empty album */
  await page.locator('button[aria-label="删除相册"]').first().click()
  const confirmDialog = page.getByRole('dialog').filter({ hasText: '删除相册' }).last()
  await confirmDialog.waitFor({ state: 'visible', timeout: 10000 })
  await settle(350)
  report.steps.push({ name: 'confirm dialog for deleting a non-empty album', ok: true, screenshot: await shot('journey-album-05-confirm') })
  const confirmButton = confirmDialog.getByRole('button', { name: '删除相册', exact: true })
  await confirmButton.waitFor({ state: 'visible', timeout: 8000 })
  const deleteRespPromise = page.waitForResponse(
    (r) => new RegExp(`^/api/v1/albums/${albumId}$`).test(new URL(r.url()).pathname) && r.request().method() === 'DELETE',
    { timeout: 20000 },
  )
  await confirmButton.click()
  const deleteResp = await deleteRespPromise
  deleteStatus = deleteResp.status()
  deleted = true
  expected404Path = `/api/v1/albums/${albumId}`
  check('delete non-empty album: DELETE /api/v1/albums/{id} returns 200 (was 500 before backend fix)', deleteStatus === 200, `status ${deleteStatus}`)
  await page.waitForURL((u) => u.pathname === '/albums', { timeout: 20000 })
  await waitForApp()
  await settle(900)
  const afterDeleteBody = await page.locator('body').innerText()
  report.steps.push({ name: 'redirected to /albums after deletion', ok: true, screenshot: await shot('journey-album-06-deleted') })
  check('UI navigates back to /albums after deletion', new URL(page.url()).pathname === '/albums', `URL ${new URL(page.url()).pathname}`)

  const detailAfterDelete = await api('GET', `/albums/${albumId}`)
  check('album is really gone: GET /api/v1/albums/{id} returns 404', detailAfterDelete.status === 404, `status ${detailAfterDelete.status}`)
  const listAfterDelete = await api('GET', '/albums')
  const stillListed = (listAfterDelete.json?.items || []).some((a) => a.id === albumId)
  check('album no longer appears in GET /api/v1/albums', listAfterDelete.status === 200 && !stillListed, `status ${listAfterDelete.status}, stillListed=${stillListed}`)
  report.notes.push('Expected responses excluded from errors: the logged-out GET /api/v1/auth/me 401 probe before login (recorded under expectedHttpErrors), and the post-delete GET /api/v1/albums/{id} 404 verification.')
  report.notes.push(`Toast/body after delete contained 相册已删除: ${/相册已删除/.test(afterDeleteBody)}`)
} catch (err) {
  report.notes.push(`Journey interrupted: ${redact(err?.stack || err).slice(0, 1000)}`)
  console.error('Journey error:', redact(err?.stack || err).slice(0, 1000))
} finally {
  /* --------------------------------------------------------------- cleanup */
  try {
    if (albumId && deleteStatus !== 200) {
      const detail = await api('GET', `/albums/${albumId}`)
      if (detail.status === 200) {
        for (const it of detail.json?.items || []) {
          await api('DELETE', `/albums/${albumId}/items/${it.id}`)
        }
      }
      const del = await api('DELETE', `/albums/${albumId}`)
      report.cleanup.push({ action: 'cleanup leftover journey album', ok: del.ok || del.status === 404, status: del.status })
    } else if (albumId) {
      report.cleanup.push({ action: 'journey album removed by the UI delete under test', ok: true })
    }
    if (albumId) {
      const verify = await api('GET', `/albums/${albumId}`)
      report.cleanup.push({ action: 'verify no journey album remains (GET 404)', ok: verify.status === 404, status: verify.status })
    }
    if (albumId && loggedIn) {
      const list = await api('GET', '/albums')
      const names = (list.json?.items || []).map((a) => a.name)
      report.cleanup.push({ action: 'verify no leftover "海边的傍晚" QA album', ok: !names.includes(albumName), detail: `albums count now ${names.length}` })
    }
  } catch (err) {
    report.cleanup.push({ action: 'cleanup', ok: false, error: redact(err?.message || err).slice(0, 300) })
  }
  await context.close().catch(() => {})
  await browser.close().catch(() => {})
}

/* ------------------------------------------------------------------ finalize */
const failedChecks = checks.filter((c) => !c.ok)
const cleanupFailed = report.cleanup.filter((c) => !c.ok)
report.result =
  failedChecks.length === 0 &&
  report.consoleErrors.length === 0 &&
  report.pageErrors.length === 0 &&
  report.httpErrors.length === 0 &&
  report.requestFailures.length === 0 &&
  cleanupFailed.length === 0
    ? 'passed'
    : 'failed'
report.finishedAt = new Date().toISOString()
report.durationMs = new Date(report.finishedAt).getTime() - new Date(report.generatedAt).getTime()
report.screenshots = screenshotList()
report.summary = {
  checks: checks.length,
  checksPassed: checks.length - failedChecks.length,
  checksFailed: failedChecks.length,
  consoleErrors: report.consoleErrors.length,
  pageErrors: report.pageErrors.length,
  httpErrors: report.httpErrors.length,
  requestFailures: report.requestFailures.length,
  cleanupOk: cleanupFailed.length === 0,
  keyResult: { nonEmptyAlbumDeleteStatus: deleteStatus, albumAfterDeleteStatus: deleted ? 404 : null },
}

const reportPath = path.join(evidenceDir, 'journey-album-report.json')
const safeReport = JSON.parse(JSON.stringify(report), (_k, v) => (typeof v === 'string' ? redact(v) : v))
fs.writeFileSync(reportPath, JSON.stringify(safeReport, null, 2), 'utf8')

console.log('\n================ ALBUM JOURNEY SUMMARY ================')
console.log(JSON.stringify({ result: report.result, ...report.summary }, null, 2))
console.log('report:', reportPath)
console.log('screenshots:', report.screenshots)
if (report.cleanup.length) console.log('cleanup:', report.cleanup)
if (report.notes.length) console.log('notes:', report.notes)
process.exitCode = report.result === 'passed' ? 0 : 1
