import { Buffer } from 'node:buffer'
import { afterEach, expect, it, vi } from 'vitest'
import { apiCompress } from '../src/compressors/api'
import { remoteBudget } from '../src/compressors/remote'
import { webCompress } from '../src/compressors/web'
import { HttpClient } from '../src/http-client'

afterEach(() => vi.useRealTimers())

// Assume timely responses, a valid output URL and a successful first GET.
// Without redirects, attempt n follows exactly n-1 throttles because
// only a 429 at attempt < 3 can repeat the Web upload. A 202 with an
// output URL delays the GET. A 301 without Location cannot start it.
for (const throttles of [0, 1, 2]) {
  it(`checks Web result retrieval after ${throttles} rate limits`, async () => {
    vi.useFakeTimers()
    const url = 'https://example.invalid/result'
    for (const status of [200, 201, 202, 204, 301, 400, 429, 503]) {
      const client = new HttpClient()
      const request = vi.spyOn(client, 'request')
      for (let i = 0; i < throttles; i++)
        request.mockResolvedValueOnce({ status: 429, headers: {}, data: Buffer.alloc(0) })
      request.mockResolvedValue({ status, headers: {}, data: Buffer.from(JSON.stringify({ output: { url } })) })
      const download = vi.spyOn(client, 'download').mockResolvedValue(Buffer.from('result'))
      const result = webCompress(Buffer.from('input'), client).catch(() => null)
      await vi.runAllTimersAsync()
      const success = [200, 201, 202].includes(status)
      expect((await result)?.buffer.toString(), String(status)).toBe(success ? 'result' : undefined)
      expect(request).toHaveBeenCalledTimes(status === 429 ? 3 : throttles + 1)
      expect(download.mock.calls.map(([target]) => target)).toEqual(success ? [url] : [])
    }
  })
}

for (const channel of ['api', 'web']) {
  for (const failures of [1, 2, 3, 4]) {
    it(`${channel} bounds GET attempts after ${failures} transient failures without replaying POST`, async () => {
      vi.useFakeTimers()
      const client = new HttpClient()
      const url = 'https://example.invalid/private?signature=secret'
      let gets = 0
      const request = vi.spyOn(client, 'request').mockImplementation(async (options) => {
        if (options.method === 'POST')
          return { status: channel === 'api' ? 201 : 200, headers: { location: url }, data: Buffer.from(JSON.stringify({ output: { url } })) }
        gets++
        if (gets <= failures && gets % 2)
          throw new Error('Request timeout')
        return { status: gets <= failures ? 503 : 200, headers: {}, data: Buffer.from('output') }
      })
      const input = Buffer.from('input')
      const result = (channel === 'api' ? apiCompress(input, 'fake', client) : webCompress(input, client)).catch(() => null)
      await vi.runAllTimersAsync()
      expect(Boolean(await result)).toBe(failures < 3)
      expect(gets).toBe(Math.min(3, failures + 1))
      expect(request).toHaveBeenCalledTimes(1 + gets)
      for (const [options] of request.mock.calls.slice(1)) {
        expect(options.url).toBe(url)
        expect(options.headers?.Authorization).toBeUndefined()
      }
    })
  }
}

it.each(['4', 'Thu, 01 Jan 1970 00:00:04 GMT'])('honors Retry-After %s within one deadline', async (header) => {
  vi.useFakeTimers({ now: 0 })
  const client = new HttpClient()
  const request = vi.spyOn(client, 'request')
    .mockResolvedValueOnce({ status: 201, headers: { location: 'https://example.invalid/output' }, data: Buffer.alloc(0) })
    .mockResolvedValueOnce({ status: 429, headers: { 'retry-after': header }, data: Buffer.alloc(0) })
    .mockResolvedValueOnce({ status: 200, headers: {}, data: Buffer.from('ok') })
  const result = apiCompress(Buffer.alloc(0), 'fake', client, remoteBudget({ totalTimeoutMs: 5000 }))
  await vi.runAllTimersAsync()
  expect((await result).buffer.toString()).toBe('ok')
  expect(Date.now()).toBe(4000)
  expect(request.mock.calls.map(([o]) => [o.method, o.timeout])).toEqual([['POST', 5000], ['GET', 5000], ['GET', 1000]])
})

// Without redirects, after one successful POST, transfer's GET loop starts at attempt 1. Its only
// back edge increments attempt under attempt < 3. No GET can throw AccountError,
// the only error that continues the key loop. Hence at most 3 GETs and no
// further upload, assuming each request settles once. Check all length-three
// sequences over representative status classes against this bound.
it('matches the retry model for every three-response sequence', async () => {
  vi.useFakeTimers()
  const alphabet = [200, 401, 408, 429, 503]
  for (const a of alphabet) {
    for (const b of alphabet) {
      for (const c of alphabet) {
        const sequence = [a, b, c]
        const client = new HttpClient()
        const request = vi.spyOn(client, 'request')
          .mockResolvedValueOnce({ status: 201, headers: { location: 'https://example.invalid/result' }, data: Buffer.alloc(0) })
        for (const status of sequence)
          request.mockResolvedValueOnce({ status, headers: {}, data: Buffer.from('result') })
        const result = apiCompress(Buffer.alloc(0), 'fake', client).catch(() => null)
        await vi.runAllTimersAsync()
        const terminal = sequence.findIndex(status => status === 200 || status === 401)
        const count = terminal < 0 ? 3 : terminal + 1
        expect(Boolean(await result), String(sequence)).toBe(sequence[count - 1] === 200)
        expect(request.mock.calls.map(([o]) => o.method), String(sequence)).toEqual(['POST', ...Array.from({ length: count }).fill('GET')])
      }
    }
  }
})

it('keeps signed download errors out of the trace and public error chain', async () => {
  vi.useFakeTimers()
  const client = new HttpClient()
  const budget = remoteBudget()
  const location = 'https://example.invalid/output?signature=secret'
  const request = vi.spyOn(client, 'request')
    .mockResolvedValueOnce({ status: 201, headers: { location }, data: Buffer.alloc(0) })
    .mockRejectedValue(new Error(location))
  const result = apiCompress(Buffer.alloc(0), 'fake', client, budget).catch(error => error)
  await vi.runAllTimersAsync()
  const error = await result
  expect(request).toHaveBeenCalledTimes(4)
  expect(error.message).toBe('Network error')
  expect(JSON.stringify([budget.trace, error.message, error.cause?.message, error.stack])).not.toMatch(/secret|https|signature/)
})
