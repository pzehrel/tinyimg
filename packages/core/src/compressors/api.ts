import { Buffer } from 'node:buffer'
import { HttpClient } from '../http-client'
import { remoteBudget, transfer } from './remote'

export interface ApiCompressResult {
  buffer: Buffer
  compressor: string
  compressionCount?: number
}

export async function apiCompress(
  buffer: Buffer,
  apiKey: string,
  client: HttpClient = new HttpClient(),
  budget = remoteBudget(),
): Promise<ApiCompressResult> {
  const auth = Buffer.from(`api:${apiKey}`).toString('base64')
  const res = await transfer('api', client, {
    url: 'https://api.tinify.com/shrink',
    method: 'POST',
    headers: {
      'Authorization': `Basic ${auth}`,
      'Content-Type': 'application/octet-stream',
    },
    body: buffer,
  }, budget)
  const compressed = await transfer('api', client, { url: res.url }, budget)
  const countHeader = res.headers['compression-count']
  const compressionCount = countHeader ? Number.parseInt(String(countHeader), 10) : undefined
  return { buffer: compressed.data, compressor: 'ApiCompressor', compressionCount }
}
