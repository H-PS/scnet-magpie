/**
 * Bridge to the installed SCNet desktop client.
 *
 * The client is the only component that knows how to refresh its own login.
 * Its CLI can hand an authenticated CDP endpoint to a local process; from
 * there the renderer's Pinia stores expose the exact claim and quota methods
 * the UI itself uses. This avoids storing a console session at all when the
 * client is available.
 */

import { execFile, execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const CLI_TIMEOUT_MS = 30_000
const QUICK_ATTACH_TIMEOUT_MS = 8_000
const START_TIMEOUT_MS = 150_000
const CDP_TIMEOUT_MS = 15_000
const SESSION_TTL_MS = 5 * 60_000

export class ScnetBridgeError extends Error {
  constructor(message, { code = 'BRIDGE_ERROR', cause } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'ScnetBridgeError'
    this.code = code
  }
}

export function clientCliPath() {
  const appData = process.env.APPDATA
  return appData ? path.join(appData, 'scnet-client', 'cli', 'scnet.cmd') : ''
}

export function clientRuntimePath() {
  const appData = process.env.APPDATA
  return appData ? path.join(appData, 'scnet-client', 'cli', 'runtime.json') : ''
}

export function readRuntime() {
  try {
    const raw = fs.readFileSync(clientRuntimePath(), 'utf8')
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function runCli(args, { timeout = CLI_TIMEOUT_MS, configuredExe = '' } = {}) {
  const cli = clientCliPath()
  const exe = findClientExe(configuredExe)
  const cliScript = exe === '' ? '' : path.join(path.dirname(exe), 'resources', 'cli', 'index.js')
  if (exe === '' || !fs.existsSync(cliScript)) {
    if (cli === '' || !fs.existsSync(cli)) {
      return Promise.reject(new ScnetBridgeError('未找到 SCNet 客户端 CLI', { code: 'CLI_MISSING' }))
    }
    return new Promise((resolve, reject) => {
      execFile('cmd.exe', ['/d', '/s', '/c', `""${cli}" ${args.map(quoteCmdArg).join(' ')}"`], {
        windowsHide: true,
        timeout,
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout, stderr) => {
        if (error) {
          reject(new ScnetBridgeError((stderr || stdout || error.message || '').trim() || 'SCNet CLI 调用失败', {
            code: error.killed ? 'CLI_TIMEOUT' : 'CLI_FAILED',
            cause: error,
          }))
          return
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' })
      })
    })
  }
  return new Promise((resolve, reject) => {
    execFile(exe, [cliScript, ...args], {
      windowsHide: true,
      timeout,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        SCNET_CLIENT_CLI_TARGET: 'installed',
        SCNET_CLIENT_CLI_DESCRIPTOR: clientRuntimePath(),
      },
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new ScnetBridgeError((stderr || stdout || error.message || '').trim() || 'SCNet CLI 调用失败', {
          code: error.killed ? 'CLI_TIMEOUT' : 'CLI_FAILED',
          cause: error,
        }))
        return
      }
      resolve({ stdout: stdout ?? '', stderr: stderr ?? '' })
    })
  })
}

function quoteCmdArg(value) {
  const text = String(value)
  return /[\s"]/u.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export async function attachCdp(configuredExe = '', { timeout = CLI_TIMEOUT_MS } = {}) {
  const { stdout, stderr } = await runCli(['attach', '--target', 'installed'], { timeout, configuredExe })
  const text = `${stdout}\n${stderr}`
  const endpoint = extractJson(text)?.cdpEndpoint
  if (typeof endpoint !== 'string' || !endpoint.startsWith('ws://')) {
    throw new ScnetBridgeError('SCNet 客户端没有返回 CDP 端点', { code: 'CDP_ENDPOINT_MISSING' })
  }
  return endpoint
}

function extractJson(text) {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
}

export function findClientExe(configured = '') {
  const candidates = []
  if (configured !== '') candidates.push(configured)
  candidates.push(
    'D:\\scn\\scnet-client\\计算服务.exe',
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'scnet-client', '计算服务.exe'),
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'SCNet', '计算服务.exe'),
    path.join(process.env.ProgramFiles ?? '', 'scnet-client', '计算服务.exe'),
    path.join(process.env['ProgramFiles(x86)'] ?? '', 'scnet-client', '计算服务.exe'),
  )
  for (const candidate of candidates) {
    if (candidate !== '' && fs.existsSync(candidate)) return candidate
  }
  try {
    const output = requireRegistryUninstall()
    for (const line of output.split(/\r?\n/)) {
      const match = line.match(/^\s*DisplayIcon\s+REG_\w+\s+(.+?)(?:,\d+)?\s*$/)
      if (match && /计算服务|scnet/i.test(match[1]) && fs.existsSync(match[1])) return match[1]
    }
  } catch {
    // Registry lookup is best effort.
  }
  return ''
}

function requireRegistryUninstall() {
  const keys = [
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ]
  let output = ''
  for (const key of keys) {
    try {
      const result = execFileSync('reg.exe', ['query', key, '/s', '/v', 'DisplayIcon'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5_000,
      })
      output += result
    } catch {
      // Key absent or access denied.
    }
  }
  return output
}

export async function launchClient(exe) {
  if (exe === '' || !fs.existsSync(exe)) {
    throw new ScnetBridgeError('未找到 SCNet 客户端可执行文件，请在插件设置里填写路径', { code: 'CLIENT_MISSING' })
  }
  const child = spawn(exe, [], {
    cwd: path.dirname(exe),
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  })
  child.unref()
}

export class CdpSession {
  constructor(endpoint) {
    this.endpoint = endpoint
    this.ws = undefined
    this.nextId = 0
    this.pending = new Map()
    this.sessionId = undefined
    this.closed = false
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.endpoint)
      this.ws = ws
      const timer = setTimeout(() => {
        try { ws.close() } catch {}
        reject(new ScnetBridgeError('连接 SCNet CDP 超时', { code: 'CDP_CONNECT_TIMEOUT' }))
      }, 10_000)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
      ws.addEventListener('error', (event) => {
        clearTimeout(timer)
        reject(new ScnetBridgeError(`SCNet CDP 连接失败：${event?.message ?? 'socket error'}`, { code: 'CDP_CONNECT_FAILED' }))
      }, { once: true })
      ws.addEventListener('message', (event) => this.onMessage(event))
      ws.addEventListener('close', () => {
        this.closed = true
        for (const { reject: rejectPending } of this.pending.values()) {
          rejectPending(new ScnetBridgeError('SCNet CDP 连接已关闭', { code: 'CDP_CLOSED' }))
        }
        this.pending.clear()
      })
    })
    const targets = await this.send('Target.getTargets')
    const pages = (targets?.targetInfos ?? []).filter((target) => target.type === 'page')
    const page = pages.find((target) => /scnet-client|app\.asar\/dist\/index\.html|scnet\.cn/i.test(target.url)) ?? pages[0]
    if (!page) throw new ScnetBridgeError('SCNet 客户端没有可用的页面', { code: 'CDP_NO_PAGE' })
    const attached = await this.send('Target.attachToTarget', { targetId: page.targetId, flatten: true })
    this.sessionId = attached?.sessionId
    if (!this.sessionId) throw new ScnetBridgeError('无法附着到 SCNet 渲染进程', { code: 'CDP_ATTACH_FAILED' })
    await this.send('Runtime.enable', {}, this.sessionId)
    return this
  }

  onMessage(event) {
    let message
    try {
      message = JSON.parse(event.data)
    } catch {
      return
    }
    if (message.id !== undefined && this.pending.has(message.id)) {
      const { resolve, reject } = this.pending.get(message.id)
      this.pending.delete(message.id)
      if (message.error) reject(new ScnetBridgeError(message.error.message || 'CDP 错误', { code: 'CDP_ERROR' }))
      else resolve(message.result)
      return
    }
    if (typeof this.listener === 'function') this.listener(message)
  }

  send(method, params = {}, sessionId) {
    if (this.ws === undefined || this.closed) {
      return Promise.reject(new ScnetBridgeError('SCNet CDP 未连接', { code: 'CDP_CLOSED' }))
    }
    const id = ++this.nextId
    const payload = { id, method, params }
    if (sessionId !== undefined) payload.sessionId = sessionId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new ScnetBridgeError(`SCNet CDP ${method} 超时`, { code: 'CDP_TIMEOUT' }))
      }, CDP_TIMEOUT_MS)
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      this.ws.send(JSON.stringify(payload))
    })
  }

  async evaluate(expression) {
    const response = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      timeout: CDP_TIMEOUT_MS,
    }, this.sessionId)
    if (response?.exceptionDetails) {
      const detail = response.exceptionDetails
      throw new ScnetBridgeError(
        detail.exception?.description || detail.text || 'SCNet 页面脚本执行失败',
        { code: 'CDP_EVALUATION_FAILED' },
      )
    }
    return response?.result?.value
  }

  /**
   * The cookie is added by the Electron network stack, not by renderer JS.
   * Watch the actual request the activity store makes and copy its headers.
   */
  async captureSession() {
    const requests = new Map()
    const headers = new Map()
    this.listener = (message) => {
      if (message.method === 'Network.requestWillBeSent') {
        const url = message.params?.request?.url ?? ''
        if (url.includes('/acx/')) requests.set(message.params.requestId, url)
      }
      if (message.method === 'Network.requestWillBeSentExtraInfo') {
        const id = message.params?.requestId
        const extra = message.params?.headers ?? {}
        if (typeof extra.cookie === 'string' && extra.cookie.includes('Token=')) headers.set(id, extra)
      }
    }
    try {
      await this.send('Network.enable', {}, this.sessionId)
      await this.evaluate(CHECKIN_EXPRESSION(false))
      const deadline = Date.now() + 8_000
      while (Date.now() < deadline && headers.size === 0) {
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
      for (const value of headers.values()) {
        const cookie = value.cookie ?? value.Cookie
        const token = value.token ?? value.Token
        if (typeof cookie === 'string' && cookie.includes('Token=') && typeof token === 'string' && token.startsWith('eyJ')) {
          return { cookie, token }
        }
      }
      throw new ScnetBridgeError('没有捕获到 SCNet 会话 Cookie', { code: 'SESSION_CAPTURE_FAILED' })
    } finally {
      this.listener = undefined
      try { await this.send('Network.disable', {}, this.sessionId) } catch {}
    }
  }

  close() {
    this.closed = true
    try { this.ws?.close() } catch {}
  }
}

const CHECKIN_EXPRESSION = (shouldClaim) => `(async () => {
  const root = document.querySelector('#app');
  const app = root && root.__vue_app__;
  const pinia = app && app.config.globalProperties && app.config.globalProperties['$pinia'];
  const store = pinia && pinia._s && pinia._s.get('activity-benefits');
  if (!store) return { ok: false, error: 'activity-benefits store not found' };
  await store.refresh();
  const claimNow = ${shouldClaim ? 'true' : 'false'};
  const activities = store.activities || [];
  const activity = activities.find((act) => act && act.marketActivityId === '8pL1aTrZ')
    || activities.find((act) => act && /每日|每日领取|Token/i.test(act.activityName || ''));
  if (!activity) return { ok: false, error: '未找到每日 Token 活动' };
  const state = (store.states || {})[activity.marketActivityId] || {};
  const base = {
    code: activity.marketActivityId,
    name: activity.activityName,
    goals: activity.activityGoals,
    eligible: activity.eligible,
    hasResource: activity.hasResource,
  };
  if (state.claimed) return { ok: true, results: [{ ...base, status: 'already' }], daily: { ...base, claimed: true } };
  if (!claimNow) return { ok: true, results: [{ ...base, status: 'available' }], daily: { ...base, claimed: false } };
  try {
    const result = await store.claim(activity);
    return {
      ok: true,
      results: [{ ...base, status: 'claimed', result }],
      daily: { ...base, claimed: true },
    };
  } catch (error) {
    return {
      ok: false,
      error: String((error && error.message) || error),
      results: [{ ...base, status: 'error', error: String((error && error.message) || error) }],
      daily: { ...base, claimed: false },
    };
  }
})()`

const QUOTA_EXPRESSION = `(async () => {
  const root = document.querySelector('#app');
  const app = root && root.__vue_app__;
  const pinia = app && app.config.globalProperties && app.config.globalProperties['$pinia'];
  if (!pinia) return { ok: false, error: 'Pinia not found' };
  const credits = pinia._s.get('free-credit-statistics');
  const activity = pinia._s.get('activity-benefits');
  const account = pinia._s.get('account');
  if (credits) await credits.refresh();
  if (activity) await activity.refresh();
  const data = credits && credits.data;
  const value = data && data.value !== undefined ? data.value : data;
  return {
    ok: true,
    user: {
      userName: account && account.userName,
      fullName: account && account.fullName,
      userId: account && account.userId,
    },
    credits: (value && value.list) || [],
    totalBalance: value && value.totalBalance,
    activities: ((activity && activity.activities) || []).map((act) => ({
      code: act.marketActivityId,
      name: act.activityName,
      goals: act.activityGoals,
      eligible: act.eligible,
      hasResource: act.hasResource,
      claimed: !!(((activity.states || {})[act.marketActivityId]) || {}).claimed,
    })),
    checkedAt: Date.now(),
  };
})()`

function isCdpError(error) {
  return typeof error?.code === 'string' && error.code.startsWith('CDP_')
}

export class ScnetBridge {
  constructor(config, { autoLaunch = true } = {}) {
    this.config = config
    this.autoLaunch = autoLaunch
    this.session = undefined
    this.sessionAt = 0
  }

  async ensureSession({ allowLaunch = this.autoLaunch } = {}) {
    if (this.session !== undefined && !this.session.closed && Date.now() - this.sessionAt < SESSION_TTL_MS) {
      return this.session
    }
    this.close()
    let endpoint
    try {
      endpoint = await attachCdp(this.config.clientExe, {
        timeout: allowLaunch ? CLI_TIMEOUT_MS : QUICK_ATTACH_TIMEOUT_MS,
      })
    } catch (error) {
      if (!allowLaunch || !this.autoLaunch) throw error
      const exe = findClientExe(this.config.clientExe)
      if (exe === '') throw error
      await launchClient(exe)
      const deadline = Date.now() + START_TIMEOUT_MS
      let lastError = error
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2_000))
        try {
          endpoint = await attachCdp(this.config.clientExe)
          lastError = undefined
          break
        } catch (attachError) {
          lastError = attachError
        }
      }
      if (endpoint === undefined) throw lastError ?? error
    }
    const session = new CdpSession(endpoint)
    await session.connect()
    this.session = session
    this.sessionAt = Date.now()
    return session
  }

  async checkin({ claim = true, allowLaunch = this.autoLaunch } = {}) {
    const result = await this.runWithSession(
      (session) => session.evaluate(CHECKIN_EXPRESSION(claim)),
      { allowLaunch },
    )
    if (!result?.ok) throw new ScnetBridgeError(result?.error || 'SCNet 签到失败', { code: 'CHECKIN_FAILED' })
    return result
  }

  async quota({ allowLaunch = this.autoLaunch } = {}) {
    const result = await this.runWithSession(
      (session) => session.evaluate(QUOTA_EXPRESSION),
      { allowLaunch },
    )
    if (!result?.ok) throw new ScnetBridgeError(result?.error || 'SCNet 额度读取失败', { code: 'QUOTA_FAILED' })
    return result
  }

  async captureSession() {
    return this.runWithSession((session) => session.captureSession())
  }

  async runWithSession(operation, { allowLaunch = this.autoLaunch } = {}) {
    let lastError
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const session = await this.ensureSession({ allowLaunch })
        return await operation(session)
      } catch (error) {
        lastError = error
        this.close()
        if (attempt > 0 || !isCdpError(error)) throw error
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
    }
    throw lastError
  }

  close() {
    this.session?.close()
    this.session = undefined
    this.sessionAt = 0
  }
}
