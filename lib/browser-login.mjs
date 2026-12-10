/**
 * Web login for SCNet.
 *
 * SCNet's website session is enough to read the existing API key and the
 * console quota. We launch a dedicated Edge/Chrome profile, let the user sign
 * in on the official page, and read cookies through the browser's DevTools
 * protocol. No cookie database decryption, extension, or password is involved.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'

import { ScnetConsole, ScnetConsoleError } from './console.js'

const ORIGIN = 'https://www.scnet.cn'
const TOKEN_PLAN_PAGE = `${ORIGIN}/ui/console/index.html#/llm/token-plan`
export const BROWSER_LOGIN_URL = `${ORIGIN}/ac/api/auth/loginSsoRedirect.action?originalUrl=${encodeURIComponent(TOKEN_PLAN_PAGE)}`
const HOSTS = new Set(['scnet.cn', '.scnet.cn', 'www.scnet.cn', '.www.scnet.cn'])
const LOGIN_TIMEOUT_MS = 5 * 60_000
const BROWSER_READY_MS = 30_000
const POLL_MS = 2_000

function safeProfileSegment(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 48)
}

export function profileKeyForAccount(accountId = '', label = '') {
  const raw = String(accountId || label || 'pending').trim()
  const readable = safeProfileSegment(raw)
  if (readable !== '') return readable
  return `profile-${createHash('sha256').update(raw).digest('hex').slice(0, 12)}`
}

/**
 * Magpie accounts are keyed by a user-supplied label. Two labels can sanitize
 * to the same readable slug, so append a short hash to keep profiles distinct.
 */
export function profileKeyForLabel(label = '') {
  const raw = String(label ?? '').trim() || 'account'
  const readable = safeProfileSegment(raw) || 'account'
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 10)
  return `${readable}-${hash}`
}

export function profileDirForAccount(rootDir, accountId = '', label = '') {
  return path.join(rootDir, profileKeyForAccount(accountId, label))
}

export function profileDirForLabel(rootDir, label = '') {
  return path.join(rootDir, profileKeyForLabel(label))
}

export class BrowserLoginError extends Error {
  constructor(message, code = 'BROWSER_LOGIN_FAILED') {
    super(message)
    this.name = 'BrowserLoginError'
    this.code = code
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function browserCandidates() {
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const localAppData = process.env.LOCALAPPDATA || ''
  return [
    { name: 'Microsoft Edge', exe: path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { name: 'Microsoft Edge', exe: path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { name: 'Microsoft Edge', exe: path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { name: 'Google Chrome', exe: path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe') },
    { name: 'Google Chrome', exe: path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe') },
    { name: 'Google Chrome', exe: path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') },
  ]
}

export function resolveBrowser() {
  if (process.platform !== 'win32') {
    throw new BrowserLoginError('网页登录目前支持 Windows 的 Edge 或 Chrome；其他系统请用本机导入或手动 Key。', 'UNSUPPORTED_PLATFORM')
  }
  for (const candidate of browserCandidates()) {
    try {
      if (fs.existsSync(candidate.exe)) return candidate
    } catch {
      // Try the next installation path.
    }
  }
  throw new BrowserLoginError('没有找到 Edge 或 Chrome，请先安装其中一个浏览器。', 'BROWSER_NOT_FOUND')
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

async function getJson(url, timeoutMs = 2_000) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}

async function waitForDebugger(port, isCancelled) {
  const deadline = Date.now() + BROWSER_READY_MS
  while (Date.now() < deadline) {
    if (isCancelled()) throw new BrowserLoginError('网页登录已取消', 'CANCELLED')
    try {
      return await getJson(`http://127.0.0.1:${port}/json/version`)
    } catch {
      await delay(400)
    }
  }
  throw new BrowserLoginError('浏览器启动超时，请重试。', 'BROWSER_TIMEOUT')
}

async function findPage(port, isCancelled) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (isCancelled()) throw new BrowserLoginError('网页登录已取消', 'CANCELLED')
    try {
      const pages = await getJson(`http://127.0.0.1:${port}/json/list`)
      const page = pages.find((entry) => entry.type === 'page' && entry.webSocketDebuggerUrl)
      if (page) return page
    } catch {
      // Browser is still starting.
    }
    await delay(400)
  }
  throw new BrowserLoginError('没有打开浏览器页面，请重试。', 'PAGE_NOT_FOUND')
}

function connectWebSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    const pending = new Map()
    let nextId = 0
    const close = () => {
      try { socket.close() } catch { /* already closed */ }
    }
    socket.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          return new Promise((done, fail) => {
            const id = ++nextId
            pending.set(id, { done, fail })
            socket.send(JSON.stringify({ id, method, params }))
          })
        },
        close,
      })
    }, { once: true })
    socket.addEventListener('error', () => reject(new BrowserLoginError('无法连接浏览器调试端口，请重试。', 'CDP_ERROR')), { once: true })
    socket.addEventListener('message', (event) => {
      let message
      try { message = JSON.parse(String(event.data)) } catch { return }
      if (!message.id || !pending.has(message.id)) return
      const task = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) task.fail(new BrowserLoginError(message.error.message || '浏览器调试命令失败', 'CDP_ERROR'))
      else task.done(message.result)
    })
    socket.addEventListener('close', () => {
      for (const task of pending.values()) task.fail(new BrowserLoginError('浏览器已关闭', 'BROWSER_CLOSED'))
      pending.clear()
    })
  })
}

function cookieHeader(cookies) {
  const valid = []
  for (const cookie of cookies) {
    if (!HOSTS.has(cookie.domain || '')) continue
    if (!/^[!#$%&'*+.^_`|~\w-]+$/.test(cookie.name || '')) continue
    if (typeof cookie.value !== 'string' || /[\x00-\x20\x7f;,]/.test(cookie.value)) continue
    if (Number.isFinite(cookie.expires) && cookie.expires > 0 && cookie.expires * 1000 <= Date.now()) continue
    valid.push(cookie)
  }
  valid.sort((left, right) => String(right.path || '').length - String(left.path || '').length)
  return valid.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ')
}

function tokenFromCookie(header) {
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=')
    if (name === 'Token' && rest.length > 0) return rest.join('=')
  }
  return ''
}

async function readAccount(header, token, config) {
  const consoleApi = new ScnetConsole({
    ...config,
    accountId: '',
    consoleCookie: header,
    consoleToken: token,
    cookieOnly: token === '',
  })
  const profile = await consoleApi.request('/user/users/current-user-info')
  const imported = await consoleApi.importApiKey()
  const accountId = imported.accountId || await consoleApi.resolveAccountId().catch(() => '')
  const userName = String(profile?.userName || profile?.name || profile?.id || profile?.userId || '').trim()
  return {
    key: imported.apiKey,
    label: `SCNet 网页 · ${userName || '账号'}`.slice(0, 60),
    accountId,
    models: imported.modelNames,
    cookie: header,
    token,
  }
}

function fatalLoginError(error) {
  return error instanceof ScnetConsoleError && ['NO_API_KEY', 'NO_PLAN', 'NO_MODELS'].includes(String(error.code))
}

export class BrowserLoginSession {
  constructor({ profileDir, config = {}, timeoutMs = LOGIN_TIMEOUT_MS } = {}) {
    this.profileDir = profileDir
    this.config = config
    this.timeoutMs = timeoutMs
    this.status = 'idle'
    this.message = ''
    this.browser = ''
    this.url = BROWSER_LOGIN_URL
    this.startedAt = 0
    this.accountLabel = ''
    this.child = null
    this.cdp = null
    this.closing = false
    this.cancelled = false
    this.done = Promise.resolve({ ok: false, error: '未开始登录' })
  }

  snapshot() {
    return {
      status: this.status,
      message: this.message,
      browser: this.browser,
      url: this.url,
      startedAt: this.startedAt,
      elapsedMs: this.startedAt ? Date.now() - this.startedAt : 0,
      ...(this.accountLabel ? { account: { label: this.accountLabel } } : {}),
    }
  }

  isRunning() {
    return this.status === 'starting' || this.status === 'waiting'
  }

  async start() {
    if (this.isRunning()) return this.snapshot()
    this.status = 'starting'
    this.message = '正在启动登录窗口'
    this.startedAt = Date.now()
    this.cancelled = false
    this.closing = false
    this.accountLabel = ''
    const browser = resolveBrowser()
    this.browser = browser.name
    fs.mkdirSync(this.profileDir, { recursive: true })
    const port = await freePort()
    this.child = spawn(browser.exe, [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${this.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--new-window',
      this.url,
    ], { windowsHide: false, stdio: 'ignore' })
    this.child.once('error', (error) => {
      if (!this.closing) this.fail(`浏览器启动失败：${error.message}`)
    })
    this.child.once('exit', () => {
      if (!this.closing && this.isRunning()) this.fail('登录窗口已关闭，请重试。')
    })
    this.done = this.run(port)
    return this.snapshot()
  }

  wait() {
    return this.done
  }

  cancel() {
    if (!this.isRunning()) return this.snapshot()
    this.cancelled = true
    this.status = 'cancelled'
    this.message = '已取消网页登录'
    void this.closeBrowser()
    return this.snapshot()
  }

  fail(message, force = false) {
    if (!this.isRunning() && !force) return
    this.status = 'failed'
    this.message = message
  }

  succeed(account) {
    this.status = 'success'
    this.message = '网页登录成功'
    this.accountLabel = account.label
    return account
  }

  async closeBrowser() {
    if (this.closing) return
    this.closing = true
    try {
      await this.cdp?.send('Browser.close')
    } catch {
      // Fall back to terminating the dedicated profile process.
    }
    try { this.cdp?.close() } catch { /* already closed */ }
    this.cdp = null
    try { this.child?.kill() } catch { /* already exited */ }
    this.child = null
  }

  async run(port) {
    try {
      await waitForDebugger(port, () => this.cancelled)
      const page = await findPage(port, () => this.cancelled)
      const cdp = await connectWebSocket(page.webSocketDebuggerUrl)
      this.cdp = cdp
      await cdp.send('Network.enable')
      if (!String(page.url || '').includes('scnet.cn')) {
        await cdp.send('Page.navigate', { url: this.url })
      }
      this.status = 'waiting'
      this.message = '请在弹出的浏览器中登录 SCNet，登录后会自动添加账号'
      const deadline = Date.now() + this.timeoutMs
      while (Date.now() < deadline) {
        if (this.cancelled) return { ok: false, error: '网页登录已取消' }
        if (this.child?.exitCode !== null && this.child?.exitCode !== undefined) {
          this.fail('登录窗口已关闭，请重试。')
          return { ok: false, error: this.message }
        }
        let cookies = []
        try {
          const result = await cdp.send('Network.getAllCookies')
          cookies = Array.isArray(result?.cookies) ? result.cookies : []
        } catch (error) {
          if (this.cancelled) return { ok: false, error: '网页登录已取消' }
          throw error
        }
        const header = cookieHeader(cookies)
        if (header !== '') {
          try {
            const account = await readAccount(header, tokenFromCookie(header), this.config)
            this.succeed(account)
            return { ok: true, ...account }
          } catch (error) {
            if (fatalLoginError(error)) {
              this.fail(error.message)
              return { ok: false, error: error.message }
            }
            // Not signed in yet, or the page is still redirecting. Keep polling.
            this.message = '已检测到浏览器，正在等待 SCNet 登录完成'
          }
        }
        await delay(POLL_MS)
      }
      this.fail('网页登录超时，请重试。')
      return { ok: false, error: this.message }
    } catch (error) {
      if (this.cancelled) return { ok: false, error: '网页登录已取消' }
      this.fail(error instanceof BrowserLoginError ? error.message : '网页登录失败，请重试。')
      return { ok: false, error: this.message }
    } finally {
      await this.closeBrowser()
    }
  }
}
