import { Buffer } from 'node:buffer'
import http from 'node:http'
import https from 'node:https'
import { URL } from 'node:url'

export interface RequestOptions {
  url: string
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: Buffer
  timeout?: number
  download?: boolean
  /** Absolute performance.now() deadline inherited from the caller. */
  deadline?: number
  /** Return the new absolute deadline after a timely, nonempty image chunk. */
  onDownloadProgress?: (now: number) => number
  onDownloadStatus?: (status: number) => void
}

export interface Response {
  status: number
  headers: Record<string, string | string[]>
  data: Buffer
}

// Pending, empty, reset and partial responses cannot be complete images.
export function hasResultBody(status: number) {
  return status >= 200 && status < 300 && ![202, 204, 205, 206].includes(status)
}

export class DownloadError extends Error {
  constructor(readonly status: number, readonly retryAfter?: string, readonly location?: string) {
    super(`Download failed with status ${status}`)
  }
}

export class HttpClient {
  async request(options: RequestOptions): Promise<Response> {
    const { url, method = 'GET', headers = {}, body, timeout = 30000 } = options
    let deadline = Math.min(performance.now() + timeout, options.deadline ?? Infinity)
    const expired = () => performance.now() >= deadline
    const parsed = new URL(url)

    if (parsed.username || parsed.password)
      throw new Error('Invalid remote URL')

    if (expired())
      throw new Error('Request timeout')

    return new Promise((resolve, reject) => {
      const requestModule = parsed.protocol === 'https:' ? https : http
      const req = requestModule.request(parsed, { method, headers })
      let settled = false
      let response: http.IncomingMessage | undefined
      // Keep one timer. Progress moves the deadline, so an old wakeup must
      // check the monotonic clock again before destroying the request.
      let timer = setTimeout(checkDeadline, Math.ceil(deadline - performance.now()))

      function checkDeadline() {
        if (settled)
          return
        const remaining = deadline - performance.now()
        if (remaining <= 0)
          return fail(new Error('Request timeout'))
        timer = setTimeout(checkDeadline, Math.ceil(remaining))
      }

      function fail(error: Error) {
        if (settled)
          return
        settled = true
        clearTimeout(timer)
        response?.destroy()
        req.destroy()
        reject(error)
      }

      req.on('error', fail)
      req.on('close', () => {
        if (!settled && !response)
          fail(new Error('Premature close'))
      })
      req.on('response', (res) => {
        response = res
        res.on('error', fail)
        if (settled) {
          res.destroy()
          return
        }
        // A download never consumes an error body. Decide at headers so a
        // later reset or stall cannot erase the status or Retry-After.
        if (options.download && method === 'GET' && res.statusCode && !hasResultBody(res.statusCode))
          return fail(new DownloadError(res.statusCode, String(res.headers['retry-after'] ?? ''), res.headers.location))
        if (expired())
          return fail(new Error('Request timeout'))
        const chunks: Buffer[] = []
        res.on('aborted', () => fail(new Error('Premature close')))
        res.on('close', () => fail(new Error('Premature close')))
        res.on('data', (chunk: Buffer) => {
          if (settled)
            return
          const now = performance.now()
          if (now >= deadline)
            return fail(new Error('Request timeout'))
          if (!chunk.length)
            return
          if (method === 'GET' && hasResultBody(res.statusCode ?? 0) && options.onDownloadProgress)
            deadline = options.onDownloadProgress(now)
          chunks.push(chunk)
        })
        res.on('end', () => {
          if (settled)
            return
          // A blocked event loop can deliver end before an overdue timer.
          if (expired())
            return fail(new Error('Request timeout'))
          if (!res.complete)
            return fail(new Error('Premature close'))
          const result = {
            status: res.statusCode || 0,
            headers: res.headers as Record<string, string | string[]>,
            data: Buffer.concat(chunks),
          }
          if (expired())
            return fail(new Error('Request timeout'))
          settled = true
          clearTimeout(timer)
          resolve(result)
        })
      })
      if (expired())
        return fail(new Error('Request timeout'))
      try {
        req.end(body)
      }
      catch {
        fail(new Error('Request failed'))
      }
    })
  }

  async download(url: string, options?: Omit<RequestOptions, 'url' | 'method' | 'download'>): Promise<Buffer> {
    const res = await this.request({ ...options, url, method: 'GET', download: true })
    if (!hasResultBody(res.status)) {
      throw new DownloadError(res.status, String(res.headers['retry-after'] ?? ''), String(res.headers.location ?? ''))
    }
    options?.onDownloadStatus?.(res.status)
    return res.data
  }
}
