import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import process from 'node:process'
import path from 'pathe'
import sharp from 'sharp'
import { build } from 'vite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { apiCompress } from '../../core/src/compressors/api'
import { isProcessed } from '../../core/src/convert'
import tinyimg from '../src/index'

vi.mock('@pz4l/tinyimg-core', () => import('../../core/src/index'))
vi.mock('../../core/src/compressors/api', () => ({
  apiCompress: vi.fn(async buffer => ({ buffer })),
}))

let dir: string
let trees: string[]
beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tinyimg-worktree-')))
  const main = path.join(dir, 'main repo')
  trees = [main, path.join(dir, '分支 A'), path.join(main, '.worktrees', 'B')]
  const git = (...args: string[]) => execFileSync('git', ['-C', main, ...args])
  await fs.mkdir(main)
  git('init', '--quiet')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '--no-gpg-sign', '-qm', 'initial')
  for (const tree of trees.slice(1))
    git('worktree', 'add', '--quiet', '--detach', tree)
  vi.spyOn(os, 'homedir').mockReturnValue(path.join(dir, 'home'))
  vi.stubEnv('TINYIMG_KEY', 'fake')
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.mocked(apiCompress).mockClear()
  await fs.rm(dir, { recursive: true, force: true })
})

async function compress(root: string, color: string, convertPngToJpg = false, noCache = false) {
  await fs.mkdir(path.join(root, 'node_modules'), { recursive: true })
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const plugin = tinyimg({ strategy: 'API_ONLY', convertPngToJpg, noCache })
  await plugin.configResolved({ root, base: '/', envDir: root, mode: 'production', logger })
  const source = await sharp({ create: { width: 8, height: 8, channels: 3, background: color } }).png().toBuffer()
  const asset = { type: 'asset', source }
  await plugin.generateBundle({}, { 'image.png': asset })
  expect(logger.error).not.toHaveBeenCalled()
  expect(await isProcessed(asset.source)).toBe(true)
  expect((await sharp(asset.source).metadata()).format).toBe(convertPngToJpg ? 'jpeg' : 'png')
}

for (const subdir of ['', 'apps/前端 app']) {
  it(`uploads once per content and configuration across worktrees at "${subdir}"`, async () => {
    const roots = trees.map(tree => path.join(tree, subdir))
    for (const root of roots)
      await fs.mkdir(path.join(root, 'node_modules'), { recursive: true })
    const cwd = vi.spyOn(process, 'cwd')
    const seen = new Set<string>()
    for (const [index, color] of ['red', 'blue', 'green'].entries()) {
      for (const convert of [false, true]) {
        for (let step = 0; step <= roots.length; step++) {
          const root = roots[(index + step) % roots.length]
          cwd.mockReturnValue(root)
          await compress(root, color, convert)
          seen.add(`${color}-${convert}`)
          expect(apiCompress, `${root} ${color} convert=${convert}`).toHaveBeenCalledTimes(seen.size)
        }
      }
    }
    expect(await fs.readdir(path.join(roots[0], 'node_modules/.tinyimg'))).toHaveLength(seen.size)
  })
}

it('uses the resolved Vite root when building separate projects from one directory', async () => {
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer()
  for (const app of ['web', 'admin']) {
    for (const tree of trees) {
      const root = path.join(tree, app)
      await fs.mkdir(path.join(root, 'node_modules'), { recursive: true })
      await fs.writeFile(path.join(root, 'image.png'), png)
      await fs.writeFile(path.join(root, 'index.html'), '<img src="./image.png">')
      await build({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [tinyimg({ strategy: 'API_ONLY' })],
        build: { write: false, assetsInlineLimit: 0 },
      })
    }
    expect(await fs.readdir(path.join(trees[0], app, 'node_modules/.tinyimg'))).toHaveLength(1)
  }
  expect(apiCompress).toHaveBeenCalledTimes(2)
})

it('keeps local entries readable when Git becomes available and respects noCache', async () => {
  const [main, linked] = trees
  await fs.mkdir(path.join(main, 'node_modules'))
  const originalPath = process.env.PATH
  vi.stubEnv('PATH', dir)
  await compress(linked, 'red')
  vi.stubEnv('PATH', originalPath)
  expect(await fs.readdir(path.join(linked, 'node_modules/.tinyimg'))).toHaveLength(1)
  await compress(linked, 'red')
  expect(apiCompress).toHaveBeenCalledTimes(1)
  await compress(linked, 'red', false, true)
  await compress(linked, 'blue', false, true)
  await compress(main, 'blue')
  expect(apiCompress).toHaveBeenCalledTimes(4)
})

it('shares the user cache when the main project has no node_modules', async () => {
  for (const tree of trees.slice(1))
    await compress(tree, 'red')
  expect(await fs.readdir(path.join(dir, 'home/.tinyimg'))).toHaveLength(1)
  expect(apiCompress).toHaveBeenCalledTimes(1)
})
