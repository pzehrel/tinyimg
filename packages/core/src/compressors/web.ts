import type { Buffer } from 'node:buffer'
import UserAgent from 'user-agents'
import { ClientError, ConnectionError } from '../errors'
import { HttpClient } from '../http-client'
import { remoteBudget, transfer } from './remote'

export interface WebCompressResult {
  buffer: Buffer
  compressor: string
}

let concurrencyLimit = Infinity
let activeCount = 0
const waitQueue = new Set<() => void>()

async function acquire(budget: ReturnType<typeof remoteBudget>) {
  if (activeCount < concurrencyLimit) {
    activeCount++
    return
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      waitQueue.delete(next)
      budget.trace.push('web queue deadline')
      reject(new ConnectionError('Total timeout', undefined, 'WebCompressor'))
    }, Math.max(0, budget.remaining()))
    function next() {
      clearTimeout(timer)
      waitQueue.delete(next)
      activeCount++
      resolve()
    }
    waitQueue.add(next)
  })
}

export async function webCompress(
  buffer: Buffer,
  client: HttpClient = new HttpClient(),
  retryDelayMs = 1000,
  budget = remoteBudget(),
): Promise<WebCompressResult> {
  await acquire(budget)
  try {
    const headers = {
      'User-Agent': new UserAgent().toString(),
      'X-Forwarded-For': Array.from({ length: 4 }, () => Math.floor(Math.random() * 256)).join('.'),
      'Content-Type': 'application/octet-stream',
    }
    const res = await transfer('web', client, {
      url: 'https://tinypng.com/backend/opt/shrink',
      method: 'POST',
      headers,
      body: buffer,
    }, budget, retryDelayMs, () => { concurrencyLimit = 2 })
    let url: unknown
    try {
      url = JSON.parse(res.data.toString())?.output?.url
    }
    catch {
      throw new ClientError('invalid JSON response', 0, 'WebCompressor')
    }
    if (typeof url !== 'string' || !url)
      throw new ClientError('missing output url', 0, 'WebCompressor')
    const compressed = await transfer('web', client, { url, headers }, budget, retryDelayMs)
    return { buffer: compressed.data, compressor: 'WebCompressor' }
  }
  finally {
    activeCount--
    if (activeCount < concurrencyLimit)
      waitQueue.values().next().value?.()
  }
}
