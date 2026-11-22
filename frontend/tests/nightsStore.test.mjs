import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

let get
mock.module('../src/lib/api.ts', { namedExports: { api: { get: (...args) => get(...args) } } })
mock.module('react', { namedExports: {
  useEffect() {},
  useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
} })
const { clearNights, loadNights, useNights } = await import('../src/pages/MovieNights/nightsStore.ts')
const empty = { upcoming: [], invitations: [], past: [] }
const night = { id: 1, title: 'Friday films' }
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }

test('failed first load remains an error, and retry can establish a genuinely empty account', async () => {
  clearNights()
  get = async () => { throw new Error('Unavailable') }
  await loadNights()
  assert.equal(useNights().loaded, false)
  assert.equal(useNights().loading, false)
  assert.match(useNights().error, /Couldn't load/)
  get = async () => ({ data: empty })
  await loadNights()
  assert.equal(useNights().loaded, true)
  assert.equal(useNights().error, null)
  assert.deepEqual(useNights().upcoming, [])
})

test('a failed refresh preserves previously loaded nights and retry clears the error', async () => {
  clearNights()
  get = async () => ({ data: { ...empty, upcoming: [night] } })
  await loadNights()
  get = async () => { throw new Error('Unavailable') }
  await loadNights()
  assert.equal(useNights().loaded, true)
  assert.deepEqual(useNights().upcoming, [night])
  assert.match(useNights().error, /try again/)
  const request = deferred()
  get = () => request.promise
  const retry = loadNights()
  assert.equal(useNights().loading, true)
  assert.equal(useNights().error, null)
  request.resolve({ data: empty })
  await retry
  assert.equal(useNights().loading, false)
})

test('concurrent loads share one request', async () => {
  clearNights()
  let calls = 0
  const request = deferred()
  get = () => { calls++; return request.promise }
  const first = loadNights()
  const second = loadNights()
  assert.equal(calls, 1)
  request.resolve({ data: empty })
  await Promise.all([first, second])
})

for (const fails of [false, true]) test(`an old account's late ${fails ? 'failure' : 'success'} cannot overwrite the current account`, async () => {
  clearNights()
  const old = deferred()
  get = () => old.promise
  const previous = loadNights()
  clearNights()
  const current = deferred()
  get = () => current.promise
  const next = loadNights()
  if (fails) old.reject(new Error('Old account failed'))
  else old.resolve({ data: { ...empty, upcoming: [night] } })
  await previous
  assert.equal(useNights().loading, true)
  assert.equal(useNights().loaded, false)
  assert.equal(useNights().error, null)
  current.resolve({ data: empty })
  await next
  assert.deepEqual(useNights().upcoming, [])
  assert.equal(useNights().loaded, true)
})
