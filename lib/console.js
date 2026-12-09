/**
 * The small slice of the SCNet console API this plugin needs.
 *
 * The desktop client authenticates its `/acx` calls with two independent
 * values: a short-lived `Token` cookie and the JWT in the `Token` header.
 * `scnet-auth` calls this the "console cookie" flow. The plugin keeps both so
 * check-in and quota still work when the desktop client is not running.
 */

import fs from 'node:fs'
import path from 'node:path'

import { CONSOLE_ORIGIN } from './config.js'

const API = '/acx'
const DEFAULT_TIMEOUT_MS = 20_000

export class ScnetConsoleError extends Error {
  constructor(message, { status, code, retryAfterMs } = {}) {
    super(message)
    this.name = 'ScnetConsoleError'
    this.status = status
    this.code = code
    this.retryAfterMs = retryAfterMs
  }
}

export class ScnetConsole {
  constructor(config) {
    this.config = config
    this.cookieOnly = config?.cookieOnly === true
  }

  get cookie() {
    return this.config.consoleCookie?.trim() ?? ''
  }

  get token() {
    const configured = this.config.consoleToken?.trim()
    if (this.cookieOnly) return configured ?? ''
    if (configured !== '') return configured
    return readDesktopAccessToken()
  }

  get available() {
    return this.cookie !== '' && (this.cookieOnly || this.token !== '')
  }

  async request(route, { method = 'GET', body, timeoutMs = DEFAULT_TIMEOUT_MS, cookie, token, allowCode1004 = false } = {}) {
    const cookieValue = cookie ?? this.cookie
    const tokenValue = String(token ?? this.token ?? '')
    if (cookieValue === '' || (!this.cookieOnly && tokenValue === '')) {
      throw new ScnetConsoleError('缺少 SCNet 控制台会话（Cookie + Token）', { code: 'SESSION_MISSING' })
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(`${CONSOLE_ORIGIN}${API}${route}`, {
        method,
        headers: {
          ...(tokenValue === '' ? {} : { 'Token': tokenValue }),
          'Cookie': cookieValue,
          'source': 'Electron',
          'version': '4.2.2',
          'hideWarning': 'true',
          'Accept': 'application/json, text/plain, */*',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
      let payload
      try {
        payload = JSON.parse(text)
      } catch {
        throw new ScnetConsoleError(`SCNet 控制台返回了非 JSON 响应（HTTP ${response.status}）`, {
          status: response.status,
          code: 'BAD_RESPONSE',
        })
      }
      if (!response.ok) {
        throw new ScnetConsoleError(payload?.msg || `SCNet 控制台 HTTP ${response.status}`, {
          status: response.status,
          code: payload?.code || `HTTP_${response.status}`,
          retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
        })
      }
      if (payload?.code !== undefined && String(payload.code) !== '0' && !(allowCode1004 && String(payload.code) === '1004')) {
        throw new ScnetConsoleError(payload.msg || `SCNet 控制台错误 ${payload.code}`, {
          status: 200,
          code: String(payload.code),
        })
      }
      return payload?.data ?? payload
    } finally {
      clearTimeout(timer)
    }
  }

  /** Activity list configured for the desktop client. */
  async listActivities() {
    const data = await this.request('/operation/market/activity/published/list', {
      method: 'POST',
      body: {
        activityName: '',
        activityType: 'clientActivity',
        createBy: '',
        endTime: '',
        page: 1,
        size: 20,
        startTime: '',
        status: 'enable',
        timeType: 'activityTime',
      },
    })
    return Array.isArray(data?.records) ? data.records : []
  }

  /** Map of activity code -> already claimed today. */
  async claimStatus(codes) {
    if (codes.length === 0) return new Map()
    const data = await this.request('/market/coupon/redeem-status', {
      method: 'POST',
      body: { activityCodeList: codes, activityCode: codes[0] },
    })
    const result = new Map()
    const list = Array.isArray(data?.activityStatusList) ? data.activityStatusList : []
    for (const entry of list) {
      const code = entry?.activityCode
      if (typeof code === 'string' && codes.includes(code)) {
        result.set(code, Number(entry?.status) === 20)
      }
    }
    if (result.size === 0 && typeof data?.activityCode === 'string') {
      result.set(data.activityCode, Number(data?.status) === 20)
    }
    return result
  }

  /** Claim one activity. The endpoint is idempotent: 1004 means already used. */
  async claimActivity(code) {
    try {
      const result = await this.request('/market/coupon/claim-and-redeem', {
        method: 'POST',
        body: { activityCode: code },
        allowCode1004: true,
      })
      if (isAlreadyClaimed(result)) return { alreadyClaimed: true }
      return result
    } catch (error) {
      if (isAlreadyClaimed(error)) return { alreadyClaimed: true }
      throw error
    }
  }

  async tokenPlans() {
    const data = await this.request('/charge/account/currentuser/tokenplan/list')
    return Array.isArray(data) ? data : []
  }

  async resolveAccountId() {
    if (typeof this.config.accountId === 'string' && this.config.accountId !== '') return this.config.accountId
    const data = await this.request('/llm/api-key/query', {
      method: 'POST',
      body: { pageNo: 1, pageSize: 50 },
    })
    const records = Array.isArray(data?.records) ? data.records : []
    const record = records.find((entry) => typeof entry?.accountId === 'string' && entry.accountId !== '')
    return record?.accountId ?? ''
  }

  async freeCredits(accountId) {
    const id = accountId || await this.resolveAccountId()
    if (!id) return []
    const data = await this.request('/charge/account/llmapi/resource/list/statistics', {
      method: 'POST',
      body: { accountId: id },
    })
    return Array.isArray(data?.list) ? data.list : Array.isArray(data) ? data : []
  }

  /**
   * Read the full API key from the console. The desktop client's own key is
   * preferred: it is the one already authorized for the free model routes.
   */
  async importApiKey() {
    const data = await this.request('/llm/api-key/query', {
      method: 'POST',
      body: { pageNo: 1, pageSize: 50 },
    })
    const records = Array.isArray(data?.records) ? data.records : []
    const usable = records.filter((record) => String(record?.keyStatus) === '100' && record?.id)
    usable.sort((left, right) => {
      const leftClient = /sclaw|default/i.test(String(left?.apiKeyName)) ? 1 : 0
      const rightClient = /sclaw|default/i.test(String(right?.apiKeyName)) ? 1 : 0
      if (leftClient !== rightClient) return rightClient - leftClient
      return String(right?.createTime ?? '').localeCompare(String(left?.createTime ?? ''))
    })
    for (const record of usable) {
      const detail = await this.request(`/llm/api-key/detail?id=${encodeURIComponent(record.id)}`)
      if (typeof detail?.apiKey === 'string' && detail.apiKey.startsWith('sk-')) {
        return {
          apiKey: detail.apiKey,
          name: detail.apiKeyName || record.apiKeyName || '',
          accountId: detail.accountId || record.accountId || '',
          modelNames: detail.accountTokenAvailableModels || '',
          source: 'console-api-key',
        }
      }
    }
    const plan = await this.request('/llm/api-key/token-plan/query')
    if (typeof plan?.apiKey === 'string' && plan.apiKey.startsWith('sk-')) {
      return {
        apiKey: plan.apiKey,
        name: 'Token Plan',
        accountId: '',
        modelNames: Array.isArray(plan.models) ? plan.models.join(',') : '',
        source: 'token-plan',
      }
    }
    throw new ScnetConsoleError('账号下没有可用的模型 API Key，请先在控制台创建', { code: 'NO_API_KEY' })
  }
}

function readDesktopAccessToken() {
  try {
    const appData = process.env.APPDATA
    if (!appData) return ''
    const file = path.join(appData, 'scnet-client', 'config.json')
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return typeof parsed?.accessToken === 'string' ? parsed.accessToken.trim() : ''
  } catch {
    return ''
  }
}

function isAlreadyClaimed(error) {
  const text = `${error?.message ?? ''} ${error?.code ?? ''}`
  return /1004|MARKET050003|已领取|already/i.test(text)
}

function parseRetryAfter(value) {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000
  const at = Date.parse(value)
  if (Number.isFinite(at)) return Math.max(1000, at - Date.now())
  return undefined
}
