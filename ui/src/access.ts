import { signal } from '@preact/signals'

export interface Access { enabled: boolean; authorized: boolean; error: string | null }
export const access = signal<Access | null>(null)
let token: string | null = null
let generation = 0
let requests = new AbortController()

/** A page-local credential: deliberately never stored in cookies or browser storage. */
export const accessToken = () => token
export const accessUrl = (url: string) => token ? url + (url.includes('?') ? '&' : '?') + 'access=' + encodeURIComponent(token) : url

export function setAccessToken (next: string | null) {
  token = next
  generation++
  requests.abort()
  requests = new AbortController()
}

export async function refreshAccess () {
  const current = generation
  const response = await fetch('/api/lock', { cache: 'no-store', ...(token ? { headers: { Authorization: 'Bearer ' + token } } : {}) })
  if (!response.ok) throw new Error('Sperrstatus konnte nicht geladen werden.')
  const state: Access = await response.json()
  if (current !== generation) return
  if (!state.authorized && access.peek()?.authorized) setAccessToken(null)
  const previous = access.peek()
  if (!previous || previous.enabled !== state.enabled || previous.authorized !== state.authorized || previous.error !== state.error) access.value = state
}

/** Adds the current page credential to API calls and cancels them when the page is locked. */
export function authFetch (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!token) return fetch(input, init)
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  headers.set('Authorization', 'Bearer ' + token)
  return fetch(input, { ...init, headers, signal: init?.signal ? AbortSignal.any([init.signal, requests.signal]) : requests.signal }).then(response => {
    if (response.status === 401 && !String(input).startsWith('/api/lock/')) {
      setAccessToken(null)
      access.value = { enabled: true, authorized: false, error: null }
    }
    return response
  })
}
