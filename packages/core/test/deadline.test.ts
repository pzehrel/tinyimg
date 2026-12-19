import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { afterEach, expect, it, vi } from 'vitest'
import { remoteBudget, transfer } from '../src/compressors/remote'
import { HttpClient } from '../src/http-client'

afterEach(() => {
  vi.restoreAllMocks()
})

const url = 'http://example.invalid/output'
function simulate(beforeEnd: () => void, afterEnd = () => {}) {
  const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, complete: false, destroy: vi.fn() })
  const req = Object.assign(new EventEmitter(), {
    destroy: vi.fn(),
    end: vi.fn(() => queueMicrotask(() => {
      req.emit('response', res)
      res.emit('data', Buffer.from('ok'))
      beforeEnd()
      res.complete = true
      res.emit('end')
      afterEnd()
    })),
  })
  const request = vi.spyOn(http, 'request').mockReturnValue(req as unknown as http.ClientRequest)
  return { request, req, res }
}

// Advance only the monotonic clock, leaving the timer callback pending.
for (const elapsed of [19, 20, 21, 50]) {
  for (const phase of ['body', 'concat', 'continuation']) {
    it(`checks the shared deadline at ${phase} after ${elapsed}ms`, async () => {
      let now = 0
      vi.spyOn(performance, 'now').mockImplementation(() => now)
      const { request, req, res } = simulate(() => {
        if (phase === 'body')
          now = elapsed
        if (phase === 'concat') {
          const concat = Buffer.concat
          vi.spyOn(Buffer, 'concat').mockImplementationOnce((chunks, size) => {
            now = elapsed
            return concat(chunks, size)
          })
        }
      }, () => {
        if (phase === 'continuation')
          now = elapsed
      })
      const budget = remoteBudget({ totalTimeoutMs: 20, timeoutMs: 100 })
      const result = transfer('api', new HttpClient(), { url }, budget)
      if (elapsed < 20) {
        await expect(result).resolves.toMatchObject({ status: 200, data: Buffer.from('ok') })
      }
      else {
        await expect(result).rejects.toThrow('Request timeout')
        expect(budget.trace.join(' ')).not.toContain('status=200')
        if (phase !== 'continuation') {
          expect(req.destroy).toHaveBeenCalledTimes(1)
          expect(res.destroy).toHaveBeenCalledTimes(1)
        }
        await expect(transfer('api', new HttpClient(), { url }, budget)).rejects.toThrow('Total timeout')
      }
      expect(request).toHaveBeenCalledTimes(1)
    })
  }
}

it.each(['body', 'continuation'])('rejects a late POST at %s with total budget remaining', async (phase) => {
  let now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const { request } = simulate(() => {
    if (phase === 'body')
      now = 20
  }, () => { now = 20 })
  const budget = remoteBudget({ timeoutMs: 20, totalTimeoutMs: 100 })
  await expect(transfer('web', new HttpClient(), { url, method: 'POST' }, budget)).rejects.toThrow('Request timeout')
  expect(request).toHaveBeenCalledTimes(1)
  expect(budget.remaining()).toBe(80)
})

it('charges synchronous request construction to the per-request timeout', async () => {
  let now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const { request, req } = simulate(() => {})
  request.mockImplementationOnce(() => {
    now = 20
    return req as unknown as http.ClientRequest
  })
  await expect(new HttpClient().request({ url, timeout: 20 })).rejects.toThrow('Request timeout')
  expect(req.end).not.toHaveBeenCalled()
  expect(req.destroy).toHaveBeenCalledTimes(1)
})
