import { t, withDetail } from './i18n.ts'
// 跨平台系统交互模块：macOS Quick Look 单实例生命周期管理、远端 Quick Look 临时缓存、原生目录选择、系统默认程序打开与文件管理器定位。
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { QuickLookResult } from './protocol.ts'

const execFileAsync = promisify(execFile)

export const REMOTE_QL_CACHE_DIR_NAME = 'orca-file-explorer-ql'
const DEFAULT_MAX_REMOTE_QL_ENTRIES = 30

export interface SpawnLikeProcess {
  pid?: number
  killed?: boolean
  kill(signal?: NodeJS.Signals | number): boolean
  on(event: 'exit' | 'error', listener: (...args: unknown[]) => void): this
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: { stdio: 'ignore' }
) => SpawnLikeProcess

export type SystemExecFileFn = (
  file: string,
  args: string[],
  options?: { timeout?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv }
) => Promise<{ stdout: string; stderr: string }>

export interface QuickLookManagerOptions {
  spawnImpl?: SpawnFn
  onStateChange?: (activePath: string | null) => void
  platform?: NodeJS.Platform
}

export interface PlatformExecOptions {
  platform?: NodeJS.Platform
  execFileImpl?: SystemExecFileFn
  homeDir?: string
  signal?: AbortSignal
}

/**
 * 模拟 macOS Finder 空格键 Quick Look 体验：
 * - 对同一文件再次触发时关闭当前预览窗口；
 * - 切换到另一文件时先关闭旧窗口再打开新窗口；
 * - 非 macOS 平台返回 action: 'unsupported'，由前端自动切换为面板内嵌预览；
 * - 插件 deactivate 时清理残留子进程。
 */
export class QuickLookManager {
  private activeProc: SpawnLikeProcess | null = null
  private readonly exiting = new Set<Promise<void>>()
  private activePath: string | null = null
  private spawnImpl: SpawnFn
  private onStateChange?: (activePath: string | null) => void
  private platform: NodeJS.Platform

  constructor(options: QuickLookManagerOptions = {}) {
    this.spawnImpl = options.spawnImpl ?? ((cmd, args, opts) => spawn(cmd, args, opts) as unknown as SpawnLikeProcess)
    this.onStateChange = options.onStateChange
    this.platform = options.platform ?? process.platform
  }

  getActivePath(): string | null {
    return this.activePath
  }

  toggle(absPath: string, logicalKey?: string): QuickLookResult {
    if (this.platform !== 'darwin') {
      return {
        activePath: null,
        action: 'unsupported'
      }
    }

    const key = logicalKey?.trim() || absPath

    if (this.activeProc && key && this.activePath === key) {
      this.close()
      return { activePath: null, action: 'closed' }
    }

    if (!absPath || absPath.includes('\0')) {
      return {
        activePath: this.activePath,
        action: 'error',
        error: t('invalidFilePath')
      }
    }

    const wasOpen = this.activeProc !== null
    if (wasOpen) {
      this.terminateActive(false)
    }

    try {
      const proc = this.spawnImpl('qlmanage', ['-p', absPath], { stdio: 'ignore' })
      this.activeProc = proc
      this.activePath = key

      const clearIfCurrent = () => {
        if (this.activeProc === proc) {
          this.activeProc = null
          this.activePath = null
          this.onStateChange?.(null)
        }
      }

      const exited = new Promise<void>(resolve => {
        const done = () => { clearIfCurrent(); resolve() }
        proc.on('exit', done)
        proc.on('error', done)
      })
      this.exiting.add(exited)
      void exited.then(() => this.exiting.delete(exited))
      this.onStateChange?.(key)

      return {
        activePath: key,
        action: wasOpen ? 'switched' : 'opened'
      }
    } catch (err) {
      this.activeProc = null
      this.activePath = null
      this.onStateChange?.(null)
      return {
        activePath: null,
        action: 'error',
        error: withDetail('quickLookFailed', err)
      }
    }
  }

  close(): boolean {
    if (!this.activeProc) return false
    this.terminateActive(true)
    return true
  }

  async dispose(): Promise<void> {
    this.terminateActive(false)
    await Promise.all(this.exiting)
  }

  private terminateActive(notify: boolean): void {
    const proc = this.activeProc
    this.activeProc = null
    this.activePath = null
    if (proc) {
      try {
        proc.kill('SIGTERM')
      } catch {
        // 进程可能已自行退出
      }
    }
    if (notify) {
      this.onStateChange?.(null)
    }
  }
}

/** 清理远端文件名用于本地临时缓存，严防路径穿越并保留扩展名供 qlmanage 识别类型。 */
export function sanitizeRemoteQuickLookFileName(rawName: string): string {
  const base = path.posix.basename(rawName || '').replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, '_').trim()
  if (!base || base === '.' || base === '..') {
    return 'remote-file'
  }
  if (base.length <= 120) {
    return base
  }
  const ext = path.posix.extname(base)
  if (ext && ext.length <= 20) {
    const stem = base.slice(0, 120 - ext.length)
    return `${stem}${ext}`
  }
  return base.slice(0, 120)
}

export interface RemoteQuickLookCacheOptions {
  baseDir?: string
  maxEntries?: number
}

/**
 * 远端文件按需拉取 Quick Look 临时缓存管理：
 * - 缓存键由 `sshAlias + path + size + mtimeMs` 计算 SHA-256，保留原文件名与扩展名；
 * - 命中缓存时直接复用，零重复下载；
 * - 插件 `deactivate()` 时清理整个临时缓存目录，绝不遗留垃圾文件。
 */
export class RemoteQuickLookCache {
  private readonly baseDir: string
  private readonly maxEntries: number

  constructor(options: RemoteQuickLookCacheOptions = {}) {
    this.baseDir = options.baseDir ?? path.join(os.tmpdir(), REMOTE_QL_CACHE_DIR_NAME + '-' + crypto.randomUUID())
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_REMOTE_QL_ENTRIES)
  }

  getBaseDir(): string {
    return this.baseDir
  }

  computeCacheKey(sshAlias: string, remotePath: string, size: number, mtimeMs: number): string {
    return crypto
      .createHash('sha256')
      .update(`${sshAlias}\0${remotePath}\0${size}\0${mtimeMs}`)
      .digest('hex')
      .slice(0, 24)
  }

  buildCacheFilePath(sshAlias: string, remotePath: string, size: number, mtimeMs: number): string {
    const key = this.computeCacheKey(sshAlias, remotePath, size, mtimeMs)
    const fileName = sanitizeRemoteQuickLookFileName(path.posix.basename(remotePath) || 'remote-file')
    return path.join(this.baseDir, key, fileName)
  }

  getCachedFile(sshAlias: string, remotePath: string, size: number, mtimeMs: number): string | null {
    if (!Number.isFinite(size) || size < 0 || !Number.isFinite(mtimeMs) || mtimeMs < 0) {
      return null
    }
    const target = this.buildCacheFilePath(sshAlias, remotePath, size, mtimeMs)
    try {
      const stat = fs.statSync(target)
      if (stat.isFile() && stat.size === size) {
        return target
      }
    } catch {
      // 未命中缓存
    }
    return null
  }

  invalidate(sshAlias: string, remotePath: string, size: number, mtimeMs: number): void {
    const file = this.buildCacheFilePath(sshAlias, remotePath, size, mtimeMs)
    fs.rmSync(file, { force: true })
  }

  async writeCachedFile(
    sshAlias: string,
    remotePath: string,
    size: number,
    mtimeMs: number,
    data: Buffer,
    signal?: AbortSignal
  ): Promise<string> {
    signal?.throwIfAborted()
    const target = this.buildCacheFilePath(sshAlias, remotePath, size, mtimeMs)
    const entryDir = path.dirname(target)
    await fsp.mkdir(entryDir, { recursive: true, mode: 0o700 })
    await Promise.all([fsp.chmod(this.baseDir, 0o700), fsp.chmod(entryDir, 0o700)])
    const tmpFile = `${target}.tmp-${crypto.randomUUID()}`
    try {
      await fsp.writeFile(tmpFile, data, { mode: 0o600, flag: 'wx', signal })
      signal?.throwIfAborted()
      await fsp.rename(tmpFile, target)
    } catch (err) {
      await fsp.rm(tmpFile, { force: true }).catch(() => {})
      throw err
    }
    await this.pruneOldEntries()
    return target
  }

  cleanup(): void {
    try {
      fs.rmSync(this.baseDir, { recursive: true, force: true })
    } catch {
      // 忽略清理异常
    }
  }

  private async pruneOldEntries(): Promise<void> {
    try {
      const dirents = await fsp.readdir(this.baseDir, { withFileTypes: true })
      const dirs = dirents.filter((d) => d.isDirectory())
      if (dirs.length <= this.maxEntries) return

      const withTimes = await Promise.all(
        dirs.map(async (d) => {
          const full = path.join(this.baseDir, d.name)
          try {
            const st = await fsp.stat(full)
            return { full, mtimeMs: st.mtimeMs }
          } catch {
            return { full, mtimeMs: 0 }
          }
        })
      )
      withTimes.sort((a, b) => a.mtimeMs - b.mtimeMs)
      const excess = withTimes.slice(0, withTimes.length - this.maxEntries)
      await Promise.all(excess.map((item) => fsp.rm(item.full, { recursive: true, force: true }).catch(() => {})))
    } catch {
      // 忽略清理异常
    }
  }
}

export function folderPickerPath(stdout: string): string {
  return stdout.replace(/\r?\n$/, '')
}

export function windowsFolderDialogCommand() {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$dialog.Description = $env:ORCA_FILE_EXPLORER_PICKER_PROMPT',
    'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dialog.SelectedPath }'
  ].join('; ')
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-STA', '-Command', script],
    env: { ...process.env, ORCA_FILE_EXPLORER_PICKER_PROMPT: t('chooseFolder') }
  }
}

/**
 * 跨平台弹出系统原生文件夹选择器；用户取消时静默返回 cancelled: true。
 * - darwin: osascript choose folder
 * - win32: PowerShell FolderBrowserDialog 从环境变量读取提示文字
 * - linux: 依次尝试 zenity / kdialog
 */
export async function pickLocalFolder(
  options: PlatformExecOptions = {}
): Promise<{ cancelled: boolean; path?: string; error?: string }> {
  if (options.signal?.aborted) {
    return { cancelled: true }
  }
  const platform = options.platform ?? process.platform
  const execImpl: SystemExecFileFn =
    options.execFileImpl ?? ((file, args, opts) => execFileAsync(file, args, { ...opts, encoding: 'utf8' }))
  const execOpts = options.signal ? { timeout: 120_000, signal: options.signal } : { timeout: 120_000 }

  if (platform === 'darwin') {
    try {
      const { stdout } = await execImpl(
        'osascript',
        ['-e', `POSIX path of (choose folder with prompt ${JSON.stringify(t('chooseFolder'))})`],
        execOpts
      )
      if (options.signal?.aborted) return { cancelled: true }
      const picked = folderPickerPath(stdout)
      if (!picked) {
        return { cancelled: true }
      }
      const normalized = picked.length > 1 ? picked.replace(/\/+$/, '') : picked
      return { cancelled: false, path: normalized }
    } catch (err) {
      if (isAbortError(err, options.signal)) {
        return { cancelled: true }
      }
      const msg = formatExecError(err)
      if (msg.includes('-128') || msg.toLowerCase().includes('user canceled') || msg.includes('用户已取消')) {
        return { cancelled: true }
      }
      return { cancelled: false, error: withDetail('pickerFailed', msg) }
    }
  }

  if (platform === 'win32') {
    try {
      const command = windowsFolderDialogCommand()
      const { stdout } = await execImpl(command.file, command.args, { ...execOpts, env: command.env })
      if (options.signal?.aborted) return { cancelled: true }
      const picked = folderPickerPath(stdout)
      if (!picked) {
        return { cancelled: true }
      }
      return { cancelled: false, path: picked }
    } catch (err) {
      if (isAbortError(err, options.signal)) {
        return { cancelled: true }
      }
      return { cancelled: false, error: withDetail('windowsPickerFailed', formatExecError(err)) }
    }
  }

  if (platform === 'linux') {
    const startDir = options.homeDir ?? os.homedir()
    try {
      const { stdout } = await execImpl(
        'zenity',
        ['--file-selection', '--directory', '--title=' + t('chooseFolder')],
        execOpts
      )
      if (options.signal?.aborted) return { cancelled: true }
      const picked = folderPickerPath(stdout)
      if (!picked) return { cancelled: true }
      return { cancelled: false, path: picked.length > 1 ? picked.replace(/\/+$/, '') : picked }
    } catch (err) {
      if (isAbortError(err, options.signal)) {
        return { cancelled: true }
      }
      const code = getExitCode(err)
      if (code === 1) {
        return { cancelled: true }
      }
      if (!isCommandNotFound(err)) {
        return { cancelled: false, error: withDetail('pickerFailed', formatExecError(err)) }
      }
    }

    if (options.signal?.aborted) return { cancelled: true }

    try {
      const { stdout } = await execImpl(
        'kdialog',
        ['--getexistingdirectory', startDir, '--title', t('chooseFolder')],
        execOpts
      )
      if (options.signal?.aborted) return { cancelled: true }
      const picked = folderPickerPath(stdout)
      if (!picked) return { cancelled: true }
      return { cancelled: false, path: picked.length > 1 ? picked.replace(/\/+$/, '') : picked }
    } catch (err) {
      if (isAbortError(err, options.signal)) {
        return { cancelled: true }
      }
      const code = getExitCode(err)
      if (code === 1) {
        return { cancelled: true }
      }
      if (isCommandNotFound(err)) {
        return {
          cancelled: false,
          error: t('pickerMissing')
        }
      }
      return { cancelled: false, error: withDetail('pickerFailed', formatExecError(err)) }
    }
  }

  return { cancelled: false, error: t('pickerUnsupported') }
}

/** 向后兼容 v0.1.x 函数名。 */
export const pickLocalFolderMac = pickLocalFolder

/** 跨平台使用系统默认程序打开文件或目录（数组传参，无 shell 注入风险）。 */
export async function openWithSystem(
  absPath: string,
  options: PlatformExecOptions = {}
): Promise<{ ok: boolean; error?: string }> {
  if (!absPath || absPath.includes('\0')) {
    return { ok: false, error: t('invalidPath') }
  }
  const platform = options.platform ?? process.platform
  const execImpl: SystemExecFileFn =
    options.execFileImpl ?? ((file, args, opts) => execFileAsync(file, args, { ...opts, encoding: 'utf8' }))

  try {
    if (platform === 'darwin') {
      await execImpl('open', [absPath], { timeout: 15_000 })
      return { ok: true }
    }
    if (platform === 'win32') {
      try {
        await execImpl('explorer.exe', [absPath], { timeout: 15_000 })
      } catch (err) {
        // Windows explorer.exe 在移交既有进程时常返回退出码 1 且 stderr 为空
        if (getExitCode(err) === 1 && !getStderr(err)) {
          return { ok: true }
        }
        throw err
      }
      return { ok: true }
    }
    await execImpl('xdg-open', [absPath], { timeout: 15_000 })
    return { ok: true }
  } catch (err) {
    return { ok: false, error: withDetail('commandFailed', formatExecError(err)) }
  }
}

/** 跨平台在系统文件管理器中定位并显示文件或目录。 */
export async function revealInFileManager(
  absPath: string,
  options: PlatformExecOptions = {}
): Promise<{ ok: boolean; error?: string }> {
  if (!absPath || absPath.includes('\0')) {
    return { ok: false, error: t('invalidPath') }
  }
  const platform = options.platform ?? process.platform
  const execImpl: SystemExecFileFn =
    options.execFileImpl ?? ((file, args, opts) => execFileAsync(file, args, { ...opts, encoding: 'utf8' }))

  try {
    if (platform === 'darwin') {
      await execImpl('open', ['-R', absPath], { timeout: 15_000 })
      return { ok: true }
    }
    if (platform === 'win32') {
      try {
        await execImpl('explorer.exe', [`/select,${absPath}`], { timeout: 15_000 })
      } catch (err) {
        if (getExitCode(err) === 1 && !getStderr(err)) {
          return { ok: true }
        }
        throw err
      }
      return { ok: true }
    }

    // Linux: 优先通过 D-Bus FileManager1.ShowItems 高亮选中目标（必须传 --print-reply 以便检测失败），不可用时回退 xdg-open 打开父目录
    const uri = pathToFileURL(absPath).href
    try {
      await execImpl(
        'dbus-send',
        [
          '--session',
          '--print-reply',
          '--dest=org.freedesktop.FileManager1',
          '--type=method_call',
          '/org/freedesktop/FileManager1',
          'org.freedesktop.FileManager1.ShowItems',
          `array:string:${uri}`,
          'string:'
        ],
        { timeout: 6_000 }
      )
      return { ok: true }
    } catch {
      let targetDir = path.dirname(absPath)
      try {
        if (fs.statSync(absPath).isDirectory()) {
          targetDir = absPath
        }
      } catch {
        // 无法 stat 时回退父目录
      }
      await execImpl('xdg-open', [targetDir], { timeout: 15_000 })
      return { ok: true }
    }
  } catch (err) {
    return { ok: false, error: withDetail('commandFailed', formatExecError(err)) }
  }
}

/** 向后兼容 v0.1.x 函数名。 */
export const revealInFinder = revealInFileManager

function getExitCode(err: unknown): number | string | undefined {
  if (!err || typeof err !== 'object') return undefined
  return (err as { code?: number | string }).code
}

function getStderr(err: unknown): string {
  if (!err || typeof err !== 'object') return ''
  const s = (err as { stderr?: string }).stderr
  return typeof s === 'string' ? s.trim() : ''
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: unknown; code?: unknown }
  return e.name === 'AbortError' || e.code === 'ABORT_ERR'
}

function isCommandNotFound(err: unknown): boolean {
  const code = getExitCode(err)
  return code === 'ENOENT' || code === 127
}

function formatExecError(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err ?? t('unknownError'))
  const e = err as { stderr?: string; message?: string }
  const stderr = typeof e.stderr === 'string' ? e.stderr.trim() : ''
  return stderr || e.message || t('commandFailed')
}

export type { ChildProcess }
