import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import http, { createServer } from 'node:http'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { HttpClient } from '../src/http-client'

describe('httpClient', () => {
  const client = new HttpClient()
  let server: ReturnType<typeof createServer>
  let port: number
  const closed = vi.fn()

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url || '/', `http://localhost:${port}`)
      const pathname = url.pathname

      if (pathname === '/echo') {
        let body = Buffer.alloc(0)
        req.on('data', (chunk) => {
          body = Buffer.concat([body, chunk])
        })
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json', 'X-Echo': '1' })
          res.end(JSON.stringify({ method: req.method, headers: req.headers, body: body.toString() }))
        })
        return
      }

      if (pathname === '/partial' || pathname === '/abort') {
        res.on('close', closed)
        res.writeHead(200, { 'Content-Length': '100' })
        res.write('partial')
        if (pathname === '/abort')
          setTimeout(() => res.destroy(), 10)
        return
      }

      if (pathname === '/slow') {
        // never respond
        return
      }

      if (pathname === '/error') {
        res.writeHead(500)
        res.end('server error')
        return
      }

      if (pathname === '/data') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('hello world')
        return
      }

      res.writeHead(404)
      res.end('not found')
    })

    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        port = (server.address() as { port: number }).port
        resolve()
      })
    })
  })

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it('request() returns correct status, headers, and data for a successful request', async () => {
    const res = await client.request({ url: `http://localhost:${port}/data` })
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('text/plain')
    expect(res.data.toString()).toBe('hello world')
  })

  it('request() sends headers and body correctly', async () => {
    const body = Buffer.from(JSON.stringify({ foo: 'bar' }))
    const res = await client.request({
      url: `http://localhost:${port}/echo`,
      method: 'POST',
      headers: { 'X-Custom': 'value', 'Content-Type': 'application/json' },
      body,
    })
    expect(res.status).toBe(200)
    const json = JSON.parse(res.data.toString())
    expect(json.method).toBe('POST')
    expect(json.headers['x-custom']).toBe('value')
    expect(json.body).toBe(body.toString())
  })

  it.each(['/partial', '/abort'])('discards incomplete bodies and closes %s', async (route) => {
    closed.mockClear()
    await expect(client.download(`http://localhost:${port}${route}`, { timeout: 250 }))
      .rejects
      .toThrow(route === '/partial' ? 'Request timeout' : 'Premature close')
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1))
  })

  it('request() throws on timeout', async () => {
    await expect(
      client.request({ url: `http://localhost:${port}/slow`, timeout: 50 }),
    ).rejects.toThrow('Request timeout')
  })

  it('request() throws on network error (connection refused)', async () => {
    await expect(
      client.request({ url: 'http://localhost:1/data' }),
    ).rejects.toThrow()
  })

  it('download() returns buffer on success', async () => {
    const buf = await client.download(`http://localhost:${port}/data`)
    expect(buf.toString()).toBe('hello world')
  })

  it('download() throws when status >= 400', async () => {
    await expect(client.download(`http://localhost:${port}/error`)).rejects.toThrow(
      'Download failed with status 500',
    )
    await expect(client.download(`http://localhost:${port}/not-found`)).rejects.toThrow(
      'Download failed with status 404',
    )
  })
})

it('destroys a late response and ignores further events after timeout', async () => {
  vi.useFakeTimers()
  const req = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() })
  const res = Object.assign(new EventEmitter(), { destroy: vi.fn() })
  const spy = vi.spyOn(http, 'request').mockReturnValue(req as unknown as http.ClientRequest)
  try {
    const result = new HttpClient().request({ url: 'http://localhost', timeout: 10 }).catch(error => error)
    await vi.advanceTimersByTimeAsync(10)
    req.emit('response', res)
    res.emit('error', new Error('late'))
    req.emit('error', new Error('late'))
    res.emit('end')
    expect((await result).message).toBe('Request timeout')
    expect(req.destroy).toHaveBeenCalledTimes(1)
    expect(res.destroy).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  }
  finally {
    spy.mockRestore()
    vi.useRealTimers()
  }
})
