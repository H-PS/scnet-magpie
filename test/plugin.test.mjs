import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test, mock } from 'node:test'

// Keep unit tests away from the real DSH settings and the real SCNet client.
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'scnet-daily-dsh-'))
process.env.APPDATA = mkdtempSync(join(tmpdir(), 'scnet-daily-appdata-'))

const { SCNetDailyPlugin } = await import('../index.mjs')

const ID = 'scnet-daily'
const BASE = 'https://api.scnet.cn/api/llm/v1'
const key = (value = 'sk-fixture') => ({ type: 'api', key: value, metadata: {} })
const hooks = await SCNetDailyPlugin({})
afterEach(() => mock.restoreAll())

test('entry exposes one plugin and keeps an existing provider configuration', async () => {
  assert.equal(Object.values(await import('../index.mjs')).filter((value) => typeof value === 'function').length, 1)
  assert.equal(hooks.auth.provider, ID)
  assert.equal(hooks.auth.methods.length, 4)
  assert.equal(hooks.auth.methods[0].type, 'oauth')
  assert.equal(hooks.auth.methods[1].type, 'api')
  assert.equal(hooks.auth.methods[2].keyless, true)
  assert.equal(hooks.auth.methods[2].prompts[0].key, 'label')
  assert.equal(hooks.auth.methods[3].keyless, true)
  assert.match(String(hooks.auth.methods[3].label), /官网登录/)

  const config = {}
  await hooks.config(config)
  assert.equal(config.provider[ID].api, BASE)
  assert.equal(config.provider[ID].routing, 'smart')
  assert.equal(config.provider[ID].models['SCNet-Max'].tool_call, true)

  const own = { name: 'My SCNet', models: { personal: {} } }
  config.provider[ID] = own
  await hooks.config(config)
  assert.equal(config.provider[ID], own)
})

test('manual sign-in requires a useful account label', () => {
  const method = hooks.auth.methods[1]
  assert.equal(method.authorize({ label: '主账号', quota: 'skip' }).type, 'success')
  assert.equal(method.authorize({ label: '   ', quota: 'skip' }).type, 'failed')
  assert.equal(method.authorize({ label: '主账号' }).type, 'failed')
  assert.equal(method.authorize({ label: '主账号', quota: 'console', consoleCookie: 'session=1' }).type, 'failed')
  assert.equal(method.authorize({
    label: '主账号',
    quota: 'console',
    consoleCookie: 'session=1',
    consoleToken: 'eyJfixture',
  }).type, 'success')
  assert.match(method.prompts[0].validate('a'.repeat(61)), /1–60/)
})

test('provider models come from the authenticated SCNet catalog', async () => {
  const send = mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    assert.equal(url.origin, 'https://api.scnet.cn')
    assert.equal(url.pathname, '/api/llm/v1/models')
    return new Response(JSON.stringify({
      data: [{ id: 'SCNet-Max' }, { id: 'GLM-5.4' }, { id: 'GLM-5.4' }, { id: 'bad model' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  const provider = { models: { 'SCNet-Max': { limit: { context: 0, output: 0 } } } }
  const models = await hooks.provider.models(provider, { auth: key('sk-catalog') })
  assert.deepEqual(Object.keys(models), ['SCNet-Max', 'GLM-5.4'])
  assert.equal(models['SCNet-Max'].api.id, 'SCNet-Max')
  assert.equal(models['GLM-5.4'].capabilities.toolcall, true)
  assert.equal(send.mock.callCount(), 1)
})

test('provider models fall back to configured models when discovery fails', async () => {
  mock.method(globalThis, 'fetch', async () => new Response('offline', { status: 503 }))
  const provider = { models: { 'SCNet-Max': { name: 'SCNet-Max' } } }
  const models = await hooks.provider.models(provider, { auth: key('sk-offline') })
  assert.equal(models, provider.models)
})

test('loader injects the fresh key and refuses foreign URLs', async () => {
  let auth = key('sk-old')
  const loader = await hooks.auth.loader(async () => auth)
  auth = key('sk-new')
  const body = JSON.stringify({ model: 'SCNet-Max', messages: [], stream: true })
  mock.method(globalThis, 'fetch', async (request) => {
    assert.equal(request.url, `${BASE}/chat/completions`)
    assert.equal(request.redirect, 'error')
    assert.equal(request.headers.get('authorization'), 'Bearer sk-new')
    for (const name of ['x-api-key', 'cookie', 'proxy-authorization']) {
      assert.equal(request.headers.has(name), false)
    }
    assert.equal(await request.text(), body)
    return new Response('ok')
  })
  await loader.fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    body,
    headers: {
      authorization: 'Bearer client-key',
      'x-api-key': 'client',
      cookie: 'session=client',
      'proxy-authorization': 'client',
      'content-type': 'application/json',
    },
  })

  const send = mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network') })
  for (const url of [
    'https://example.com/chat/completions',
    'http://api.scnet.cn/api/llm/v1/chat/completions',
    `${BASE}/models`,
    `${BASE}/chat/completions/extra`,
    `${BASE}/chat/completions#fragment`,
  ]) {
    await assert.rejects(loader.fetch(url), /outside the SCNet/)
  }
  assert.equal(send.mock.callCount(), 0)
})

test('missing auth fails closed without a network request', async () => {
  const send = mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network') })
  await assert.rejects(hooks.auth.loader(async () => undefined), /请重新登录/)
  await assert.rejects(hooks.auth.loader(async () => key(' ')), /请重新登录/)
  let auth = key('sk-ok')
  const loader = await hooks.auth.loader(async () => auth)
  auth = key(' ')
  await assert.rejects(loader.fetch(`${BASE}/chat/completions`), /请重新登录/)
  assert.equal(send.mock.callCount(), 0)
})

test('streaming responses pass through without buffering', async () => {
  const loader = await hooks.auth.loader(async () => key('sk-stream'))
  let controller
  const response = new Response(new ReadableStream({
    start(value) { controller = value },
  }), { headers: { 'content-type': 'text/event-stream' } })
  mock.method(globalThis, 'fetch', async () => response)
  const got = await loader.fetch(`${BASE}/chat/completions`)
  assert.equal(got, response)
  const reader = got.body.getReader()
  const chunk = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'
  controller.enqueue(new TextEncoder().encode(chunk))
  assert.equal(new TextDecoder().decode((await reader.read()).value), chunk)
  controller.close()
  assert.equal((await reader.read()).done, true)
})

test('usage reports balance and the daily check-in state from the console session', async () => {
  const auth = {
    type: 'api',
    key: 'sk-usage',
    metadata: {
      email: '超算互联网 · 测试账号',
      consoleCookie: 'session=fixture',
      consoleToken: 'eyJfixture',
      accountId: 'fixture-account',
    },
  }
  const requests = []
  mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    requests.push({ path: url.pathname, body: init?.body })
    assert.equal(url.pathname, '/acx/charge/account/llmapi/resource/list/statistics')
    return new Response(JSON.stringify({
      code: 0,
      data: {
        list: [{
          resourceType: 'llmapi',
          resourceId: 'SCNet-Max',
          balance: 59_976_677,
          expireTime: '2026-12-16 23:59:59',
        }],
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  const usage = await hooks.auth.usage(async () => auth)
  assert.equal(usage.user, '超算互联网 · 测试账号')
  assert.equal(usage.balance, '5997.7 万 Tokens')
  assert.match(usage.plan, /SCNet-Max/)
  assert.match(usage.plan, /每日 3000 万 Tokens/)
  assert.equal(usage.windows[0].name, '今日签到')
  assert.equal(requests.length, 1)
  assert.match(String(requests[0].body), /fixture-account/)
})

test('a manual console account never falls back to the host account id', async () => {
  const stateFile = join(process.env.DSH_HOME, '.scnet-connect-state.json')
  writeFileSync(stateFile, JSON.stringify({ accountId: 'host-account-should-not-leak' }))
  const bodies = []
  mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    bodies.push({ path: url.pathname, body: String(init?.body ?? '') })
    return new Response(JSON.stringify({ code: 0, data: { list: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  try {
    const auth = {
      type: 'api',
      key: 'sk-manual',
      metadata: {
        email: '超算互联网 · 小号',
        source: 'manual-console',
        consoleCookie: 'session=fixture',
        consoleToken: 'eyJfixture',
      },
    }
    await hooks.auth.usage(async () => auth)
    assert.equal(bodies.length > 0, true)
    assert.equal(bodies.some((row) => row.body.includes('host-account-should-not-leak')), false)
  } finally {
    writeFileSync(stateFile, '{}')
  }
})

test('auth.checkin claims the daily grant through a stored console session', async () => {
  const paths = []
  mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input)
    paths.push(url.pathname)
    if (url.pathname.endsWith('/published/list')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { records: [{ marketActivityId: '8pL1aTrZ', activityName: '客户端每日领取Token活动' }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.pathname.endsWith('/redeem-status')) {
      return new Response(JSON.stringify({ code: 0, data: { activityStatusList: [{ activityCode: '8pL1aTrZ', status: 0 }] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.pathname.endsWith('/claim-and-redeem')) {
      return new Response(JSON.stringify({ code: 0, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    throw new Error(`unexpected ${url.pathname}`)
  })
  const result = await hooks.auth.checkin(async () => ({
    type: 'api',
    metadata: { consoleCookie: 'session=fixture', consoleToken: 'eyJfixture' },
  }))
  assert.equal(result.outcome, 'claimed')
  assert.equal(result.credit, 30_000_000)
  assert.deepEqual(paths, [
    '/acx/operation/market/activity/published/list',
    '/acx/market/coupon/redeem-status',
    '/acx/market/coupon/claim-and-redeem',
  ])
})

test('auth.checkin says done when the daily activity is already claimed', async () => {
  mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/published/list')) {
      return new Response(JSON.stringify({ code: 0, data: { records: [{ marketActivityId: '8pL1aTrZ' }] } }), { status: 200 })
    }
    if (url.pathname.endsWith('/redeem-status')) {
      return new Response(JSON.stringify({ code: 0, data: { activityStatusList: [{ activityCode: '8pL1aTrZ', status: 20 }] } }), { status: 200 })
    }
    throw new Error('claim should not be called')
  })
  const result = await hooks.auth.checkin(async () => ({
    type: 'api',
    metadata: { consoleCookie: 'session=fixture', consoleToken: 'eyJfixture' },
  }))
  assert.deepEqual(result, { outcome: 'done', message: '今日 3000 万 Tokens 已领取' })
})

test('usage without a session stays signed in and explains the missing quota link', async () => {
  const usage = await hooks.auth.usage(async () => key())
  assert.equal(usage.signIn, 'kept')
  assert.match(usage.error, /未连接 SCNet 控制台或客户端/)
})

test('account management only removes the confirmed Magpie account', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'scnet-daily-accounts-'))
  const file = join(directory, 'plugin-auth.json')
  writeFileSync(file, JSON.stringify({
    'scnet-daily': { type: 'api', key: 'sk-main', metadata: { email: '主账号' } },
    'scnet-daily#alt': { type: 'api', key: 'sk-alt', metadata: { email: '备用账号' } },
    'scnet-daily#id-only': { type: 'api', key: 'sk-id-only', metadata: { accountId: '1234567890123456789' } },
    other: { type: 'api', key: 'sk-other', metadata: { email: '其他插件' } },
  }))
  writeFileSync(join(directory, '.scnet-connect.json'), JSON.stringify({ autoCheckin: false }))
  const removed = []
  const plugin = await SCNetDailyPlugin({
    directory,
    client: {
      auth: {
        async remove({ path }) {
          removed.push(path.id)
          const all = JSON.parse(readFileSync(file, 'utf8'))
          delete all[path.id]
          writeFileSync(file, JSON.stringify(all))
        },
      },
    },
  })
  const manage = plugin.auth.methods.find((method) => String(method.label).includes('管理已保存账号'))
  assert.ok(manage)
  const list = await manage.ask()
  assert.equal(list.type, 'select')
  assert.equal(list.options.length, 3)
  assert.equal(list.options.some((option) => String(option.label).includes('1234567890123456789')), false)
  assert.equal(list.options.some((option) => String(option.label).includes('1234••••6789')), true)
  const token = list.options[0].value
  const confirm = await manage.ask({ account: token })
  assert.equal(confirm.key, 'confirm')
  const done = await manage.ask({ account: token, confirm: confirm.options[0].value })
  assert.match(done.message, /已移除/)
  assert.equal(removed.length, 1)
  const left = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(Object.hasOwn(left, 'other'), true)
  assert.equal(Object.hasOwn(left, 'scnet-daily'), false)
  assert.equal(Object.hasOwn(left, 'scnet-daily#alt'), true)
  assert.equal(Object.keys(left).filter((key) => key.startsWith('scnet-daily')).length, 2)
})
