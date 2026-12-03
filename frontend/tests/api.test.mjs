import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

let slots = []
let cursor = 0
let effects = []
let get
const client = { get: (...args) => get(...args), interceptors: { response: { use() {} } } }
mock.module('axios', { defaultExport: {
  create: () => client,
  isAxiosError: (error) => error?.isAxiosError === true,
  isCancel: () => false,
} })
// Model state and effect cleanup so request races can be tested without a DOM.
mock.module('react', { namedExports: {
  useState(initial) {
    const index = cursor++
    slots[index] ??= { value: typeof initial === 'function' ? initial() : initial }
    return [slots[index].value, (update) => {
      slots[index].value = typeof update === 'function' ? update(slots[index].value) : update
    }]
  },
  useEffect(effect, deps) {
    const index = cursor++
    if (!slots[index] || deps.some((dep, i) => dep !== slots[index].deps[i])) {
      slots[index]?.cleanup?.()
      slots[index] = { deps }
      effects.push(() => { slots[index].cleanup = effect() })
    }
  },
  useCallback: (callback) => callback,
} })
const { useApi, clearApiCache, isGuestRoute, shouldSkipRefresh } = await import('../src/lib/api.ts')
const flush = () => new Promise((resolve) => setImmediate(resolve))
const failure = (status) => Object.assign(new Error('Request failed'), {
  isAxiosError: true, response: status ? { status } : undefined,
})
function render(options) {
  cursor = 0
  const result = useApi('/rooms', options)
  effects.splice(0).forEach((effect) => effect())
  return result
}
function setup(t) {
  slots = []
  effects = []
  clearApiCache()
  t.after(() => slots.forEach((slot) => slot.cleanup?.()))
}

test('failed background refresh preserves rooms; manual retry updates them', async (t) => {
  setup(t)
  const data = { rooms: [{ id: 1 }] }
  get = async () => ({ data })
  render()
  await flush()
  let query = render()
  assert.deepEqual(query.data, data)
  get = async () => { throw failure(503) }
  query.reload()
  render()
  await flush()
  query = render()
  assert.equal(query.loading, false)
  assert.equal(query.error.response.status, 503)
  assert.deepEqual(query.data, data)
  get = async () => ({ data: { rooms: [{ id: 2 }] } })
  query.reload()
  render()
  await flush()
  query = render()
  assert.equal(query.error, undefined)
  assert.deepEqual(query.data.rooms, [{ id: 2 }])
})

test('hooks use the shared client retry policy by default and allow an override', async (t) => {
  setup(t)
  const configs = []
  get = async (_path, config) => { configs.push(config); return { data: {} } }
  render()
  await flush()
  const query = render()
  query.reload()
  render({ retries: 0 })
  await flush()
  assert.deepEqual(configs, [{ retries: 2 }, { retries: 0 }])
})

test('authorization errors are not retried', async (t) => {
  setup(t)
  let calls = 0
  get = async () => { calls++; throw failure(403) }
  render({ retries: 2 })
  await flush()
  const query = render({ retries: 2 })
  assert.equal(calls, 1)
  assert.equal(query.loading, false)
  assert.equal(query.error.response.status, 403)
})

test('account-link pages count as guest routes, lookalikes do not', () => {
  for (const path of ['/', '/signin', '/account-link', '/account-link/email-confirm', '/account-link/result']) assert.equal(isGuestRoute(path), true, path)
  for (const path of ['/account-link-evil', '/settings', '/account-linkx/a']) assert.equal(isGuestRoute(path), false, path)
})

test('signed confirm POSTs and auth endpoints never trigger a refresh', () => {
  const query = `?expires=1&signature=${'a'.repeat(64)}`
  for (const kind of ['email/confirm', 'email/authorize', 'delete/confirm']) {
    assert.equal(shouldSkipRefresh(`/me/${kind}/7/${'b'.repeat(64)}${query}`), true, kind)
    assert.equal(shouldSkipRefresh(`https://api.test/api/me/${kind}/7/x${query}`), true, kind)
  }
  assert.equal(shouldSkipRefresh(`/auth/verify-email/7/${'b'.repeat(64)}${query}`), true)
  assert.equal(shouldSkipRefresh(`https://api.test/api/auth/verify-email/7/x${query}`), true)
  assert.equal(isGuestRoute('/reset-password'), true)
  assert.equal(shouldSkipRefresh('/auth/login'), true)
  assert.equal(shouldSkipRefresh('/me'), false)
  assert.equal(shouldSkipRefresh('/me/email/cancel/7/x'), false)
})
