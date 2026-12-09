import assert from 'node:assert/strict'
import { afterEach, test, mock } from 'node:test'

import { ScnetConsole } from '../lib/console.js'

const COOKIE = 'session=fixture'
const TOKEN = 'eyJfixture'
const DAILY = '8pL1aTrZ'
const api = new ScnetConsole({ consoleCookie: COOKIE, consoleToken: TOKEN })

afterEach(() => mock.restoreAll())

const json = (value) => new Response(JSON.stringify(value), {
  status: 200,
  headers: { 'content-type': 'application/json' },
})

test('lists client activities and reads per-activity claim status', async () => {
  const paths = []
  mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input)
    paths.push(url.pathname)
    if (url.pathname.endsWith('/published/list')) {
      return json({ code: 0, data: { records: [{ marketActivityId: DAILY, activityName: '客户端每日领取Token活动' }] } })
    }
    if (url.pathname.endsWith('/redeem-status')) {
      return json({ code: 0, data: { activityStatusList: [{ activityCode: DAILY, status: 20 }] } })
    }
    return json({ code: 1, msg: 'unexpected' })
  })

  const activities = await api.listActivities()
  assert.equal(activities[0].marketActivityId, DAILY)
  const status = await api.claimStatus([DAILY])
  assert.equal(status.get(DAILY), true)
  assert.deepEqual(paths, [
    '/acx/operation/market/activity/published/list',
    '/acx/market/coupon/redeem-status',
  ])
})

test('claims the daily code and treats an idempotent 1004 as already claimed', async () => {
  const bodies = []
  mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input)
    assert.equal(url.pathname, '/acx/market/coupon/claim-and-redeem')
    assert.equal(init.headers.Token, TOKEN)
    assert.equal(init.headers.Cookie, COOKIE)
    bodies.push(JSON.parse(init.body))
    return json({ code: 1004, msg: '已领取' })
  })

  const result = await api.claimActivity(DAILY)
  assert.deepEqual(result, { alreadyClaimed: true })
  assert.deepEqual(bodies, [{ activityCode: DAILY }])
})

test('cookie-only requests omit the Token header', async () => {
  let headers
  mock.method(globalThis, 'fetch', async (_input, init) => {
    headers = init.headers
    return json({ code: 0, data: { records: [] } })
  })
  const cookieOnly = new ScnetConsole({ consoleCookie: COOKIE, cookieOnly: true })
  await cookieOnly.listActivities()
  assert.equal(Object.hasOwn(headers, 'Token'), false)
  assert.equal(headers.Cookie, COOKIE)
})

test('reads free-token resources for the resolved account', async () => {
  mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input)
    assert.equal(url.pathname, '/acx/charge/account/llmapi/resource/list/statistics')
    assert.deepEqual(JSON.parse(init.body), { accountId: 'acct-1' })
    return json({
      code: 0,
      data: {
        list: [
          { resourceType: 'llmapi', resourceId: 'SCNet-Max', balance: 30_000_000, expireTime: '2026-12-16 23:59:59' },
        ],
      },
    })
  })
  const rows = await api.freeCredits('acct-1')
  assert.equal(rows[0].resourceId, 'SCNet-Max')
  assert.equal(rows[0].balance, 30_000_000)
})
