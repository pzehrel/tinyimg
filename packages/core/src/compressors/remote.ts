import type { HttpClient, RequestOptions, Response } from '../http-client'
import process from 'node:process'
import { AccountError, ClientError, ConnectionError, ServerError } from '../errors'
import { DownloadError, hasResultBody } from '../http-client'

export interface RemoteOptions {
  timeoutMs?: number
  totalTimeoutMs?: number
}

function milliseconds(value: number | undefined, env: string | undefined) {
  const ms = value ?? Number(env)
  return Number.isInteger(ms) && ms > 0 && ms <= 2147483647 ? ms : undefined
}

export function remoteBudget(options: RemoteOptions = {}, trace: string[] = []) {
  const requestLimit = milliseconds(options.timeoutMs, process.env.TINYIMG_TIMEOUT_MS)
  const totalLimit = milliseconds(options.totalTimeoutMs, process.env.TINYIMG_TOTAL_TIMEOUT_MS)
  const deadline = performance.now() + (totalLimit ?? 120000)
  return {
    trace,
    deadline,
    nextUploadAt: 0,
    redirects: 0,
    remaining: () => Math.floor(deadline - performance.now()),
    timeout: requestLimit ?? 60000,
    requestLimit,
    totalLimit,
  }
}

type Budget = ReturnType<typeof remoteBudget>

function backoff(header: string, attempt: number, base: number) {
  const requested = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()
  return Math.max(base * 2 ** (attempt - 1), requested || 0)
}

function reason(error: unknown) {
  if (error instanceof Error && ['Request timeout', 'Premature close', 'ECONNREFUSED'].includes(error.message))
    return error.message
  return 'Network error'
}

function targetUrl(base: string, location: string | undefined, status: number, compressor: string) {
  try {
    if (location?.trim()) {
      const target = new URL(location, base)
      target.hash = ''
      if (target.protocol === 'https:' && !target.username && !target.password)
        return target
    }
  }
  catch {
    // Parser errors can contain signed URLs.
  }
  throw new ClientError('Invalid result URL', status, compressor)
}

function webOutput({ status, data }: Response) {
  let url: unknown
  try {
    url = JSON.parse(data.toString())?.output?.url
  }
  catch {
    throw new ClientError('invalid JSON response', status, 'WebCompressor')
  }
  if (typeof url !== 'string' || !url)
    throw new ClientError('missing output url', status, 'WebCompressor')
  return url
}

async function waitWithinBudget(delay: number, budget: Budget, compressor: string) {
  if (delay <= 0)
    return
  if (delay >= budget.remaining()) {
    budget.trace.push('Retry-After exceeds deadline')
    throw new ConnectionError('Total timeout', undefined, compressor)
  }
  budget.trace.push(`retry in ${delay}ms`)
  await new Promise(resolve => setTimeout(resolve, delay))
}

async function requestOnce(client: HttpClient, request: RequestOptions, budget: Budget, label: string, compressor: string) {
  const start = performance.now()
  // Only this GET can outlive the default budget. Its next attempt still
  // starts against budget.deadline, which progress never changes.
  let deadline = Math.min(start + budget.timeout, budget.deadline)
  const hardStop = Math.min(
    start + (budget.requestLimit ?? Infinity),
    budget.totalLimit === undefined ? Infinity : budget.deadline,
  )
  const onDownloadProgress = (now: number) => {
    deadline = Math.min(now + budget.timeout, hardStop)
    return deadline
  }
  const timeout = Math.min(budget.timeout, Math.ceil(deadline - start))
  if (timeout <= 0) {
    budget.trace.push(`${label} deadline`)
    throw new ConnectionError('Total timeout', undefined, compressor)
  }
  let status = 0
  let retryAfter = ''
  let problem = ''
  let response: Response | undefined
  let location: string | undefined
  try {
    if (request.method === 'POST') {
      response = await client.request({ ...request, timeout, deadline })
    }
    else {
      let downloadStatus = 200
      const data = await client.download(request.url, {
        headers: request.headers,
        timeout,
        deadline,
        onDownloadProgress,
        onDownloadStatus: (code) => { downloadStatus = code },
      })
      response = { data, status: downloadStatus, headers: {} }
    }
    // The continuation may resume after the HTTP response already settled.
    if (performance.now() >= deadline)
      throw new Error('Request timeout')
    status = response.status
    retryAfter = String(response.headers['retry-after'] ?? '')
    location = Array.isArray(response.headers.location) ? response.headers.location[0] : response.headers.location
  }
  catch (error) {
    if (error instanceof DownloadError) {
      status = error.status
      retryAfter = error.retryAfter ?? ''
      location = error.location
    }
    else if (error instanceof ClientError) {
      status = error.status
      throw new ClientError('Invalid response', status, compressor)
    }
    else {
      problem = reason(error)
    }
  }
  finally {
    budget.trace.push(`${label} ${Math.round(performance.now() - start)}ms status=${status || problem || 'invalid'}`)
  }
  return { status, problem, response, location, retryAfter }
}

// A redirect keeps the retry count. Once a GET starts it can never become a POST.
export async function transfer(
  channel: 'api' | 'web',
  client: HttpClient,
  request: RequestOptions,
  budget: Budget,
  base = 1000,
  onRateLimit?: () => void,
) {
  const upload = request.method === 'POST'
  const stage = upload ? 'upload+compress' : 'download'
  const compressor = channel === 'api' ? 'ApiCompressor' : 'WebCompressor'
  if (upload)
    await waitWithinBudget(Math.ceil(budget.nextUploadAt - performance.now()), budget, compressor)
  let { url, headers } = request
  const visited = new Set([url])
  let attempt = 1
  for (;;) {
    const label = `${channel} ${stage} attempt=${attempt}`
    const { status, problem, response, location, retryAfter } = await requestOnce(
      client,
      { ...request, url, headers },
      budget,
      label,
      compressor,
    )
    const redirect = [301, 302, 303, 307, 308].includes(status)
    const pending = status === 202
    if (redirect && ++budget.redirects > 5)
      throw new ClientError('Too many redirects', status, compressor)

    // A 301/302/303 after POST points to a GET. Only 307/308 preserve
    // the body and credentials, and only on the original HTTPS origin.
    if (redirect && (!upload || status === 307 || status === 308)) {
      const target = targetUrl(url, location, status, compressor)
      const sameOrigin = target.origin === new URL(url).origin
      if (visited.has(target.href) || (upload && !sameOrigin))
        throw new ClientError('Invalid redirect', status, compressor)
      visited.add(target.href)
      if (!sameOrigin)
        headers = undefined
      url = target.href
      await waitWithinBudget(backoff(retryAfter, 1, 0), budget, compressor)
      continue
    }
    if (response && (hasResultBody(status) || (upload && (pending || redirect)))) {
      if (!upload)
        return { ...response, url }
      const useLocation = channel === 'api' || redirect || (pending && location)
      const target = targetUrl(url, useLocation ? location : webOutput(response), status, compressor)
      if (pending || redirect)
        await waitWithinBudget(backoff(retryAfter, 1, pending ? base : 0), budget, compressor)
      return { ...response, url: target.href }
    }
    if (!upload && pending && location) {
      const target = targetUrl(url, location, status, compressor)
      if (target.origin !== new URL(url).origin)
        headers = undefined
      url = target.href
    }

    const message = `failed with status ${status}`
    if (upload && channel === 'api' && (status === 401 || status === 429)) {
      budget.nextUploadAt = performance.now() + backoff(retryAfter, 1, 0)
      throw new AccountError(message, status, compressor)
    }
    if (status === 429)
      onRateLimit?.()
    const transient = upload ? channel === 'web' && status === 429 : pending || problem || status === 408 || status === 429 || status >= 500
    if (transient && attempt < 3) {
      const delay = backoff(retryAfter, attempt, base)
      if (delay < budget.remaining()) {
        attempt++
        budget.trace.push(`retry in ${delay}ms`)
        await new Promise(resolve => setTimeout(resolve, delay))
        continue
      }
      budget.trace.push('retry exceeds deadline')
    }
    if (problem)
      throw new ConnectionError(problem, new Error(problem), compressor)
    if (status >= 500)
      throw new ServerError(message, status, compressor)
    throw new ClientError(message, status, compressor)
  }
}
