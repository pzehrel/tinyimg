import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

export async function resolveCacheRoots(root: string): Promise<[string, ...string[]]> {
  try {
    const { stdout } = await exec('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: root, timeout: 3000 })
    const fields = stdout.split('\0')
    if (fields[1] === 'bare')
      return [root]

    const trees = fields.filter(field => field.startsWith('worktree ')).map(field => field.slice('worktree '.length))
    if (trees.length < 2)
      return [root]

    const main = trees[0]
    const project = await realpath(root)
    // A linked worktree may itself be inside the main checkout.
    const current = trees.sort((a, b) => b.length - a.length).find((tree) => {
      const relative = path.relative(tree, project)
      return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    })
    if (current && current !== main)
      return [path.join(main, path.relative(current, project)), root]
  }
  catch {
    // Git is optional, including in source archives and container builds.
  }
  return [root]
}
