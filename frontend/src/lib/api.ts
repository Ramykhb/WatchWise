import axios, { type AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios'
import { useCallback, useEffect, useState } from 'react'
import { decideRefresh, refreshAcrossTabs, shouldEndSession } from './sessionRefresh.ts'

import { backendUrl } from './backendUrl.ts'

/** The shared Laravel API client (`/api/...`) for both application and auth requests. */
export const api = axios.create({
  baseURL: `${backendUrl}/api`,
  withCredentials: true,
  headers: { Accept: 'application/json' },
})

/**
 * `_retried`: already retried after a session refresh. `_failureRetries`: transient retries so far. `_probe`: the initial session check; it may refresh, but failing never
 * signs out or redirects. `_noRefresh`: never refresh for this request (the in-lock session re-check).
 */
type RetryableRequestConfig = InternalAxiosRequestConfig & { _retried?: boolean; _failureRetries?: number }

declare module 'axios' {
  interface AxiosRequestConfig {
    /** Additional attempts for transient GET/HEAD failures (default: 2). */
    retries?: number
    _probe?: boolean
    _noRefresh?: boolean
  }
}

const publicAuthEndpoints = [
  '/auth/login',
  '/auth/register',
  '/auth/refresh',
  '/auth/logout',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/resend-verification',
]
const guestRoutes = ['/', '/signin', '/signup', '/forgot-password', '/auth/callback', '/verify-email', '/terms', '/privacy', '/reset-password']
/** Pages that work without a session; a failed session check there must not bounce the visitor to the landing page. */
export function isGuestRoute(pathname: string): boolean {
  return guestRoutes.includes(pathname) || pathname === '/account-link' || pathname.startsWith('/account-link/')
}
export const SESSION_EXPIRED_EVENT = 'watchwise:session-expired'
/** Fired when the API refuses a request because the signed-in account's email is not verified yet. */
export const EMAIL_UNVERIFIED_EVENT = 'watchwise:email-unverified'
export const SESSION_REQUEST_TIMEOUT = 10_000

/** True for the API's 403 `{ code: 'email_unverified' }`: the account must verify its email before using the app. */
export function isEmailUnverified(error: unknown): boolean {
  return axios.isAxiosError(error)
    && error.response?.status === 403
    && (error.response.data as { code?: string } | undefined)?.code === 'email_unverified'
}

/** The emailed-link confirmations are authorised by their signature alone, so a 403/410 there is never a session problem. */
const signedLinkPaths = /^\/(me\/(email\/(confirm|authorize)|delete\/confirm)|auth\/verify-email)\//

export function shouldSkipRefresh(url?: string): boolean {
  if (!url) return false
  const path = url.startsWith('http') ? new URL(url).pathname : url.split('?')[0]
  const apiPath = path.startsWith('/api/') ? path.slice(4) : path
  return publicAuthEndpoints.some((endpoint) => path.endsWith(endpoint)) || signedLinkPaths.test(apiPath)
}

let refreshing = false
let clearingSession: Promise<void> | null = null
let failedRequests: Array<{
  config: RetryableRequestConfig
  resolve: (response: AxiosResponse) => void
  reject: (reason: unknown) => void
}> = []

function settleFailedRequests(error?: unknown) {
  failedRequests.forEach(({ config, resolve, reject }) => {
    if (error) reject(error)
    else void api(config).then(resolve, reject)
  })
  failedRequests = []
}

function clearSessionAndRedirect(): Promise<void> {
  if (clearingSession) return clearingSession

  // Auth cookies are HttpOnly; only the backend can revoke and expire them.
  clearingSession = api.post('/auth/logout', undefined, { timeout: SESSION_REQUEST_TIMEOUT })
    .catch(() => undefined)
    .then(() => {
      window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT))
      if (!isGuestRoute(window.location.pathname)) window.location.replace('/')
    })
    .finally(() => {
      clearingSession = null
    })

  return clearingSession
}

/** Stop waiting immediately when a page cancels its request. */
function waitForRetry(delay: number, config: RetryableRequestConfig): Promise<void> {
  return new Promise((resolve, reject) => {
    const signal = config.signal
    const cancel = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', cancel)
      reject(new axios.CanceledError('Request cancelled while waiting to retry'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', cancel)
      resolve()
    }, delay)
    signal?.addEventListener?.('abort', cancel)
    if (signal?.aborted) cancel()
  })
}

api.interceptors.response.use(undefined, async (error: AxiosError) => {
  const config = error.config as RetryableRequestConfig | undefined
  const status = error.response?.status

  // Retry reads in the shared client so hooks and direct requests get the same bounded recovery.
  // Writes must not be replayed: a lost response could still mean the server saved the change.
  const method = config?.method?.toLowerCase() ?? 'get'
  const transient = status === undefined || status === 408 || status === 429 || (status >= 500 && status <= 599)
  const attempt = config?._failureRetries ?? 0
  if (config && axios.isAxiosError(error) && !axios.isCancel(error) && !config.signal?.aborted
    && (method === 'get' || method === 'head') && transient && attempt < (config.retries ?? 2)) {
    config._failureRetries = attempt + 1
    await waitForRetry(1000 * 2 ** attempt, config)
    return api(config)
  }

  // Verification failures are authorization decisions; refreshing cannot verify an email. The auth state
  // was stale (e.g. the account changed in another tab), so tell it; the route guard then shows Verify email.
  if (isEmailUnverified(error)) {
    window.dispatchEvent(new Event(EMAIL_UNVERIFIED_EVENT))
    return Promise.reject(error)
  }

  const decision = decideRefresh({
    status,
    hasConfig: Boolean(config),
    aborted: Boolean(config?.signal?.aborted),
    skipUrl: shouldSkipRefresh(config?.url) || Boolean(config?._noRefresh),
    retried: Boolean(config?._retried),
  })
  if (!config || decision === 'reject') return Promise.reject(error)

  if (decision === 'clear') {
    if (shouldEndSession(config._probe)) await clearSessionAndRedirect()
    return Promise.reject(error)
  }

  config._retried = true

  if (refreshing) {
    return new Promise<AxiosResponse>((resolve, reject) => {
      failedRequests.push({ config, resolve, reject })
    })
  }

  refreshing = true

  try {
    // Serialised across tabs; inside the lock another tab may already have refreshed the shared cookie.
    await refreshAcrossTabs({
      isSessionValid: () => api.get('/auth/me', { timeout: SESSION_REQUEST_TIMEOUT, _noRefresh: true }).then(() => true, () => false),
      refresh: () => api.post('/auth/refresh', undefined, { timeout: SESSION_REQUEST_TIMEOUT }),
    })
  } catch (refreshError) {
    refreshing = false
    settleFailedRequests(refreshError)
    // A slow or unavailable server does not mean the refresh token is invalid.
    if (shouldEndSession(config._probe) && axios.isAxiosError(refreshError) && [401, 403].includes(refreshError.response?.status ?? 0)) {
      await clearSessionAndRedirect()
    }
    return Promise.reject(refreshError)
  }

  refreshing = false
  settleFailedRequests()
  return api(config)
})

// Responses by path, so a page opened before shows at once while it refreshes in the background,
// and requests for the same path that are already on their way are shared (React StrictMode
// mounts twice in development). Cleared on sign-out.
const cache = new Map<string, unknown>()
const inFlight = new Map<string, Promise<unknown>>()

// Bumped on every account change, so a response for the previous account is not cached.
let generation = 0

export function clearApiCache() {
  generation++
  cache.clear()
  inFlight.clear()
}

function fetchShared<T>(path: string, retries: number): Promise<T> {
  let request = inFlight.get(path) as Promise<T> | undefined
  if (!request) {
    const started = generation
    const shared: Promise<T> = api
      .get<T>(path, { retries })
      .then((response) => {
        if (started === generation) cache.set(path, response.data)
        return response.data
      })
      .finally(() => {
        // Only remove our own entry; after an account change the path may belong to a new request.
        if (inFlight.get(path) === shared) inFlight.delete(path)
      })
    request = shared
    inFlight.set(path, request)
  }
  return request
}

/** `key` says which request the data belongs to, so loading is derived instead of stored. */
type ApiState<T> = { key: string; data: T | undefined; error: unknown }

/**
 * Loads `path` from the API and keeps it in state. Cached data for the path shows immediately
 * and is refreshed. `setData` updates the value after a mutation; `reload` fetches again (the
 * previous data stays on screen meanwhile).
 */
/** `enabled: false` sends nothing (e.g. a signed-out visitor, whose 401 would end the session). */
export function useApi<T>(path: string, { enabled = true, retries = 2 }: { enabled?: boolean; retries?: number } = {}) {
  const [version, setVersion] = useState(0)
  const key = `${path}#${version}`
  const [state, setState] = useState<ApiState<T>>(() => ({ key: '', data: cache.get(path) as T | undefined, error: undefined }))
  // Data from another path (e.g. moving between profiles) is never shown for this one.
  const [shownPath, setShownPath] = useState(path)
  if (shownPath !== path) {
    setShownPath(path)
    setState({ key: '', data: cache.get(path) as T | undefined, error: undefined })
  }

  useEffect(() => {
    if (!enabled) return
    let active = true
    fetchShared<T>(path, retries)
      .then((data) => active && setState({ key, data, error: undefined }))
      .catch((error: unknown) => {
        if (!active) return
        // A failed refresh must not erase the last successful response.
        setState((current) => ({ ...current, key, error }))
      })
    return () => {
      active = false
    }
  }, [path, key, enabled, retries])

  const setData = useCallback(
    (update: T | ((current: T) => T)) => {
      setState((current) => {
        if (current.data === undefined) return current
        const data = typeof update === 'function' ? (update as (value: T) => T)(current.data) : update
        cache.set(path, data)
        return { ...current, data }
      })
    },
    [path],
  )
  const reload = useCallback(() => {
    cache.delete(path)
    setVersion((v) => v + 1)
  }, [path])

  return { data: state.data, error: state.error, loading: enabled && state.key !== key, setData, reload }
}

/** True when the request failed with this HTTP status (e.g. 404 → "not found" page). */
export const isStatus = (error: unknown, status: number) => axios.isAxiosError(error) && error.response?.status === status
