import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { profileDirForLabel, profileKeyForLabel } from '../lib/browser-login.mjs'

test('magpie web login profiles are isolated per account label', () => {
  const root = path.join('C:', 'profiles')
  assert.notEqual(
    profileDirForLabel(root, '主账号'),
    profileDirForLabel(root, '小号'),
  )
  assert.notEqual(
    profileDirForLabel(root, 'a/b'),
    profileDirForLabel(root, 'a-b'),
    'labels that sanitize to the same slug must still use different profiles',
  )
})

test('magpie profile keys cannot escape the profile root', () => {
  const key = profileKeyForLabel('../../outside')
  assert.equal(key.includes('/'), false)
  assert.equal(key.includes('\\'), false)
  assert.equal(key.includes('..'), false)
})
