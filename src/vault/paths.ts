/**
 * Vault 内路径守卫：所有写操作必须先经过这里。
 * 三道检查：拒绝绝对路径、拒绝 `..` 逃逸、拒绝经软链逃出 vault。
 * 另有两处 macOS 语义：vault 根可能是软链（/tmp -> /private/tmp），路径比较必须用 canonical root；
 * 文件系统默认大小写不敏感，`Notes/README.md` 与 `notes/readme.md` 是同一个文件，必须先归一才能判存在。
 */
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path'

export class VaultEscapeError extends Error {
  readonly vaultRoot: string
  readonly requested: string

  constructor(vaultRoot: string, requested: string, reason: string) {
    super(`拒绝写入：${requested} ${reason}`)
    this.name = 'VaultEscapeError'
    this.vaultRoot = vaultRoot
    this.requested = requested
  }
}

/**
 * vault 根的规范形态：软链解析后的绝对路径。
 * 所有"是否在 vault 内"的比较都必须基于它，否则 macOS 上 /tmp 与 /private/tmp 会互相判成越界。
 */
export function canonicalVaultRoot(vaultRoot: string): string {
  const root = normalize(vaultRoot)
  return existsSync(root) ? realpathSync(root) : root
}

/** 把相对路径解析成 vault 内的绝对路径（基于 canonical root），任何逃逸都抛 VaultEscapeError。 */
export function resolveInside(vaultRoot: string, relPath: string): string {
  if (isAbsolute(relPath)) throw new VaultEscapeError(vaultRoot, relPath, '是绝对路径')
  if (relPath.split(/[\\/]/).includes('..')) throw new VaultEscapeError(vaultRoot, relPath, '含 .. 段')

  const root = canonicalVaultRoot(vaultRoot)
  const target = normalize(join(root, relPath))
  const rel = relative(root, target)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new VaultEscapeError(vaultRoot, relPath, '落在 vault 之外')
  }

  // vault 内部也可能有指向外部的软链：找最深的已存在祖先，realpath 后再比一次。
  let probe = target
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  if (existsSync(probe)) {
    const real = realpathSync(probe)
    const relReal = relative(root, real)
    if (relReal.startsWith('..') || isAbsolute(relReal)) {
      throw new VaultEscapeError(vaultRoot, relPath, `经软链指向 vault 外（${probe}）`)
    }
  }
  return target
}

/**
 * 大小写感知的解析：沿路径逐段走，用 readdir 取磁盘上的真实拼写，再按"先精确、后忽略大小写"匹配。
 * 必须查 readdir 而不是只靠 existsSync：在 APFS 上 existsSync('Notes') 对存在的小写 notes 也返回 true，
 * 会一路用调用方的拼写拼出一个"同 inode 但字符串不同"的路径，后续比较、去重、备份都会错位。
 */
export function resolveCaseAware(vaultRoot: string, relPath: string): { abs: string; exists: boolean } {
  const root = canonicalVaultRoot(vaultRoot)
  const target = resolveInside(vaultRoot, relPath)
  const segments = relative(root, target).split(sep).filter(Boolean)

  let cursor = root
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    let entries: string[] = []
    try { entries = readdirSync(cursor) } catch { return { abs: target, exists: false } }

    // APFS 是"归一化不敏感"的：NFC 的 é 与 NFD 的 e+组合符指向同一个文件。
    // 所以比较必须先把两边都归一到 NFC 再比，否则 existsSync 说存在、这里说没有，
    // 后续就会绕过覆盖保护，静默重写同一个文件。
    const fold = (s: string): string => s.normalize('NFC')
    const exact = entries.find(name => fold(name) === fold(seg))
    if (exact) { cursor = join(cursor, exact); continue }

    const lower = fold(seg).toLowerCase()
    const folded = entries.find(name => fold(name).toLowerCase() === lower)
    if (!folded) return { abs: target, exists: false }
    cursor = join(cursor, folded)
  }
  return { abs: cursor, exists: true }
}

/** 供测试与日志展示：vault 相对路径，统一用 '/'。 */
export function vaultRelative(vaultRoot: string, abs: string): string {
  return relative(canonicalVaultRoot(vaultRoot), abs).split(sep).join('/')
}
