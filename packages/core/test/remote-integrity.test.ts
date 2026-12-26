import { Buffer } from 'node:buffer'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import sharp from 'sharp'
import { afterEach, expect, it, vi } from 'vitest'
import { compressFile } from '../src/compress-file'
import { apiCompress } from '../src/compressors/api'
import { remoteBudget } from '../src/compressors/remote'
import { HttpClient } from '../src/http-client'
import { initKeyManager } from '../src/key-manager'

afterEach(() => vi.restoreAllMocks())

// Exercise the real HTTP parser. Only POST is mocked, including accidental replays.
async function fixture(status: number, body: Buffer, stall = false) {
  const calls: string[] = []
  const server = createServer((req, res) => {
    calls.push(req.method!)
    res.useChunkedEncodingByDefault = false
    res.setHeader('Connection', 'close')
    if (status !== 200) {
      res.setHeader('Content-Length', 999)
      if (status !== 404)
        res.setHeader('Retry-After', 180)
    }
    res.writeHead(status)
    res.write(body)
    if (!stall)
      res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Missing loopback port')
  const location = 'https://example.invalid/image'
  const localUrl = `http://127.0.0.1:${address.port}/image`
  const request = HttpClient.prototype.request
  vi.spyOn(HttpClient.prototype, 'request').mockImplementation(async function (this: HttpClient, options) {
    if (options.method === 'POST') {
      calls.push('POST')
      return { status: 201, headers: { location }, data: Buffer.alloc(0) }
    }
    expect(options.url).toBe(location)
    return request.call(this, { ...options, url: localUrl })
  })
  return { calls, server }
}

for (const status of [429, 503, 404]) {
  it.each([false, true])(`preserves ${status} and backoff with an incomplete body (stall=%s)`, async (stall) => {
    const { server, calls } = await fixture(status, Buffer.alloc(327), stall)
    try {
      const budget = remoteBudget({ totalTimeoutMs: 5000, timeoutMs: stall ? 200 : 5000 })
      const error = await apiCompress(Buffer.alloc(1), 'fake', new HttpClient(), budget).catch(error => error)
      expect(calls).toEqual(['POST', 'GET'])
      expect(error.status).toBe(status)
      expect(budget.trace.join(' ')).toContain(`status=${status}`)
    }
    finally {
      server.close()
      server.closeAllConnections()
    }
  })
}

it.each([
  { format: 'jpeg', fraction: 0.5 },
  { format: 'jpeg', fraction: 0.75 },
  { format: 'jpeg', fraction: 1 },
  { format: 'png', fraction: 1 },
  { format: 'webp', fraction: 1 },
  { format: 'avif', fraction: 1 },
] as const)('validates close-delimited $format before caching (fraction $fraction)', async ({ format, fraction }) => {
  const image = await sharp({ create: { width: 256, height: 256, channels: 3, background: 'red' } }).toFormat(format).toBuffer()
  const body = image.subarray(0, Math.floor(image.length * fraction))
  expect((await sharp(body).metadata()).width).toBe(256)
  if (fraction < 1)
    await expect(sharp(body).raw().toBuffer()).rejects.toThrow()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tinyimg-integrity-'))
  const { server, calls } = await fixture(200, body)
  try {
    vi.spyOn(process, 'cwd').mockReturnValue(dir)
    vi.spyOn(os, 'homedir').mockReturnValue(dir)
    initKeyManager({ projectKeys: ['fake'] })
    const filePath = path.join(dir, `input.${format}`)
    await fs.writeFile(filePath, image)
    const first = await compressFile({ filePath, strategy: 'API_ONLY' })
    expect(calls).toEqual(['POST', 'GET'])
    const second = await compressFile({ filePath, strategy: 'API_ONLY' })
    expect(second.cached).toBe(fraction === 1)
    if (fraction < 1) {
      expect(first.error?.message).toBe('Invalid compressed image')
      expect(first.buffer).toEqual(image)
      expect(calls).toEqual(['POST', 'GET', 'POST', 'GET'])
    }
    else {
      expect(first.error).toBeUndefined()
      expect(calls).toEqual(['POST', 'GET'])
    }
  }
  finally {
    server.close()
    server.closeAllConnections()
    await fs.rm(dir, { recursive: true, force: true })
  }
})
