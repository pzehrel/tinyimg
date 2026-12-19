import type { HttpClient, RequestOptions } from '../http-client'
import process from 'node:process'
import { AccountError, ClientError, ConnectionError, ServerError } from '../errors'
import { DownloadError } from '../http-client'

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

// Each loop owns exactly one stage. Only explicit Web throttling can repeat a POST.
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
  const wait = Math.ceil(budget.nextUploadAt - performance.now())
  if (upload && wait > 0) {
    if (wait >= budget.remaining()) {
      budget.trace.push('Retry-After exceeds deadline')
      throw new ConnectionError('Total timeout', undefined, compressor)
    }
    budget.trace.push(`retry in ${wait}ms`)
    await new Promise(resolve => setTimeout(resolve, wait))
  }
  for (let attempt = 1; ; attempt++) {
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
    const label = `${channel} ${stage} attempt=${attempt}`
    if (timeout <= 0) {
      budget.trace.push(`${label} deadline`)
      throw new ConnectionError('Total timeout', undefined, compressor)
    }
    let status = 0
    let retryAfter = ''
    let problem = ''
    try {
      const response = upload
        ? await client.request({ ...request, timeout, deadline })
        : {
            data: await client.download(request.url, { headers: request.headers, timeout, deadline, onDownloadProgress }),
            status: 200,
            headers: {} as Record<string, string | string[]>,
          }
      // The continuation may resume after the HTTP response already settled.
      if (performance.now() >= deadline)
        throw new Error('Request timeout')
      status = response.status
      retryAfter = String(response.headers['retry-after'] ?? '')
      if (!upload || status === (channel === 'api' ? 201 : 200))
        return response
    }
    catch (error) {
      if (error instanceof DownloadError) {
        status = error.status
        retryAfter = error.retryAfter ?? ''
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

    const message = `failed with status ${status}`
    if (upload && channel === 'api' && (status === 401 || status === 429)) {
      budget.nextUploadAt = performance.now() + backoff(retryAfter, 1, 0)
      throw new AccountError(message, status, compressor)
    }
    if (status === 429)
      onRateLimit?.()
    const transient = upload ? channel === 'web' && status === 429 : problem || status === 408 || status === 429 || status >= 500
    if (transient && attempt < 3) {
      const delay = backoff(retryAfter, attempt, base)
      if (delay < budget.remaining()) {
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
