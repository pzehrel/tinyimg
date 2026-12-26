import { Buffer } from 'node:buffer'
import { afterEach, expect, it, vi } from 'vitest'
import { apiCompress } from '../src/compressors/api'
import { remoteBudget, transfer } from '../src/compressors/remote'
import { webCompress } from '../src/compressors/web'
import { HttpClient } from '../src/http-client'

afterEach(() => vi.useRealTimers())

const output = 'https://example.invalid/result'
const data = Buffer.from('image')
function response(status: number, location = output) {
  return { status, headers: { location }, data: Buffer.from(JSON.stringify({ output: { url: location } })) }
}

for (const channel of ['api', 'web'] as const) {
  it(`checks every 2xx, 3xx, 4xx and 5xx ${channel} upload against a valid-looking result`, async () => {
    vi.useFakeTimers()
    const client = new HttpClient()
    const request = vi.spyOn(client, 'request')
    for (let status = 200; status < 600; status++) {
      request.mockClear().mockImplementation(async options => options.method === 'POST'
        ? response(status)
        : { status: 200, headers: {}, data })
      const result = (channel === 'web' ? webCompress(data, client) : apiCompress(data, 'fake', client)).catch(() => null)
      await vi.runAllTimersAsync()
      const usable = (status < 300 && ![204, 205, 206].includes(status)) || [301, 302, 303].includes(status)
      expect((await result)?.buffer, String(status)).toEqual(usable ? data : undefined)
      const gets = request.mock.calls.filter(([o]) => o.method === 'GET')
      expect(gets.map(([o]) => o.url), String(status)).toEqual(usable ? [output] : [])
      expect(request.mock.calls.length - gets.length).toBe(channel === 'web' && status === 429 ? 3 : 1)
      expect(gets[0]?.[0].headers?.Authorization).toBeUndefined()
    }
  })
}

it('waits for pending work without repeating POST and reports the final response status', async () => {
  vi.useFakeTimers({ now: 0 })
  const client = new HttpClient()
  const budget = remoteBudget({ totalTimeoutMs: 6000 })
  const request = vi.spyOn(client, 'request')
    .mockResolvedValueOnce({ status: 202, headers: { 'retry-after': '2', 'location': '/pending' }, data: Buffer.alloc(0) })
    .mockResolvedValueOnce({ status: 202, headers: { 'retry-after': '3' }, data })
    .mockResolvedValueOnce({ status: 303, headers: { location: 'done' }, data })
    .mockResolvedValueOnce({ status: 203, headers: {}, data })
  const result = webCompress(data, client, 1000, budget).catch(() => null)
  await vi.runAllTimersAsync()
  expect((await result)?.buffer).toEqual(data)
  expect(Date.now()).toBe(5000)
  expect(request.mock.calls.map(([o]) => [o.method, o.url])).toEqual([
    ['POST', 'https://tinypng.com/backend/opt/shrink'],
    ['GET', 'https://tinypng.com/pending'],
    ['GET', 'https://tinypng.com/pending'],
    ['GET', 'https://tinypng.com/done'],
  ])
  expect(budget.trace.at(-1)).toMatch(/status=203$/)
})

it.each([307, 308])('keeps upload credentials and body on the same origin for %i', async (status) => {
  const client = new HttpClient()
  const request = vi.spyOn(client, 'request')
    .mockResolvedValueOnce(response(status, '/new/upload'))
    .mockResolvedValueOnce(response(201, 'file'))
    .mockResolvedValueOnce({ status: 200, headers: {}, data })
  await apiCompress(data, 'fake', client)
  expect(request.mock.calls.map(([o]) => o.url)).toEqual([
    'https://api.tinify.com/shrink',
    'https://api.tinify.com/new/upload',
    'https://api.tinify.com/new/file',
  ])
  expect(request.mock.calls[1][0]).toMatchObject({ method: 'POST', body: data, headers: request.mock.calls[0][0].headers })
  expect(request.mock.calls[2][0]).toMatchObject({ method: 'GET' })
  expect(request.mock.calls[2][0].headers).toBeUndefined()
})

it.each([301, 302, 303, 307, 308])('bounds GET redirects and strips headers across origins (%i)', async (status) => {
  const client = new HttpClient()
  const request = vi.spyOn(client, 'request')
  for (let hops = 1; hops <= 6; hops++) {
    request.mockClear()
    for (let i = 0; i < hops; i++)
      request.mockResolvedValueOnce(response(status, `https://cdn.invalid/${i}`))
    request.mockResolvedValue({ status: 200, headers: {}, data })
    const result = await transfer('web', client, { url: output, headers: { Authorization: 'secret' } }, remoteBudget()).catch(() => null)
    expect(result?.data).toEqual(hops <= 5 ? data : undefined)
    expect(request).toHaveBeenCalledTimes(Math.min(6, hops + 1))
    for (const [options] of request.mock.calls.slice(1)) {
      expect(options.headers?.Authorization).toBeUndefined()
      expect(options.method).toBe('GET')
    }
  }
})

it.each(['', '#loop', 'ftp://example.invalid', 'https://secret@example.invalid/', 'http://example.invalid'])('rejects an unsafe or empty redirect %s', async (location) => {
  const client = new HttpClient()
  const request = vi.spyOn(client, 'request').mockResolvedValue(response(302, location))
  const budget = remoteBudget()
  await expect(transfer('web', client, { url: output }, budget)).rejects.toMatchObject({ status: 302 })
  expect(request).toHaveBeenCalledTimes(1)
  expect(budget.trace.join(' ')).not.toMatch(/secret|https/)
})

// For a fixed channel and one upload/download pair, assume each request
// settles once. Each loop starts with two retries. Both loops share five
// redirects. Each back edge spends exactly one retry or redirect, and no
// edge replenishes either. Thus at most 2 + 2 + 2 + 5 = 11 requests can
// start. The following trace attains the bound with sufficient time.
it('shares the redirect budget across retries and both stages', async () => {
  vi.useFakeTimers()
  for (const redirects of [5, 6]) {
    const client = new HttpClient()
    const request = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(response(429))
      .mockResolvedValueOnce(response(307, '/next'))
      .mockResolvedValueOnce(response(429))
      .mockResolvedValueOnce(response(201))
      .mockResolvedValueOnce(response(302, '/first'))
      .mockResolvedValueOnce(response(202))
      .mockResolvedValueOnce(response(503))
    for (let i = 2; i < redirects; i++)
      request.mockResolvedValueOnce(response(302, `/next-${i}`))
    request.mockResolvedValue({ status: 200, headers: {}, data })
    const result = webCompress(data, client).catch(() => null)
    await vi.runAllTimersAsync()
    expect((await result)?.buffer).toEqual(redirects === 5 ? data : undefined)
    expect(request.mock.calls.map(([o]) => o.method)).toEqual([...Array.from({ length: 4 }).fill('POST'), ...Array.from({ length: 7 }).fill('GET')])
  }
})

it('never accepts pending, partial, redirected or failed GET bodies as the result', async () => {
  vi.useFakeTimers()
  const client = new HttpClient()
  const request = vi.spyOn(client, 'request')
  for (let status = 200; status < 600; status++) {
    request.mockClear().mockResolvedValue({ status, headers: {}, data })
    const result = transfer('api', client, { url: output }, remoteBudget()).catch(() => null)
    await vi.runAllTimersAsync()
    const complete = status < 300 && ![202, 204, 205, 206].includes(status)
    expect((await result)?.data, String(status)).toEqual(complete ? data : undefined)
    const retryable = [202, 408, 429].includes(status) || status >= 500
    expect(request).toHaveBeenCalledTimes(retryable ? 3 : 1)
  }
})

it.each([202, 302, 307])('does not start a follow-up at the deadline after %i', async (status) => {
  vi.useFakeTimers()
  const client = new HttpClient()
  const request = vi.spyOn(client, 'request').mockResolvedValue({
    status,
    headers: { 'location': '/later', 'retry-after': '2' },
    data,
  })
  const budget = remoteBudget({ totalTimeoutMs: 2000 })
  await expect(apiCompress(data, 'fake', client, budget)).rejects.toThrow('Total timeout')
  expect(request).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})
