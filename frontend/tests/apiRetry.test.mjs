import assert from 'node:assert/strict'
import { test } from 'node:test'
import axios from 'axios'

const { api } = await import('../src/lib/api.ts')
const flush = () => new Promise((resolve) => setImmediate(resolve))

function setup(t, outcomes) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const originalAdapter = api.defaults.adapter
  const calls = []
  api.defaults.adapter = async (config) => {
    calls.push(config)
    const status = outcomes[Math.min(calls.length - 1, outcomes.length - 1)]
    const response = { status, statusText: String(status), data: { loaded: true }, headers: {}, config }
    if (status === 200) return response
    throw new axios.AxiosError('Temporary failure', status ? 'ERR_BAD_RESPONSE' : 'ERR_NETWORK', config, {}, status ? response : undefined)
  }
  t.after(() => { api.defaults.adapter = originalAdapter })
  return calls
}

for (const path of ['/movies?list=upcoming', '/watched-recommendations', '/people-recommendations', '/movies/trending?type=movie', '/movies/trending?type=tv', '/home']) {
  test(`${path} automatically recovers after two transient failures`, async (t) => {
    const calls = setup(t, [undefined, 503, 200])
    let settled = false
    const request = api.get(path).finally(() => { settled = true })
    await flush()
    assert.equal(settled, false)
    t.mock.timers.tick(999)
    await flush()
    assert.equal(calls.length, 1)
    t.mock.timers.tick(1)
    await flush()
    assert.equal(calls.length, 2)
    assert.equal(settled, false)
    t.mock.timers.tick(2000)
    const response = await request
    assert.equal(calls.length, 3)
    assert.deepEqual(response.data, { loaded: true })
  })
}

test('persistent failures stop after three attempts', async (t) => {
  const calls = setup(t, [500])
  const rejected = assert.rejects(api.get('/home'), (error) => error.response?.status === 500)
  await flush()
  t.mock.timers.tick(1000)
  await flush()
  t.mock.timers.tick(2000)
  await rejected
  t.mock.timers.tick(60_000)
  assert.equal(calls.length, 3)
})

for (const status of [408, 429, 502, 504]) {
  test(`HTTP ${status} is retried`, async (t) => {
    const calls = setup(t, [status, 200])
    const request = api.get('/home')
    await flush()
    t.mock.timers.tick(1000)
    await request
    assert.equal(calls.length, 2)
  })
}

for (const status of [400, 403, 404, 422]) {
  test(`HTTP ${status} fails without a transient retry`, async (t) => {
    const calls = setup(t, [status])
    await assert.rejects(api.get('/home'))
    t.mock.timers.tick(60_000)
    assert.equal(calls.length, 1)
  })
}

for (const method of ['post', 'put', 'patch', 'delete']) {
  test(`${method} writes are never replayed on transient failures`, async (t) => {
    const calls = setup(t, [503])
    await assert.rejects(api.request({ method, url: '/reviews' }))
    t.mock.timers.tick(60_000)
    assert.equal(calls.length, 1)
  })
}

test('cancelling during backoff rejects immediately and prevents another attempt', async (t) => {
  const calls = setup(t, [503])
  const controller = new AbortController()
  const rejected = assert.rejects(api.get('/home', { signal: controller.signal }), axios.isCancel)
  await flush()
  controller.abort()
  await rejected
  t.mock.timers.tick(60_000)
  assert.equal(calls.length, 1)
})

test('requests can opt out of automatic retries', async (t) => {
  const calls = setup(t, [503])
  await assert.rejects(api.get('/home', { retries: 0 }))
  t.mock.timers.tick(60_000)
  assert.equal(calls.length, 1)
})
