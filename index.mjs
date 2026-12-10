/**
 * SCNet 每日免费额度 for Magpie.
 *
 * Magpie forwards OpenAI-compatible Chat Completions requests to SCNet. The
 * provider key is a normal SCNet API key; the console session is only used to
 * read the free-token balance and to claim the daily 30,000,000-token grant.
 * The desktop client is used when it is already available, but it is never
 * required for model calls.
 */

import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

import { ScnetBridge, findClientExe, readRuntime } from './lib/bridge.js'
import { BrowserLoginSession, profileDirForLabel } from './lib/browser-login.mjs'
import { ScnetConsole } from './lib/console.js'
import { loadConfig, loadState, normalizeConfig, todayKey } from './lib/config.js'

const ID = 'scnet-daily'
const BASE = 'https://api.scnet.cn/api/llm/v1'
const NPM = '@ai-sdk/openai-compatible'
const DAILY_CODE = '8pL1aTrZ'
const DAILY_TOKENS = 30_000_000
const CATALOG_TTL_MS = 5 * 60_000
const CHECKIN_INTERVAL_MS = 5 * 60_000

const DEFAULT_MODELS = [
  'SCNet-Max',
  'DeepSeek-V4.1-Flash-1017',
  'GLM-5.4',
  'Qwen4-Max',
  'Kimi-K3.1-Pro',
]

function packageIcon() {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).magpie.icon
  } catch {
    return undefined
  }
}

const ICON = packageIcon()
const runtimeKey = Symbol.for('scnet-daily.runtime')
const runtime = globalThis[runtimeKey] ??= {
  started: false,
  inFlight: false,
  lastDay: '',
  lastDayByAccount: new Map(),
  lastResult: null,
  lastError: '',
  session: null,
  timer: undefined,
}
runtime.lastDayByAccount ??= new Map()
let catalogCache

function redact(value) {
  return String(value ?? '')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-••••')
    .replace(/eyJ[A-Za-z0-9._-]{20,}/g, 'eyJ••••')
    .replace(/((?:apiKey|Authorization|Cookie|Token|consoleCookie|consoleToken)\s*[:=]\s*)[^\s,;]+/gi, '$1••••')
    .replace(/(accountId\s*[:=]\s*)\d{6,}/gi, '$1••••')
    .slice(0, 500)
}

function maskAccountId(value) {
  const text = String(value ?? '')
  if (text === '') return ''
  if (text.length <= 8) return '••••'
  return `${text.slice(0, 4)}••••${text.slice(-4)}`
}

function hostConfig() {
  try {
    return loadConfig()
  } catch {
    return normalizeConfig({})
  }
}

function sessionFromConfig(config) {
  if (typeof config.consoleCookie !== 'string' || config.consoleCookie.trim() === '') return undefined
  if (typeof config.consoleToken !== 'string' || config.consoleToken.trim() === '') return undefined
  return { cookie: config.consoleCookie.trim(), token: config.consoleToken.trim() }
}

function rememberSession(session) {
  if (session?.cookie && session?.token) runtime.session = session
}

function requireKey(auth) {
  if (auth?.type !== 'api' || typeof auth.key !== 'string' || auth.key.trim() === '') {
    throw new Error('缺少超算互联网 API Key，请重新登录 SCNet')
  }
  return auth.key.trim()
}

function defaultModels() {
  return Object.fromEntries(DEFAULT_MODELS.map((id) => [id, {
    name: id,
    limit: { context: 0, output: 0 },
    reasoning: true,
    tool_call: true,
  }]))
}

function model(id, known) {
  return {
    ...known,
    id,
    name: known?.name ?? id,
    providerID: ID,
    api: { id, url: BASE, npm: NPM },
    // SCNet does not publish per-model context/output limits.
    limit: known?.limit ?? { context: 0, output: 0 },
    capabilities: known?.capabilities ?? {
      reasoning: true,
      toolcall: true,
      input: { text: true },
      output: { text: true },
    },
  }
}

async function fetchCatalog(key) {
  const fingerprint = key.slice(-12)
  if (catalogCache && catalogCache.fingerprint === fingerprint && Date.now() - catalogCache.at < CATALOG_TTL_MS) {
    return catalogCache.ids
  }
  const response = await fetch(`${BASE}/models`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`SCNet 模型目录 HTTP ${response.status}`)
  const body = await response.json()
  const rows = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
  const ids = [...new Set(rows
    .map((row) => typeof row === 'string' ? row : row?.id)
    .filter((id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)))]
  if (ids.length === 0) throw new Error('SCNet 模型目录为空')
  catalogCache = { fingerprint, at: Date.now(), ids }
  return ids
}

function formatTokens(value) {
  const number = Number(value) || 0
  if (number >= 100_000_000) return `${(number / 100_000_000).toFixed(2)} 亿`
  if (number >= 10_000) return `${Number((number / 10_000).toFixed(1))} 万`
  return number.toLocaleString('en-US')
}

function isoTime(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const text = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(value)
    ? `${value.replace(' ', 'T')}+08:00`
    : value
  const timestamp = Date.parse(text)
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined
}

function earliestExpiry(credits) {
  const timestamps = credits
    .map((credit) => isoTime(credit?.expireTime))
    .filter(Boolean)
    .map((value) => Date.parse(value))
    .filter(Number.isFinite)
  return timestamps.length ? new Date(Math.min(...timestamps)).toISOString() : undefined
}

function accountKey(metadata = {}) {
  return String(metadata.accountId || metadata.email || '').trim()
}

function checkedInToday(metadata = {}) {
  const day = todayKey()
  const key = accountKey(metadata)
  if (key !== '' && runtime.lastDayByAccount.get(key) === day) return true
  const state = loadState()
  if (key !== '' && state.accountStates?.[key]?.lastCheckinDay === day && state.accountStates[key].lastCheckinOk === true) return true
  if (key !== '' && state.accountStates) {
    for (const entry of Object.values(state.accountStates)) {
      if (entry?.accountId === key && entry.lastCheckinDay === day && entry.lastCheckinOk === true) return true
    }
  }
  // Legacy single-account state has no account key.
  return key === '' && state.lastCheckinDay === day && state.lastCheckinOk === true
}

function creditList(value) {
  return (Array.isArray(value) ? value : [])
    .filter((credit) => credit && Number(credit.balance) > 0)
    .map((credit) => ({
      resourceId: String(credit.resourceId ?? ''),
      balance: Number(credit.balance) || 0,
      expireTime: String(credit.expireTime ?? ''),
      unit: String(credit.unit ?? ''),
    }))
    .sort((left, right) => right.balance - left.balance)
}

async function readConsoleQuota(config, session, accountId, { hostAccountFallback = true } = {}) {
  const fallbackAccountId = hostAccountFallback ? config.accountId || loadState().accountId : ''
  const effectiveAccountId = accountId || fallbackAccountId
  const consoleApi = new ScnetConsole({
    ...config,
    consoleCookie: session.cookie,
    consoleToken: session.token,
    accountId: effectiveAccountId,
  })
  const credits = creditList(await consoleApi.freeCredits(effectiveAccountId))
  return {
    credits,
    totalBalance: credits.reduce((sum, credit) => sum + credit.balance, 0),
    source: 'console',
  }
}

async function readClientQuota(config) {
  if (process.platform !== 'win32' && !config.clientExe) return undefined
  if (!readRuntime()?.pid && !config.clientExe) return undefined
  const bridge = new ScnetBridge(config, { autoLaunch: false })
  try {
    const raw = await bridge.quota({ allowLaunch: false })
    const credits = creditList(raw?.credits)
    return {
      credits,
      totalBalance: Number(raw?.totalBalance) || credits.reduce((sum, credit) => sum + credit.balance, 0),
      source: 'client',
      user: raw?.user,
    }
  } finally {
    bridge.close()
  }
}

async function readQuota(metadata = {}) {
  const config = hostConfig()
  const source = String(metadata.source ?? '')
  const allowHostFallback = source === '' || source === 'dsh' || source === 'client'
  const metadataSession = metadata.consoleCookie && metadata.consoleToken
    ? { cookie: metadata.consoleCookie, token: metadata.consoleToken }
    : undefined
  const session = metadataSession ?? (allowHostFallback ? sessionFromConfig(config) : undefined)
  let consoleError
  if (session) {
    try {
      return await readConsoleQuota(config, session, metadata.accountId, { hostAccountFallback: allowHostFallback })
    } catch (error) {
      consoleError = error
    }
  }
  if (allowHostFallback) {
    try {
      const fromClient = await readClientQuota(config)
      if (fromClient) return fromClient
    } catch (error) {
      if (!consoleError) consoleError = error
    }
  }
  if (consoleError) throw consoleError
  return undefined
}

function buildUsage(snapshot, metadata = {}) {
  const credits = creditList(snapshot?.credits)
  const total = Number(snapshot?.totalBalance) || credits.reduce((sum, credit) => sum + credit.balance, 0)
  const models = [...new Set(credits.map((credit) => credit.resourceId).filter(Boolean))]
  const preferred = models.includes('SCNet-Max') ? 'SCNet-Max' : models[0]
  const planModels = [preferred, ...models.filter((model) => model !== preferred)].filter(Boolean).slice(0, 2).join(' / ') || 'SCNet'
  const checked = checkedInToday(metadata)
  return {
    user: metadata.email || snapshot?.user?.fullName || snapshot?.user?.userName || '超算互联网',
    signIn: 'kept',
    plan: `${planModels} · 每日 ${formatTokens(DAILY_TOKENS)} Tokens`,
    balance: `${formatTokens(total)} Tokens`,
    until: earliestExpiry(credits),
    windows: [{
      name: '今日签到',
      used: checked ? 1 : 0,
      limit: 1,
      unit: '次',
      display: checked ? '今日 3000 万 Tokens 已领取' : '等待自动签到',
    }],
  }
}

async function showUsage(getAuth) {
  let auth
  try {
    auth = await getAuth()
  } catch {
    return { user: '超算互联网', signIn: 'kept', error: '请先登录 SCNet' }
  }
  const metadata = auth?.metadata ?? {}
  const base = { user: metadata.email || '超算互联网', signIn: 'kept' }
  if (auth?.type !== 'api') return { ...base, error: '请先登录 SCNet' }
  try {
    const snapshot = await readQuota(metadata)
    if (!snapshot) return { ...base, error: '未连接 SCNet 控制台或客户端，暂时无法读取免费额度；模型调用不受影响' }
    return buildUsage(snapshot, metadata)
  } catch (error) {
    return { ...base, error: redact(error instanceof Error ? error.message : String(error)) }
  }
}

async function claimWithConsole(config, session) {
  const consoleApi = new ScnetConsole({
    ...config,
    consoleCookie: session.cookie,
    consoleToken: session.token,
  })
  const activities = await consoleApi.listActivities()
  if (!activities.some((activity) => activity?.marketActivityId === DAILY_CODE)) {
    return { ok: false, mode: 'cookie', error: '未找到每日 Token 活动' }
  }
  const status = await consoleApi.claimStatus([DAILY_CODE])
  if (status.get(DAILY_CODE) === true) {
    return { ok: true, mode: 'cookie', alreadyClaimed: true }
  }
  const result = await consoleApi.claimActivity(DAILY_CODE)
  return { ok: true, mode: 'cookie', claimed: true, result }
}

async function performCheckin(config, metadata = {}) {
  const source = String(metadata.source ?? '')
  const allowHostFallback = source === '' || source === 'dsh' || source === 'client'
  const metadataSession = metadata.consoleCookie && metadata.consoleToken
    ? { cookie: metadata.consoleCookie, token: metadata.consoleToken }
    : undefined
  const session = metadataSession ?? (allowHostFallback ? runtime.session ?? sessionFromConfig(config) : undefined)
  let consoleError
  if (session) {
    try {
      return await claimWithConsole(config, session)
    } catch (error) {
      consoleError = error
    }
  }
  if (allowHostFallback && (process.platform === 'win32' || config.clientExe)) {
    const bridge = new ScnetBridge(config, { autoLaunch: false })
    try {
      const result = await bridge.checkin({ claim: true, allowLaunch: false })
      if (result?.daily?.claimed === true) {
        return { ok: true, mode: 'client', claimed: true, result }
      }
      return { ok: false, mode: 'client', error: 'SCNet 客户端未返回已领取状态' }
    } catch (error) {
      if (!consoleError) consoleError = error
    } finally {
      bridge.close()
    }
  }
  return {
    ok: false,
    error: consoleError instanceof Error
      ? redact(consoleError.message)
      : '没有可用的 SCNet 控制台会话或客户端，暂时无法自动签到',
  }
}

async function tick() {
  if (runtime.inFlight) return
  const config = hostConfig()
  if (!config.autoCheckin) return
  const day = todayKey()
  if (runtime.lastDay === day) return
  const state = loadState()
  if (state.lastCheckinDay === day && state.lastCheckinOk) {
    runtime.lastDay = day
    return
  }
  runtime.inFlight = true
  try {
    const result = await performCheckin(config)
    if (result?.ok) {
      runtime.lastDay = day
      runtime.lastResult = result
      runtime.lastError = ''
    } else {
      runtime.lastError = redact(result?.error ?? '自动签到未完成')
    }
  } catch (error) {
    runtime.lastError = redact(error instanceof Error ? error.message : String(error))
  } finally {
    runtime.inFlight = false
  }
}

function startAutoCheckin() {
  if (runtime.started) return
  runtime.started = true
  const first = setTimeout(() => { void tick() }, 1_500)
  const timer = setInterval(() => { void tick() }, CHECKIN_INTERVAL_MS)
  first.unref?.()
  timer.unref?.()
  runtime.timer = timer
}

async function connectFromClient(inputs = {}) {
  const config = hostConfig()
  const label = String(inputs.account ?? inputs.label ?? '').trim().slice(0, 60)
  if (config.apiKey) {
    rememberSession(sessionFromConfig(config))
    return {
      type: 'success',
      key: config.apiKey,
      metadata: {
        email: label ? `超算互联网 · ${label}` : '超算互联网 · 本机已连接账号',
        models: config.models.join(','),
        consoleCookie: config.consoleCookie,
        consoleToken: config.consoleToken,
        accountId: loadState().accountId || config.accountId || '',
        source: 'dsh',
      },
    }
  }

  if (process.platform !== 'win32' && !config.clientExe) {
    return { type: 'failed', error: '未找到 SCNet 客户端；请改用手动填写 API Key' }
  }

  const bridge = new ScnetBridge(config, { autoLaunch: true })
  try {
    const session = await bridge.captureSession()
    const consoleApi = new ScnetConsole({
      ...config,
      consoleCookie: session.cookie,
      consoleToken: session.token,
    })
    const imported = await consoleApi.importApiKey()
    const accountId = imported.accountId || await consoleApi.resolveAccountId().catch(() => '')
    rememberSession(session)
    return {
      type: 'success',
      key: imported.apiKey,
      metadata: {
        email: label ? `超算互联网 · ${label}` : `超算互联网 · ${imported.name || 'SCNet'}`,
        models: imported.modelNames || config.models.join(','),
        consoleCookie: session.cookie,
        consoleToken: session.token,
        accountId,
        source: 'client',
      },
    }
  } catch (error) {
    return {
      type: 'failed',
      error: redact(error instanceof Error ? error.message : String(error)),
    }
  } finally {
    bridge.close()
  }
}

function accountLabelPrompt() {
  return {
    type: 'text',
    key: 'label',
    message: '账号备注 · 每个账号请使用不同名称（同名登录会更新原账号）',
    placeholder: '例如：主账号 / 工作账号 / 小号',
    validate: (value) => typeof value !== 'string' || !value.trim() || value.trim().length > 60 || /[\x00-\x1f\x7f]/.test(value)
      ? '请输入 1–60 字的账号备注，不要填写 API Key'
      : undefined,
  }
}

function manualAuthorize(inputs = {}) {
  const label = String(inputs.label ?? '').trim()
  if (label === '' || label.length > 60 || /[\x00-\x1f\x7f]/.test(label)) {
    return { type: 'failed', error: '请输入 1–60 字的账号备注' }
  }
  if (!['skip', 'console'].includes(inputs.quota)) {
    return { type: 'failed', error: '请选择是否连接控制台自动签到' }
  }
  let consoleCookie = ''
  let consoleToken = ''
  if (inputs.quota === 'console') {
    consoleCookie = String(inputs.consoleCookie ?? '').trim()
    consoleToken = String(inputs.consoleToken ?? '').trim()
    if (consoleCookie === '' || /[\r\n]/.test(consoleCookie) || consoleCookie.length > 16_384) {
      return { type: 'failed', error: '请填写 Cookie 请求头的值（名称=值; 名称=值），不要包含换行或 Cookie: 前缀' }
    }
    if (!/^eyJ[A-Za-z0-9._-]+$/.test(consoleToken) || consoleToken.length > 8_192) {
      return { type: 'failed', error: '请填写 /acx 请求头 Token 的值（通常以 eyJ 开头）' }
    }
  }
  return {
    type: 'success',
    metadata: {
      email: `超算互联网 · ${label}`,
      consoleCookie,
      consoleToken,
      source: inputs.quota === 'console' ? 'manual-console' : 'manual',
    },
  }
}

function accountManagement({ directory, client }) {
  const choices = new Map()
  const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  async function accounts() {
    try {
      const all = JSON.parse(await readFile(join(directory, 'plugin-auth.json'), 'utf8'))
      if (!all || typeof all !== 'object' || Array.isArray(all)) throw new Error()
      return Object.fromEntries(Object.entries(all).filter(([key]) => key === ID || key.startsWith(`${ID}#`)))
    } catch (error) {
      if (error.code === 'ENOENT') return {}
      throw new Error('无法读取已保存账号，未做任何修改；请关闭管理后重试')
    }
  }
  const done = (label) => ({
    type: 'select',
    key: 'done',
    message: `已移除「${label}」。其他账号与官网 Key 不变。点击「取消 / Cancel」关闭管理，重新打开供应商查看。`,
    options: [],
  })
  return {
    type: 'api',
    keyless: true,
    label: '管理已保存账号（移除旧 Key）',
    async ask(inputs = {}) {
      for (const [token, choice] of choices) if (choice.until < Date.now()) choices.delete(token)
      if (!inputs.account) {
        const stored = await accounts()
        const options = Object.entries(stored)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, auth], index) => {
            const label = String(auth?.metadata?.email || maskAccountId(auth?.metadata?.accountId || auth?.accountId) || `旧 API Key${typeof auth?.key === 'string' && auth.key.length >= 12 ? ` …${auth.key.slice(-4)}` : ''}`).slice(0, 160)
            const token = randomUUID()
            choices.set(token, { key, label, fingerprint: fingerprint(auth), until: Date.now() + 300_000 })
            return { label: `${label} · 记录 ${index + 1}`, value: token, hint: '仅移除这条本机保存记录，不撤销官网 Key' }
          })
        return {
          type: 'select',
          key: 'account',
          message: options.length ? '选择要移除的超算互联网账号 / 旧 Key' : '没有已保存的超算互联网账号，点击「取消 / Cancel」关闭管理',
          options,
        }
      }
      const selected = choices.get(inputs.account)
      if (!selected) throw new Error('账号列表已过期，请重新打开账号管理')
      if (!inputs.confirm) {
        selected.confirm ??= randomUUID()
        return {
          type: 'select',
          key: 'confirm',
          message: `移除「${selected.label}」？只清除此账号在 Magpie 保存的 Key 与 Cookie，不撤销官网 Key。`,
          options: [{ label: '确认移除这个账号', value: selected.confirm }],
        }
      }
      if (!selected.confirm || inputs.confirm !== selected.confirm) throw new Error('请先选择账号并确认移除')
      selected.result ??= (async () => {
        const current = await accounts()
        if (!Object.hasOwn(current, selected.key) || fingerprint(current[selected.key]) !== selected.fingerprint) {
          throw new Error('账号已变化，请重新打开管理并确认，未移除任何账号')
        }
        try {
          await client.auth.remove({ path: { id: selected.key } })
        } catch {
          throw new Error('移除未完成，请关闭管理后重新读取账号')
        }
        if (Object.hasOwn(await accounts(), selected.key)) throw new Error('账号仍在保存列表中，请关闭管理后重试')
        return done(selected.label)
      })()
      return selected.result
    },
    async authorize() {
      return { type: 'failed', error: '账号管理不用于登录，请选择账号并确认移除' }
    },
  }
}

async function browserAuthorize(inputs = {}) {
  const label = String(inputs.label ?? '').trim().slice(0, 60)
  if (label === '') return { type: 'failed', error: '请先填写账号备注' }
  const session = new BrowserLoginSession({
    profileDir: profileDirForLabel(join(homedir(), '.config', 'magpie', 'scnet-browser-profiles'), label),
    config: hostConfig(),
    timeoutMs: 5 * 60_000,
  })
  try {
    await session.start()
  } catch (error) {
    return { type: 'failed', error: redact(error?.message || '网页登录窗口打开失败') }
  }
  const result = await session.wait()
  if (!result?.ok) return { type: 'failed', error: redact(result?.error || '网页登录未完成') }
  return {
    type: 'success',
    key: result.key,
    metadata: {
      email: `超算互联网 · ${label}`,
      user: result.label,
      accountId: result.accountId,
      models: result.models,
      plan: 'custom',
      quota: 'console',
      consoleCookie: result.cookie,
      consoleToken: result.token,
      source: 'web-console',
    },
  }
}

export async function SCNetDailyPlugin(input = {}) {
  const hosted = input && (input.project?.id === 'magpie' || typeof input.directory === 'string' || input.client)
  if (hosted) startAutoCheckin()

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[ID] ??= {
        name: '超算互联网 · SCNet 每日额度',
        npm: NPM,
        api: BASE,
        routing: 'smart',
        models: defaultModels(),
      }
      if (config.provider[ID].routing === undefined) config.provider[ID].routing = 'smart'
    },

    auth: {
      provider: ID,
      icon: ICON,
      methods: [
        {
          type: 'oauth',
          label: '从本机 SCNet 客户端自动连接（Windows）',
          authorize() {
            return {
              url: 'https://www.scnet.cn/',
              instructions: '只读取本机已有的 SCNet 登录态，不会要求你在网页里重新登录；读取完成后自动写入 Magpie。',
              method: 'auto',
              opened: true,
              callback: connectFromClient,
            }
          },
        },
        {
          type: 'api',
          label: '手动填写 SCNet API Key',
          placeholder: '粘贴 sk- 开头的 SCNet 通用 API Key',
          prompts: [
            accountLabelPrompt(),
            {
              type: 'select',
              key: 'quota',
              message: '自动签到与额度 · 需要 SCNet 控制台会话；只使用模型可选暂不连接',
              options: [
                { label: '暂不连接（模型仍可用）', value: 'skip', hint: '稍后可用本机客户端自动连接' },
                { label: '连接控制台会话（高级）', value: 'console', hint: '填写 Cookie 与 /acx 请求头 Token' },
              ],
            },
            {
              type: 'password',
              key: 'consoleCookie',
              message: '控制台 Cookie · 仅用于签到和额度查询',
              placeholder: 'SCNet 控制台 → 开发者工具 → Network → 任意 /acx 请求 → Cookie 的值',
              when: { key: 'quota', op: 'eq', value: 'console' },
              validate: (value) => typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value) || value.length > 16_384
                ? '请填写 Cookie 请求头的值（名称=值; 名称=值）'
                : undefined,
            },
            {
              type: 'password',
              key: 'consoleToken',
              message: '控制台 Token · 同一个 /acx 请求的请求头 Token',
              placeholder: '通常以 eyJ 开头，只复制 Token 的值',
              when: { key: 'quota', op: 'eq', value: 'console' },
              validate: (value) => typeof value !== 'string' || !/^eyJ[A-Za-z0-9._-]+$/.test(value.trim()) || value.length > 8_192
                ? '请填写 /acx 请求头 Token 的值（通常以 eyJ 开头）'
                : undefined,
            },
          ],
          authorize: manualAuthorize,
        },
        {
          type: 'api',
          keyless: true,
          label: '从本机客户端导入到指定账号（可多账号）',
          placeholder: '例如：主账号 / 工作账号 / 小号',
          prompts: [accountLabelPrompt()],
          authorize: connectFromClient,
        },
        {
          type: 'api',
          keyless: true,
          label: '打开 SCNet 官网登录（可多账号）',
          placeholder: '例如：主账号 / 工作账号 / 小号',
          prompts: [accountLabelPrompt()],
          authorize: browserAuthorize,
        },
        ...(input.directory && typeof input.client?.auth?.remove === 'function' ? [accountManagement(input)] : []),
      ],
      usage: showUsage,
      async checkin(getAuth) {
        let auth
        try {
          auth = await getAuth()
        } catch {
          return { outcome: 'ineligible', message: '请先登录 SCNet' }
        }
        if (auth?.type !== 'api') return { outcome: 'ineligible', message: '请先登录 SCNet' }
        const config = hostConfig()
        if (!config.autoCheckin) return { outcome: 'inactive', message: '自动签到已在 DSH 配置中关闭' }
        const metadata = auth.metadata ?? {}
        const result = await performCheckin(config, metadata)
        if (result.ok) {
          const day = todayKey()
          const key = accountKey(metadata)
          if (key !== '') runtime.lastDayByAccount.set(key, day)
          if (String(metadata.source ?? '') === '' || String(metadata.source ?? '') === 'dsh') runtime.lastDay = day
          if (result.alreadyClaimed) return { outcome: 'done', message: '今日 3000 万 Tokens 已领取' }
          runtime.lastResult = result
          return { outcome: 'claimed', credit: DAILY_TOKENS, message: '已领取今日 3000 万 Tokens' }
        }
        if (/没有可用的 SCNet 控制台会话或客户端/.test(result.error ?? '')) {
          return { outcome: 'ineligible', message: redact(result.error) }
        }
        if (/未找到每日 Token 活动/.test(result.error ?? '')) {
          return { outcome: 'inactive', message: redact(result.error) }
        }
        return { outcome: 'failed', message: redact(result.error ?? 'SCNet 签到失败') }
      },
      async loader(getAuth) {
        requireKey(await getAuth())
        return {
          baseURL: BASE,
          apiKey: 'scnet-plugin',
          async fetch(input, init) {
            const request = new Request(input, init)
            const url = new URL(request.url)
            if (url.origin !== 'https://api.scnet.cn' ||
                url.pathname !== '/api/llm/v1/chat/completions' ||
                url.username || url.password || url.hash) {
              throw new Error('Refusing a request outside the SCNet Chat Completions endpoint')
            }
            request.signal.throwIfAborted()
            const key = requireKey(await getAuth())
            const headers = new Headers(request.headers)
            for (const name of ['authorization', 'x-api-key', 'x-goog-api-key', 'cookie', 'proxy-authorization']) {
              headers.delete(name)
            }
            headers.set('authorization', `Bearer ${key}`)
            return fetch(new Request(request, { headers, redirect: 'error' }))
          },
        }
      },
    },

    provider: {
      id: ID,
      async models(provider, { auth } = {}) {
        const fallback = provider.models ?? {}
        if (auth?.type !== 'api' || typeof auth.key !== 'string' || !auth.key.trim()) return fallback
        try {
          const ids = await fetchCatalog(auth.key.trim())
          // Keep the free-token model first: Magpie's default visibility is
          // the first 24 entries, and SCNet-Max is what the daily grant feeds.
          const ordered = [
            ...DEFAULT_MODELS.filter((id) => ids.includes(id)),
            ...ids.filter((id) => !DEFAULT_MODELS.includes(id)),
          ]
          return Object.fromEntries(ordered.map((id) => [id, model(id, fallback[id])]))
        } catch {
          return fallback
        }
      },
    },
  }
}
