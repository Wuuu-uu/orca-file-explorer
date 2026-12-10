import { t } from './i18n.ts'
import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { IMAGE_MIME_BY_EXT, isLikelyTextBuffer } from './fs-ops.ts'
import { MAX_SHADOW_WRITE_BYTES, formatRemoteFsError, type PersistentSshSessionPool } from './remote-ssh.ts'

export const shadowRoot = path.join(
  process.platform === 'win32' ? process.env.LOCALAPPDATA || os.tmpdir() : path.join(os.homedir(), '.cache'),
  'orca-file-explorer', 'remote-shadow'
)

export interface ShadowRecord {
  sshAlias: string
  hostId?: string
  hostLabel: string
  remoteDisplayPath: string
  remoteRealPath: string
  baseSha256: string
  baseMtimeMs: number
  baseSize: number
  baseMode: number
  editable: boolean
  accessed: number
  needsRefresh?: boolean
}

export type ShadowPool = Pick<PersistentSshSessionPool, 'request'> &
  Partial<Pick<PersistentSshSessionPool, 'isWarm' | 'warmup' | 'disposeAll'>>
type SaveEvent = { workspaceId: string | null; path: string; text: string }
type Denial = { deny: string }
type PullOptions = { signal?: AbortSignal; hostId?: string; onDraft?: () => void }
type NativeOpen = {
  roots: string[]
  open: (root: string, relativePath: string) => Promise<boolean>
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function baseline(reply: Record<string, unknown>) {
  const { realPath, sha256, mtimeMs, size, mode } = reply
  if (typeof realPath !== 'string' || typeof sha256 !== 'string' || typeof mtimeMs !== 'number' ||
    typeof size !== 'number' || typeof mode !== 'number') throw new Error(t('versionMissing'))
  return { remoteRealPath: realPath, baseSha256: sha256, baseMtimeMs: mtimeMs, baseSize: size, baseMode: mode }
}

function segment(name: string): string {
  // 百分号也参与编码，保证分隔符与原文件中的字面值可以区分。
  const escaped = name.replace(/[%~<>:"/\\|?*\u0000-\u001f]|[. ]+$/gu, (match) =>
    [...Buffer.from(match)].map((byte) => '%' + byte.toString(16).padStart(2, '0')).join(''))
  const safe = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(escaped) ? '~' + escaped : escaped
  return fitSegment(safe)
}

function fitSegment(name: string): string {
  if (Buffer.byteLength(name) <= 255) return name
  const ext = path.posix.extname(name)
  const suffix = '~' + sha256(name).slice(0, 20) + (Buffer.byteLength(ext) <= 230 ? ext : '')
  let prefix = ''
  for (const ch of name.slice(0, name.length - ext.length)) {
    if (Buffer.byteLength(prefix + ch + suffix) > 255) break
    prefix += ch
  }
  return prefix + suffix
}

function inside(root: string, file: string): boolean {
  const rel = path.relative(root, file)
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

function folded(file: string): string {
  return file.normalize('NFC').toLowerCase()
}

export function shadowPathFor(root: string, alias: string, remote: string, names?: Map<string, string>): string {
  if (!alias || !remote.startsWith('/') || remote.endsWith('/') || remote.includes('\0')) {
    throw new Error(t('shadowAbsolute'))
  }
  const parts = [alias, ...remote.split('/').filter(Boolean)]
  let current = root
  for (const part of parts) {
    let name = segment(part)
    // 大小写不敏感的卷上，远端 Foo 和 foo 仍然需要各自的文件。
    const wanted = path.join(current, name)
    const known = names?.get(folded(wanted))
    if (known !== undefined ? known !== name : fs.existsSync(wanted) && !fs.readdirSync(current).includes(name)) {
      const ext = path.extname(name)
      name = fitSegment(name.slice(0, name.length - ext.length) + '~' + sha256(part).slice(0, 16) + ext)
    }
    current = path.join(current, name)
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(t('shadowSymlink'))
    }
    names?.set(folded(current), name)
  }
  if (!inside(root, current)) throw new Error(t('shadowOutside'))
  return current
}

function replaceFile(file: string, data: Buffer | string, mode: number): void {
  const tmp = path.join(path.dirname(file), '.orca-file-explorer-' + randomUUID())
  try {
    fs.writeFileSync(tmp, data, { mode, flag: 'wx' })
    fs.chmodSync(tmp, mode)
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

export class RemoteShadows {
  private readonly indexPath: string
  private records = new Map<string, ShadowRecord>()
  private readonly busy = new Set<string>()
  private readonly names = new Map<string, string>()
  private workspaceId: string | null = null
  private indexError?: string

  constructor(readonly root = shadowRoot) {
    this.indexPath = path.join(path.dirname(root), 'remote-shadow-index.json')
    try {
      this.loadIndex()
    } catch (error) {
      // 索引读取失败时仍注册保存钩子，普通工作区可以继续保存。
      this.indexError = String(error)
    }
  }

  private loadIndex(): void {
    const index = fs.existsSync(this.indexPath) ? JSON.parse(fs.readFileSync(this.indexPath, 'utf8')) : {}
    this.records = new Map(Object.entries(index.files ?? {}))
    this.workspaceId = index.workspaceId ?? null
    for (const file of this.records.keys()) {
      for (let part = file; inside(this.root, part); part = path.dirname(part)) {
        this.names.set(folded(part), path.basename(part))
      }
    }
    this.indexError = undefined
  }

  private persist(): void {
    replaceFile(this.indexPath, JSON.stringify({
      workspaceId: this.workspaceId, files: Object.fromEntries(this.records)
    }), 0o600)
  }

  bindWorkspace(id: string): void {
    if (id === this.workspaceId) return
    this.workspaceId = id
    this.persist()
  }

  resolveEvent(event: Pick<SaveEvent, 'path' | 'workspaceId'>): string | null {
    if (!path.isAbsolute(event.path)) {
      const id = event.workspaceId
      const matches = this.workspaceId ? id === this.workspaceId : id?.endsWith('::' + this.root)
      if (!matches) return null
    }
    const file = path.resolve(this.root, event.path)
    return inside(this.root, file) ? file : null
  }

  pull(pool: ShadowPool, alias: string, hostLabel: string, remote: string,
    options: PullOptions & { native: NativeOpen }): Promise<string | null>
  pull(pool: ShadowPool, alias: string, hostLabel: string, remote: string, options?: PullOptions): Promise<string>
  async pull(pool: ShadowPool, alias: string, hostLabel: string, remote: string,
    options: PullOptions & { native?: NativeOpen } = {}): Promise<string | null> {
    if (this.indexError) this.loadIndex()
    if (fs.lstatSync(this.root, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(t('shadowRootSymlink'))
    const file = shadowPathFor(this.root, alias, remote, this.names)
    const key = folded(file)
    if (this.busy.has(key)) throw new Error(t('syncBusy'))
    this.busy.add(key)
    try {
      const before = this.records.get(file)
      const keepDraft = () => {
        const stat = fs.lstatSync(file, { throwIfNoEntry: false })
        if (!stat) return false
        if (!before || !stat.isFile()) throw new Error(t('metadataMissing'))
        if (stat.size === before.baseSize && sha256(fs.readFileSync(file)) === before.baseSha256) return false
        before.accessed = Date.now()
        before.hostId ??= options.hostId
        this.persist()
        options.onDraft?.()
        return true
      }
      if (before?.hostId && options.hostId && before.hostId !== options.hostId) throw new Error(t('sshBindingChanged'))
      if (keepDraft()) return file
      const reusable = before && !before.needsRefresh && fs.existsSync(file)
      const request = {
        action: 'read_shadow', path: remote,
        ...(reusable ? { cached: [before.remoteRealPath, before.baseSha256] } : {})
      }
      const native = options.native
      let reply = await pool.request(alias, native?.roots.length ? { ...request, workspaceRoots: native.roots } : request, options.signal)
      if (native && reply.ok && typeof reply.workspaceRoot === 'string') {
        options.signal?.throwIfAborted()
        if (keepDraft()) return file
        const relative = reply.relativePath
        if (native.roots.includes(reply.workspaceRoot) && typeof relative === 'string' && relative &&
          !path.posix.isAbsolute(relative) && !relative.split('/').includes('..') &&
          await native.open(reply.workspaceRoot, relative)) return null
        options.signal?.throwIfAborted()
        reply = await pool.request(alias, request, options.signal)
      }
      options.signal?.throwIfAborted()
      // 下载期间编辑器可能已经自动保存，再次核对后才可替换本地副本。
      if (keepDraft()) return file
      if (!reply.ok) throw new Error(formatRemoteFsError(String(reply.error), 'file'))
      if (reply.unchanged && reusable) {
        before.accessed = Date.now()
        before.hostId ??= options.hostId
        if (typeof reply.mode === 'number') before.baseMode = reply.mode
        if (typeof reply.mtimeMs === 'number') before.baseMtimeMs = reply.mtimeMs
      } else {
        const version = baseline(reply)
        if (typeof reply.dataBase64 !== 'string') throw new Error(t('remoteContentMissing'))
        const data = Buffer.from(reply.dataBase64, 'base64')
        if (data.length !== version.baseSize) throw new Error(t('sizeMismatch'))
        const ext = path.extname(remote).toLowerCase()
        const binary = ext in IMAGE_MIME_BY_EXT || /^(?:\.pdf|\.(?:ppt|doc|xls)[xm]?)$/.test(ext)
        const editable = !binary && isUtf8(data) && isLikelyTextBuffer(data) && !data.includes(0)
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        replaceFile(file, data, editable || process.platform === 'win32' ? 0o644 : 0o444)
        this.records.set(file, {
          ...version, sshAlias: alias, hostId: options.hostId, hostLabel, remoteDisplayPath: remote, editable, accessed: Date.now()
        })
      }
      this.persist()
      return file
    } finally {
      this.busy.delete(key)
    }
  }

  async save(file: string, text: string, pool: ShadowPool, synced: (previous: ShadowRecord) => void,
    verifyHost?: (record: ShadowRecord) => Promise<boolean>): Promise<Denial | undefined> {
    if (this.indexError) return { deny: t('indexReadError', this.indexError) }
    const before = this.records.get(file)
    if (!before) return { deny: t('metadataMissing') }
    if (!before.editable) return { deny: t('readOnlyShadow') }
    if (Buffer.byteLength(text) > MAX_SHADOW_WRITE_BYTES) return { deny: t('writeSizeLimit') }
    const key = folded(file)
    if (this.busy.has(key)) return { deny: t('saveBusy') }
    this.busy.add(key)
    const controller = new AbortController()
    const expires = performance.now() + 1600
    const timer = setTimeout(() => controller.abort(), 1600)
    let acknowledged = false
    try {
      if (verifyHost) {
        const timeout = new Promise<boolean>(resolve => controller.signal.addEventListener('abort', () => resolve(false), { once: true }))
        if (!await Promise.race([verifyHost(before), timeout])) return { deny: t('sshBindingChanged') }
      }
      if (!pool.isWarm?.(before.sshAlias)) {
        pool.warmup?.(before.sshAlias)
        const shortcut = process.platform === 'darwin' ? 'Cmd+S' : 'Ctrl+S'
        return { deny: t('reconnecting', before.sshAlias, shortcut) }
      }
      const remainingMs = Math.floor(expires - performance.now())
      if (remainingMs <= 50) return { deny: t('sshBindingChanged') }
      const reply = await pool.request(before.sshAlias, {
        action: 'write_atomic', path: before.remoteRealPath, displayPath: before.remoteDisplayPath, expectedSha256: before.baseSha256,
        writeBudgetMs: remainingMs - 50, expectedMtimeMs: before.baseMtimeMs, expectedSize: before.baseSize,
        dataBase64: Buffer.from(text).toString('base64')
      }, controller.signal)
      if (reply.conflict) {
        before.needsRefresh = true
        this.persist()
        return { deny: reply.errorKey === 'remotePathChanged' ? t('remotePathChanged') : t('saveConflict') }
      }
      if (!reply.ok) return { deny: t('syncFailed', formatRemoteFsError(String(reply.error), 'file')) }
      acknowledged = true
      this.records.set(file, { ...before, ...baseline(reply), needsRefresh: false, accessed: Date.now() })
      this.persist()
    } catch (error) {
      if (acknowledged) return { deny: t('indexAfterSave', String(error)) }
      before.needsRefresh = true
      this.persist()
      const detail = controller.signal.aborted ? t('ackTimeout') : String(error)
      return { deny: t('saveUnconfirmed', detail) }
    } finally {
      clearTimeout(timer)
      this.busy.delete(key)
    }
    synced(before)
  }

  async prune(): Promise<void> {
    const records = [...this.records].sort((a, b) => a[1].accessed - b[1].accessed)
    let total = 0
    const files = []
    for (const [file, record] of records) {
      if (!inside(this.root, file)) continue
      const st = fs.lstatSync(file, { throwIfNoEntry: false })
      if (!st?.isFile()) continue
      total += st.size
      files.push({ file, record, size: st.size })
    }
    for (const { file, record, size } of files) {
      if (total <= 100 * 1024 * 1024 || Date.now() - record.accessed < 7 * 86400000) break
      if (size !== record.baseSize || this.busy.has(folded(file))) continue
      if (!inside(fs.realpathSync(this.root), fs.realpathSync(file))) continue
      if (sha256(await fs.promises.readFile(file)) !== record.baseSha256) continue
      await fs.promises.unlink(file)
      total -= size
      // 保留元数据，仍打开的标签页可以校验原版本并保存。
    }
  }

  async hasUnsyncedDraft(): Promise<boolean> {
    if (this.indexError || this.busy.size) return true
    for (const [file, record] of this.records) {
      const st = await fs.promises.lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return null
      })
      if (!st) continue
      if (!st.isFile() || st.size !== record.baseSize ||
        sha256(await fs.promises.readFile(file)) !== record.baseSha256) return true
    }
    return this.busy.size > 0
  }
}
