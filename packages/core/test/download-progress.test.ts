import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { afterEach, expect, it, vi } from 'vitest'
import { remoteBudget, transfer } from '../src/compressors/remote'
import { HttpClient } from '../src/http-client'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

function stream(options = {}, start = 0, statusCode = 200) {
  vi.useFakeTimers()
  const budget = remoteBudget(options)
  vi.advanceTimersByTime(start)
  const req = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() })
  const res = Object.assign(new EventEmitter(), { statusCode, headers: {}, complete: true, destroy: vi.fn() })
  const request = vi.spyOn(http, 'request').mockReturnValue(req as unknown as http.ClientRequest)
  const result = transfer('api', new HttpClient(), { url: 'http://example.invalid/image' }, budget)
    .then(response => response.data.toString(), error => error.message)
  const headers = () => req.emit('response', res)
  const data = (body = 'x') => res.emit('data', Buffer.from(body))
  return { req, res, result, request, headers, data, budget }
}

// No length header. Generate streams with different gaps, including the last
// millisecond before expiry. Each accepted byte buys exactly one idle window.
for (const gap of [31000, 45000, 59999]) {
  it(`accepts four chunks spaced ${gap}ms apart past both defaults`, async () => {
    const s = stream()
    s.headers()
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(gap)
      s.data()
    }
    s.res.emit('end')
    await vi.runAllTimersAsync()
    expect(await s.result).toBe('xxxx')
    expect(s.request).toHaveBeenCalledTimes(1)
    expect(s.budget.remaining()).toBeLessThan(0)
    expect(vi.getTimerCount()).toBe(0)
  })
}

it.each(['headers', 'empty', 'error', 'stall', 'abort'])('bounds %s without starting another GET after the budget', async (kind) => {
  const s = stream({}, 90000, kind === 'error' ? 503 : 200)
  vi.advanceTimersByTime(29000)
  s.headers()
  if (kind !== 'headers')
    s.data(kind === 'empty' ? '' : 'x')
  vi.advanceTimersByTime(1000)
  if (kind === 'stall' || kind === 'abort') {
    expect(s.req.destroy).not.toHaveBeenCalled()
    if (kind === 'abort')
      s.res.emit('aborted')
    else
      vi.advanceTimersByTime(59000)
  }
  expect(s.req.destroy).toHaveBeenCalledTimes(1)
  s.data()
  s.res.emit('end')
  if (kind === 'error')
    expect(await s.result).toBe('failed with status 503')
  else
    expect(await s.result).toBe(kind === 'abort' ? 'Premature close' : 'Request timeout')
  expect(s.res.destroy).toHaveBeenCalledTimes(1)
  expect(s.request).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

it.each([0, 1])('rejects a byte %ims after the idle deadline before timer delivery', async (late) => {
  const s = stream({}, 90000)
  s.headers()
  vi.advanceTimersByTime(29000)
  s.data()
  vi.spyOn(performance, 'now').mockReturnValue(179000 + late)
  s.data()
  s.res.emit('end')
  expect(await s.result).toBe('Request timeout')
  expect(s.req.destroy).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

for (const env of [true, false]) {
  for (const single of [true, false]) {
    it(`keeps explicit default hard limits (env=${env}, single=${single})`, async () => {
      if (env)
        vi.stubEnv(single ? 'TINYIMG_TIMEOUT_MS' : 'TINYIMG_TOTAL_TIMEOUT_MS', single ? '60000' : '120000')
      const s = stream(env ? {} : single ? { timeoutMs: 60000 } : { totalTimeoutMs: 120000 }, single ? 59500 : 90000)
      s.headers()
      vi.advanceTimersByTime(single ? 59000 : 29000)
      s.data()
      vi.advanceTimersByTime(1000)
      expect(await s.result).toBe('Request timeout')
      expect(s.req.destroy).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    })
  }
}

it.each([59999, 60000, 60001])('checks the first byte at %ims even when timers are delayed', async (elapsed) => {
  const s = stream({}, 60000)
  s.headers()
  vi.spyOn(performance, 'now').mockReturnValue(60000 + elapsed)
  s.data()
  s.res.emit('end')
  expect(await s.result).toBe(elapsed < 60000 ? 'x' : 'Request timeout')
  expect(vi.getTimerCount()).toBe(0)
})

it.each([159999, 160000, 160001])('checks a resumed download continuation at %ims', async (elapsed) => {
  const s = stream({}, 90000)
  s.headers()
  vi.advanceTimersByTime(10000)
  s.data()
  s.res.emit('end')
  vi.spyOn(performance, 'now').mockReturnValue(elapsed)
  expect(await s.result).toBe(elapsed < 160000 ? 'x' : 'Request timeout')
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps downloads moving inside an explicit longer total limit', async () => {
  const s = stream({ totalTimeoutMs: 180000 })
  s.headers()
  for (let i = 0; i < 3; i++) {
    vi.advanceTimersByTime(50000)
    s.data()
  }
  s.res.emit('end')
  expect(await s.result).toBe('xxx')
  expect(vi.getTimerCount()).toBe(0)
})

it('retries a stalled GET at the same URL with only the original budget left', async () => {
  const s = stream()
  s.headers()
  vi.advanceTimersByTime(50000)
  s.data()
  await vi.advanceTimersByTimeAsync(60000)
  expect(s.req.destroy).toHaveBeenCalledTimes(1)
  const req = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() })
  s.request.mockReturnValueOnce(req as unknown as http.ClientRequest)
  await vi.advanceTimersByTimeAsync(1000)
  expect(s.request).toHaveBeenCalledTimes(2)
  for (const call of s.request.mock.calls) {
    expect(String(call[0])).toBe('http://example.invalid/image')
    expect(call[1]).toMatchObject({ method: 'GET' })
  }
  await vi.advanceTimersByTimeAsync(9000)
  expect(await s.result).toBe('Request timeout')
  expect(req.destroy).toHaveBeenCalledTimes(1)
  expect(s.request).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})
