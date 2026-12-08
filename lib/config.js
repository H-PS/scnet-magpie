/**
 * Persistent settings and the tiny amount of state this plugin needs.
 *
 * Settings live in `$DSH_HOME/.scnet-connect.json`, next to the other
 * single-file plugin settings the WorkBuddy plugin uses. The API key is a
 * bearer secret: the file is written user-only best effort, and the plugin
 * never logs it.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
export const CONFIG_PATH = path.join(HOME, '.scnet-connect.json')
export const STATE_PATH = path.join(HOME, '.scnet-connect-state.json')

export const DEFAULT_BASE_URL = 'https://api.scnet.cn/api/llm/v1'
export const CONSOLE_ORIGIN = 'https://www.scnet.cn'

const DEFAULT_CONFIG = Object.freeze({
  apiKey: '',
  baseUrl: DEFAULT_BASE_URL,
  models: [],
  hiddenModels: [],
  autoCheckin: true,
  checkinMode: 'client',
  checkinRetryMinutes: 30,
  autoLaunchClient: true,
  clientExe: '',
  consoleCookie: '',
  consoleToken: '',
  preferredModel: 'SCNet-Max',
  contextWindow: 1_048_576,
  maxTokens: 8_192,
})

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, file)
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    // Windows ACLs do not map to POSIX modes; the file still lives in the
    // user's own profile, which is the meaningful boundary there.
  }
}

function stringArray(value) {
  if (!Array.isArray(value)) return []
  return value.map((item) => String(item).trim()).filter((item) => item !== '')
}

export function normalizeConfig(input = {}) {
  const merged = { ...DEFAULT_CONFIG, ...(input !== null && typeof input === 'object' ? input : {}) }
  return {
    apiKey: String(merged.apiKey ?? '').trim(),
    baseUrl: String(merged.baseUrl ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, '') || DEFAULT_BASE_URL,
    models: stringArray(merged.models),
    hiddenModels: stringArray(merged.hiddenModels),
    autoCheckin: merged.autoCheckin !== false,
    checkinMode: ['client', 'cookie', 'off'].includes(merged.checkinMode) ? merged.checkinMode : 'off',
    checkinRetryMinutes: Math.max(5, Math.min(720, Number(merged.checkinRetryMinutes) || 30)),
    autoLaunchClient: merged.autoLaunchClient !== false,
    clientExe: String(merged.clientExe ?? '').trim(),
    consoleCookie: String(merged.consoleCookie ?? '').trim(),
    consoleToken: String(merged.consoleToken ?? '').trim(),
    preferredModel: String(merged.preferredModel ?? 'SCNet-Max').trim() || 'SCNet-Max',
    contextWindow: Math.max(8_192, Number(merged.contextWindow) || 1_048_576),
    maxTokens: Math.max(256, Math.min(131_072, Number(merged.maxTokens) || 8_192)),
  }
}

export function loadConfig() {
  return normalizeConfig(readJson(CONFIG_PATH, {}))
}

export function saveConfig(config) {
  const normalized = normalizeConfig(config)
  writeJsonAtomic(CONFIG_PATH, normalized)
  return normalized
}

export function loadState() {
  const raw = readJson(STATE_PATH, {})
  return {
    lastCheckinDay: typeof raw.lastCheckinDay === 'string' ? raw.lastCheckinDay : '',
    lastCheckinAt: Number(raw.lastCheckinAt) || 0,
    lastCheckinOk: raw.lastCheckinOk === true,
    lastCheckinResult: raw.lastCheckinResult ?? null,
    lastQuota: raw.lastQuota ?? null,
    lastQuotaAt: Number(raw.lastQuotaAt) || 0,
    lastError: typeof raw.lastError === 'string' ? raw.lastError : '',
    lastSessionCookie: typeof raw.lastSessionCookie === 'string' ? raw.lastSessionCookie : '',
    lastSessionToken: typeof raw.lastSessionToken === 'string' ? raw.lastSessionToken : '',
    accountId: typeof raw.accountId === 'string' ? raw.accountId : '',
  }
}

export function saveState(state) {
  const next = { ...loadState(), ...state }
  writeJsonAtomic(STATE_PATH, next)
  return next
}

export function todayKey(date = new Date()) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function maskSecret(value) {
  const text = String(value ?? '')
  if (text === '') return ''
  if (text.length <= 8) return '••••'
  return `${text.slice(0, 4)}••••${text.slice(-4)}`
}

/** Strip secrets before a status response reaches the browser. */
export function publicConfig(config) {
  return {
    apiKeyMasked: maskSecret(config.apiKey),
    hasApiKey: config.apiKey !== '',
    baseUrl: config.baseUrl,
    models: config.models,
    hiddenModels: config.hiddenModels,
    autoCheckin: config.autoCheckin,
    checkinMode: config.checkinMode,
    checkinRetryMinutes: config.checkinRetryMinutes,
    autoLaunchClient: config.autoLaunchClient,
    clientExe: config.clientExe,
    hasConsoleCookie: config.consoleCookie !== '',
    preferredModel: config.preferredModel,
    contextWindow: config.contextWindow,
    maxTokens: config.maxTokens,
  }
}
