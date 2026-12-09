import { t, withDetail } from './i18n.ts'
// 本机 Orca CLI 定位、本地与远端自动隐藏文件夹工作区桥接：让任意本机目录与 SSH 软链接目录文件享受 100% Orca 原生预览与编辑体验。
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  isPathInside,
  isPosixPathInside,
  matchLocalWorkspace,
  normalizePosixPath,
  type WorkspaceInfo
} from './fs-ops.ts'
import { LOCAL_HOST_ID, isRemoteHostId, isRuntimeHostId, type SshHostInfo } from './protocol.ts'
import {
  resolveRemoteRealPath
} from './remote-ssh.ts'

const execFileAsync = promisify(execFile)

export const UNSAFE_ROOT_BRIDGE_HINT = () => t('mountSubfolder')
export const UNSAFE_REMOTE_BRIDGE_HINT = () => t('mountRemoteSubfolder')
export const REMOTE_HOST_NOT_CONNECTED_HINT = () => t('connectInOrca')
export const REMOTE_DESKTOP_SWITCH_FALLBACK_HINT = () => t('desktopSwitchFailed')

const DEFAULT_REMOTE_DESKTOP_RETRY_COUNT = 3
const DEFAULT_REMOTE_DESKTOP_RETRY_DELAY_MS = 250

export type BridgeExecFileFn = (
  file: string,
  args: string[],
  options?: { timeout?: number; maxBuffer?: number }
) => Promise<{ stdout: string; stderr: string }>

export interface LocateOrcaBinaryOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  existsSync?: (p: string) => boolean
}

/**
 * 定位本机 `orca` CLI 可执行文件：
 * 1. `process.env.ORCA_CLI_COMMAND`
 * 2. macOS `/Applications/Orca.app/Contents/Resources/bin/orca`
 * 3. `PATH` 中按优先级查找：
 *    - Windows：先全路径扫 `orca.exe`（原生可执行），再回退 `orca.cmd` / `orca.bat` / `orca`
 *    - Linux：先全路径扫 `orca-ide`（防误调 GNOME 屏幕阅读器 `/usr/bin/orca`），再查 `orca`
 *    - macOS：`orca`
 */
export function locateOrcaBinary(options: LocateOrcaBinaryOptions = {}): string | null {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const exists = options.existsSync ?? fs.existsSync

  const envCmd = env.ORCA_CLI_COMMAND?.trim()
  if (envCmd) {
    const looksLikePath = envCmd.includes('/') || envCmd.includes('\\')
    if (!looksLikePath || exists(envCmd)) {
      return envCmd
    }
  }

  if (platform === 'darwin') {
    const macAppBin = '/Applications/Orca.app/Contents/Resources/bin/orca'
    if (exists(macAppBin)) {
      return macAppBin
    }
  }

  const rawPath = env.PATH ?? env.Path ?? ''
  const sep = platform === 'win32' ? ';' : ':'
  const names =
    platform === 'win32'
      ? ['orca.exe', 'orca.cmd', 'orca.bat', 'orca']
      : platform === 'linux'
        ? ['orca-ide', 'orca']
        : ['orca']
  const joinFn = platform === 'win32' ? path.win32.join : path.posix.join
  const dirs = rawPath
    .split(sep)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)

  // 按文件名优先级跨全部 PATH 目录扫描，确保 orca.exe 优先于 orca.cmd、orca-ide 优先于 /usr/bin/orca
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = joinFn(dir, name)
      if (exists(candidate)) {
        return candidate
      }
    }
  }

  return null
}

export interface ResolveWindowsDirectCommandOptions {
  existsSync?: (p: string) => boolean
  readFileSync?: (p: string, encoding: BufferEncoding) => string
  nodeExecPath?: string
}

/**
 * 解析 Windows `.cmd` / `.bat` 包装器为无 shell 解释的直接可执行命令：
 * 1. 同目录原生 `.exe`（`<stem>.exe` 或 `orca.exe`）；
 * 2. 解析包装器脚本内指向的 `.exe` 路径；
 * 3. 解析包装器脚本内指向的 `.js` / `.mjs` / `.cjs` 入口并改由 Node 直接执行；
 * 4. 无法安全解析时返回 null（严禁回退 `cmd.exe /c` 暴露参数注入风险）。
 */
export function resolveDirectWindowsOrcaCommand(
  orcaBin: string,
  options: ResolveWindowsDirectCommandOptions = {}
): { file: string; prefixArgs: string[] } | null {
  const exists = options.existsSync ?? fs.existsSync
  const readText = options.readFileSync ?? ((p: string, enc: BufferEncoding) => fs.readFileSync(p, enc))
  const nodeExec = options.nodeExecPath ?? process.execPath

  const dir = path.win32.dirname(orcaBin)
  const siblingStemExe = orcaBin.replace(/\.(cmd|bat)$/i, '.exe')
  const siblingOrcaExe = path.win32.join(dir, 'orca.exe')
  for (const cand of [siblingStemExe, siblingOrcaExe]) {
    if (cand && exists(cand)) {
      return { file: cand, prefixArgs: [] }
    }
  }

  let content = ''
  try {
    content = readText(orcaBin, 'utf8')
  } catch {
    return null
  }
  if (!content) return null

  const resolveBatchRef = (rawRef: string): string => {
    const unquoted = rawRef.trim().replace(/^"(.*)"$/, '$1')
    const expanded = unquoted.replace(/%~dp0|%dp0%/gi, `${dir}\\`)
    return path.win32.isAbsolute(expanded) ? path.win32.normalize(expanded) : path.win32.resolve(dir, expanded)
  }

  // 优先匹配包装器指向的原生 .exe（排除 cmd.exe / node.exe 本身）
  const exeMatches = content.match(/(?:"[^"\r\n]+\.exe"|[^\s"\r\n]+\.exe)/gi) ?? []
  for (const raw of exeMatches) {
    const resolved = resolveBatchRef(raw)
    const base = path.win32.basename(resolved).toLowerCase()
    if (base === 'cmd.exe' || base === 'node.exe') continue
    if (exists(resolved)) {
      return { file: resolved, prefixArgs: [] }
    }
  }

  // 其次匹配 npm/node shim 指向的 .js / .mjs / .cjs 入口，改由 Node 直接执行（零 shell 解释）
  const jsMatches = content.match(/(?:"[^"\r\n]+\.(?:mjs|cjs|js)"|[^\s"\r\n]+\.(?:mjs|cjs|js))/gi) ?? []
  for (const raw of jsMatches) {
    const resolved = resolveBatchRef(raw)
    if (exists(resolved)) {
      return { file: nodeExec, prefixArgs: [resolved] }
    }
  }

  return null
}

/** 安全执行本机 orca CLI（严格参数数组，严禁经 cmd.exe /c 或 shell 字符串二次解释参数）。 */
export async function execOrcaCli(
  orcaBin: string,
  args: string[],
  options: {
    timeout?: number
    maxBuffer?: number
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    execFileImpl?: BridgeExecFileFn
    existsSync?: (p: string) => boolean
    readFileSync?: (p: string, encoding: BufferEncoding) => string
    nodeExecPath?: string
  } = {}
): Promise<{ stdout: string; stderr: string }> {
  const platform = options.platform ?? process.platform
  const execImpl: BridgeExecFileFn =
    options.execFileImpl ??
    ((file, execArgs, execOpts) => execFileAsync(file, execArgs, { ...execOpts, encoding: 'utf8' }))

  const timeout = options.timeout ?? 15_000
  const maxBuffer = options.maxBuffer ?? 4 * 1024 * 1024

  if (platform === 'win32' && /\.(cmd|bat)$/i.test(orcaBin)) {
    const resolved = resolveDirectWindowsOrcaCommand(orcaBin, {
      existsSync: options.existsSync,
      readFileSync: options.readFileSync,
      nodeExecPath: options.nodeExecPath
    })
    if (!resolved) {
      throw new Error(
        t('nativeCliRequired')
      )
    }
    return execImpl(resolved.file, [...resolved.prefixArgs, ...args], { timeout, maxBuffer })
  }

  return execImpl(orcaBin, args, { timeout, maxBuffer })
}

function normalizeForComparison(rawDir: string, platform: NodeJS.Platform): string {
  const trimmed = rawDir.trim()
  if (!trimmed) return ''
  if (platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(trimmed) || /^\\\\/.test(trimmed)) {
    const norm = path.win32.normalize(trimmed)
    const stripped = /^[a-zA-Z]:\\?$/.test(norm) ? `${norm.slice(0, 2)}\\` : norm.replace(/[\\/]+$/, '')
    return stripped.toLowerCase()
  }
  const norm = path.posix.normalize(trimmed)
  const stripped = norm.length > 1 ? norm.replace(/\/+$/, '') : norm
  return platform === 'darwin' ? stripped.toLowerCase() : stripped
}

export interface UnsafeBridgeRootOptions {
  homeDir?: string
  platform?: NodeJS.Platform
  realpathSync?: (p: string) => string
  statSync?: (p: string) => { dev: number | bigint; ino: number | bigint }
}

function sameFsIdentity(
  a: { dev: number | bigint; ino: number | bigint },
  b: { dev: number | bigint; ino: number | bigint }
): boolean {
  const inoA = typeof a.ino === 'bigint' ? a.ino : BigInt(Math.trunc(a.ino || 0))
  const inoB = typeof b.ino === 'bigint' ? b.ino : BigInt(Math.trunc(b.ino || 0))
  if (inoA <= 0n || inoB <= 0n) return false
  const devA = typeof a.dev === 'bigint' ? a.dev : BigInt(Math.trunc(a.dev || 0))
  const devB = typeof b.dev === 'bigint' ? b.dev : BigInt(Math.trunc(b.dev || 0))
  return devA === devB && inoA === inoB
}

function isSameOrAncestorForPlatform(candidate: string, target: string, platform: NodeJS.Platform): boolean {
  const candNorm = normalizeForComparison(candidate, platform)
  const targetNorm = normalizeForComparison(target, platform)
  if (!candNorm || !targetNorm) return false
  if (candNorm === targetNorm) return true
  if (platform === 'win32' || /^[a-z]:\\/.test(candNorm)) {
    const prefix = candNorm.endsWith('\\') ? candNorm : `${candNorm}\\`
    return targetNorm.startsWith(prefix)
  }
  const prefix = candNorm === '/' ? '/' : `${candNorm}/`
  return targetNorm.startsWith(prefix)
}

function isUnsafePosixSharedPoolOrSystemRoot(dirPath: string): boolean {
  const norm = normalizePosixPath(dirPath)
  if (!norm || !norm.startsWith('/')) return false
  if (UNSAFE_REMOTE_SHARED_ROOTS.has(norm)) return true
  const segments = norm.split('/').filter(Boolean)
  if (segments.length <= 1) return true
  if (segments.length === 2) {
    const first = segments[0].toLowerCase()
    const second = segments[1]
    if (REMOTE_SYSTEM_SECOND_LEVEL_PARENTS.has(first)) {
      return true
    }
    if (REMOTE_SHARED_POOL_PARENTS.has(first) && REMOTE_SHARED_POOL_CHILD_PATTERN.test(second)) {
      return true
    }
  }
  return false
}

/**
 * 判断某目录是否属于禁止整盘注册为 Orca 工作区的超大根目录：
 * - POSIX 系统根目录 `/`、单层顶级目录与共享存储池（`/data`、`/data/home`、`/data/run01`、`/home`、`/mnt/nfs` 等）
 * - Windows 盘符根（如 `C:\`）或 UNC 根
 * - 当前用户主目录 `os.homedir()` 及其祖先目录（同时按 `realpathSync` + `statSync` 的 `dev + ino` 核对真实身份，防 macOS `/System/Volumes/Data/Users/...` 绕过）
 */
function canonicalBridgePath(value: string, options: UnsafeBridgeRootOptions): string {
  try { return (options.realpathSync ?? fs.realpathSync)(value) } catch { return value }
}

function sensitiveBridgePath(value: string, options: UnsafeBridgeRootOptions): boolean {
  const platform = options.platform ?? process.platform
  const paths = platform === 'win32' ? path.win32 : path.posix
  const home = options.homeDir ?? os.homedir()
  const actual = canonicalBridgePath(value, options)
  return ['.ssh', '.gnupg', '.aws', '.kube', '.orca', '.config'].some(name => {
    const sensitive = paths.join(home, name)
    return isSameOrAncestorForPlatform(sensitive, value, platform) ||
      isSameOrAncestorForPlatform(canonicalBridgePath(sensitive, options), actual, platform)
  })
}

export function isUnsafeBridgeRoot(
  dirPath: string,
  options: UnsafeBridgeRootOptions = {}
): boolean {
  const platform = options.platform ?? process.platform
  const trimmed = dirPath.trim()
  if (!trimmed || sensitiveBridgePath(dirPath, options)) return true

  // 系统根 / 盘符根 / UNC 根
  if (trimmed === '/' || trimmed === '\\' || /^[a-zA-Z]:[\\/]?$/.test(trimmed)) {
    return true
  }
  if (/^\\\\[^\\]+\\[^\\]+\\?$/.test(trimmed)) {
    return true
  }
  const parsedRoot = platform === 'win32' ? path.win32.parse(trimmed).root : path.posix.parse(trimmed).root
  if (parsedRoot && normalizeForComparison(trimmed, platform) === normalizeForComparison(parsedRoot, platform)) {
    return true
  }

  // POSIX 共享父目录与系统根保护（/data、/data/home、/data/run01、/home、/Users 等）
  if (platform !== 'win32' && trimmed.startsWith('/') && isUnsafePosixSharedPoolOrSystemRoot(trimmed)) {
    return true
  }

  // 用户主目录及真实身份（realpath + dev/ino）保护
  const homeDir = options.homeDir ?? os.homedir()
  if (homeDir) {
    if (isSameOrAncestorForPlatform(trimmed, homeDir, platform)) {
      return true
    }

    const realpathFn = options.realpathSync ?? fs.realpathSync
    const statFn = options.statSync ?? ((p: string) => fs.statSync(p, { bigint: true }))

    let dirReal = ''
    let homeReal = ''
    try {
      dirReal = realpathFn(trimmed)
    } catch {
      // 目录不存在或无权 realpath 时跳过
    }
    try {
      homeReal = realpathFn(homeDir)
    } catch {
      // ignore
    }

    if (dirReal && platform !== 'win32' && dirReal.startsWith('/') && isUnsafePosixSharedPoolOrSystemRoot(dirReal)) {
      return true
    }
    if (dirReal && isSameOrAncestorForPlatform(dirReal, homeReal || homeDir, platform)) {
      return true
    }

    try {
      const dirStat = statFn(trimmed)
      const homeStat = statFn(homeDir)
      if (sameFsIdentity(dirStat, homeStat)) {
        return true
      }
    } catch {
      // 目录不存在或无权 stat 时仅依赖路径比对
    }
  }

  return false
}

/**
 * 计算待桥接的本地目录，严格避开 `/`、盘符根、共享父目录和 `$HOME`（含真实身份比对）：
 * 1. 若文件属于某个已挂载根目录且该根目录安全，则桥接该根目录；
 * 2. 若所属根目录不安全（或未挂载），则降级为文件父目录（前提是父目录本身安全）；
 * 3. 否则拒绝自动桥接并返回清晰中文提示。
 */
export function resolveSafeBridgeDir(
  absPath: string,
  mountedRootPath: string | null,
  options: UnsafeBridgeRootOptions = {}
): { ok: true; dir: string } | { ok: false; reason: string } {
  const platform = options.platform ?? process.platform
  const pathMod = platform === 'win32' ? path.win32 : path.posix

  if (sensitiveBridgePath(absPath, options) || sensitiveBridgePath(pathMod.dirname(absPath), options)) {
    return { ok: false, reason: UNSAFE_ROOT_BRIDGE_HINT() }
  }
  if (mountedRootPath) {
    const normRoot = pathMod.resolve(mountedRootPath)
    if (!isUnsafeBridgeRoot(normRoot, options)) {
      return { ok: true, dir: normRoot }
    }
  }

  const parentDir = pathMod.dirname(pathMod.resolve(absPath))
  if (parentDir && !isUnsafeBridgeRoot(parentDir, options)) {
    return { ok: true, dir: parentDir }
  }

  return { ok: false, reason: UNSAFE_ROOT_BRIDGE_HINT() }
}

const UNSAFE_REMOTE_SHARED_ROOTS = new Set([
  '/',
  '/bin',
  '/boot',
  '/data',
  '/data/home',
  '/data/run01',
  '/dev',
  '/etc',
  '/home',
  '/lib',
  '/lib64',
  '/media',
  '/mnt',
  '/opt',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/scratch',
  '/srv',
  '/sys',
  '/tmp',
  '/Users',
  '/usr',
  '/var',
  '/work'
])

const REMOTE_SYSTEM_SECOND_LEVEL_PARENTS = new Set([
  'usr',
  'var',
  'etc',
  'dev',
  'proc',
  'sys',
  'run',
  'lib',
  'lib64',
  'boot',
  'sbin',
  'bin'
])

const REMOTE_SHARED_POOL_PARENTS = new Set([
  'data',
  'mnt',
  'media',
  'storage',
  'gpfs',
  'lustre',
  'nfs',
  'share',
  'volumes',
  'scratch',
  'work'
])

const REMOTE_SHARED_POOL_CHILD_PATTERN =
  /^(home|homes|users?|run\d*|disk\d*|vol\d*|pool\d*|data\d*|share\d*|public|scratch\d*|work\d*|fs\d*|nfs\d*|store\d*)$/i

/**
 * 判断远端 POSIX 目录是否属于禁止整盘注册为 Orca 文件夹工作区的共享大目录或系统根：
 * - `/` 及任意单层顶级目录（`/data`、`/home`、`/mnt`、`/opt`、`/tmp`、`/var`、`/usr` 等）
 * - 超算共享存储池（如 `/data/home`、`/data/run01`、`/data/run02`、`/mnt/nfs` 等）
 * - 远端 `homeDir` 与 `homeRealPath` 本身及其所有祖先目录
 */
export function isUnsafeRemoteBridgeRoot(
  dirPath: string,
  remoteHomeDir?: string | null,
  remoteHomeRealPath?: string | null
): boolean {
  const norm = normalizePosixPath(dirPath)
  if (!norm || !norm.startsWith('/')) return true
  if (isUnsafePosixSharedPoolOrSystemRoot(norm)) return true

  for (const rawHome of [remoteHomeDir, remoteHomeRealPath]) {
    const normHome = rawHome ? normalizePosixPath(rawHome) : ''
    if (normHome && normHome.startsWith('/')) {
      if (norm === normHome || isPosixPathInside(normHome, norm)) {
        return true
      }
    }
  }

  return false
}

export interface ResolveRemoteBridgeDirInput {
  realPath: string
  mountedRootRealPath?: string | null
  symlinkRootDir?: string | null
  remoteHomeDir?: string | null
  remoteHomeRealPath?: string | null
}

/**
 * 计算安全的远端隐藏桥接根目录：
 * 1. 优先桥接追踪到的软链接目标根目录（如 `/data/home/alice/run` -> `/data/run01/alice`），一次桥接覆盖整个目标子树；
 * 2. 否则若已挂载根的真实目录包含文件且安全，桥接该挂载根真实目录；
 * 3. 否则降级桥接文件父目录 `path.posix.dirname(realPath)`；
 * 4. 严格避开 `/`、共享大目录与远端 `$HOME`（含 `homeRealPath`），全部不安全时返回清晰提示。
 */
export function resolveSafeRemoteBridgeDir(
  input: ResolveRemoteBridgeDirInput
): { ok: true; dir: string } | { ok: false; reason: string } {
  const normReal = normalizePosixPath(input.realPath)
  if (!normReal || !normReal.startsWith('/')) {
    return { ok: false, reason: UNSAFE_REMOTE_BRIDGE_HINT() }
  }

  const candidates: string[] = []
  if (input.symlinkRootDir) {
    const sym = normalizePosixPath(input.symlinkRootDir)
    if (sym && isPosixPathInside(normReal, sym) && sym !== normReal) {
      candidates.push(sym)
    }
  }
  if (input.mountedRootRealPath) {
    const mounted = normalizePosixPath(input.mountedRootRealPath)
    if (mounted && isPosixPathInside(normReal, mounted) && mounted !== normReal) {
      candidates.push(mounted)
    }
  }
  const parentDir = path.posix.dirname(normReal)
  if (parentDir && parentDir !== normReal) {
    candidates.push(normalizePosixPath(parentDir))
  }

  for (const cand of candidates) {
    if (cand && !isUnsafeRemoteBridgeRoot(cand, input.remoteHomeDir, input.remoteHomeRealPath)) {
      return { ok: true, dir: cand }
    }
  }

  return { ok: false, reason: UNSAFE_REMOTE_BRIDGE_HINT() }
}

export interface RawDesktopWorkspace {
  id: string
  path: string
  hostId: string | null
  name?: string
  branch?: string | null
  kind?: string
}

/**
 * 将本机桌面 `workspace.list` 返回的条目规范化为 `WorkspaceInfo`：
 * - 保留 `local` / `null` / `ssh:...` / `runtime:...` 全部工作区；
 * - 记录桌面端 `desktopWorkspaceId` 与原始 `rawHostId`；
 * - 当传入 `sshHosts` 时，通过 `sshHost.runtimeHostId` 将 `runtime:<envId>` 映射至对应 `ssh:<sshTargetId>`。
 */
export function mapDesktopWorkspaces(
  rawWorkspaces: readonly RawDesktopWorkspace[],
  sshHosts: readonly SshHostInfo[] = []
): WorkspaceInfo[] {
  const byRuntimeHostId = new Map<string, SshHostInfo>()
  for (const host of sshHosts) {
    if (host.runtimeHostId) {
      byRuntimeHostId.set(host.runtimeHostId, host)
    }
  }

  const result: WorkspaceInfo[] = []
  for (const w of rawWorkspaces) {
    if (!w.path || !w.id) continue
    const isLocal = w.hostId === null || w.hostId === LOCAL_HOST_ID
    const isSsh = isRemoteHostId(w.hostId)
    const isRuntime = isRuntimeHostId(w.hostId)
    if (!isLocal && !isSsh && !isRuntime) continue

    const mappedSsh = isRuntime && w.hostId ? byRuntimeHostId.get(w.hostId) : undefined
    const effectiveHostId = mappedSsh ? mappedSsh.hostId : w.hostId
    const normPath = isSsh || isRuntime ? normalizePosixPath(w.path) : path.resolve(w.path)
    if (!normPath) continue

    const info: WorkspaceInfo = {
      id: w.id,
      desktopWorkspaceId: w.id,
      path: normPath,
      hostId: effectiveHostId,
      rawHostId: w.hostId
    }
    if (mappedSsh?.envName) info.envName = mappedSsh.envName
    if (w.name) info.name = w.name
    if (w.branch !== undefined) info.branch = w.branch
    if (w.kind) info.kind = w.kind
    result.push(info)
  }

  return result
}

/** 合并多组工作区列表并按 (hostId, path) 去重，互补保留桌面端 desktopWorkspaceId/rawHostId 与远端 remoteWorktreeId/envName。 */
export function mergeWorkspaceLists(...lists: ReadonlyArray<readonly WorkspaceInfo[]>): WorkspaceInfo[] {
  const map = new Map<string, WorkspaceInfo>()
  for (const list of lists) {
    for (const ws of list) {
      if (!ws.path || !ws.id) continue
      const host = ws.hostId ?? LOCAL_HOST_ID
      const isPosixRemote = isRemoteHostId(host) || isRuntimeHostId(host)
      const normPath = isPosixRemote ? normalizePosixPath(ws.path) : path.resolve(ws.path)
      if (!normPath) continue
      const key = `${host}::${normPath}`
      const prev = map.get(key)
      if (!prev) {
        map.set(key, {
          ...ws,
          path: normPath
        })
      } else {
        const merged: WorkspaceInfo = {
          ...prev,
          ...ws,
          id: ws.remoteWorktreeId ?? prev.remoteWorktreeId ?? ws.id ?? prev.id,
          path: normPath,
          hostId: ws.hostId ?? prev.hostId
        }
        const desktopWorkspaceId = ws.desktopWorkspaceId ?? prev.desktopWorkspaceId
        if (desktopWorkspaceId !== undefined) merged.desktopWorkspaceId = desktopWorkspaceId
        const rawHostId = ws.rawHostId !== undefined ? ws.rawHostId : prev.rawHostId
        if (rawHostId !== undefined) merged.rawHostId = rawHostId
        const remoteWorktreeId = ws.remoteWorktreeId ?? prev.remoteWorktreeId
        if (remoteWorktreeId !== undefined) merged.remoteWorktreeId = remoteWorktreeId
        const envName = ws.envName ?? prev.envName
        if (envName !== undefined) merged.envName = envName
        const name = ws.name ?? prev.name
        if (name !== undefined) merged.name = name
        const branch = ws.branch !== undefined ? ws.branch : prev.branch
        if (branch !== undefined) merged.branch = branch
        const kind = ws.kind ?? prev.kind
        if (kind !== undefined) merged.kind = kind
        map.set(key, merged)
      }
    }
  }
  return Array.from(map.values())
}

/** 从本机桌面 workspace.list 拉取所有本地、SSH 与 runtime: 工作区（按 sshHost.runtimeHostId 关联至对应 SSH 主机）。 */
export async function fetchSupportedWorkspaces(
  orca: OrcaWorkerApi,
  sshHosts: readonly SshHostInfo[] = []
): Promise<WorkspaceInfo[]> {
  try {
    const res = await orca.host.call('workspace.list', {})
    return mapDesktopWorkspaces(res.workspaces, sshHosts)
  } catch {
    return []
  }
}

export interface BridgeLocalDeps {
  exactRoot?: string
  locateOrcaBin?: () => string | null
  execOrca?: (bin: string, args: string[]) => Promise<{ stdout: string; stderr: string }>
  homeDir?: string
  platform?: NodeJS.Platform
  retryDelayMs?: number
}

export type BridgeLocalResult =
  | {
      ok: true
      workspaceId: string
      relativePath: string
      bridged: boolean
      bridgeDir?: string
      workspaces: WorkspaceInfo[]
    }
  | {
      ok: false
      reason: string
      workspaces: WorkspaceInfo[]
    }

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  try {
    const trimmed = raw.trim()
    if (!trimmed) return null
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function extractOrcaCliErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: unknown }
    for (const stream of [e.stdout, e.stderr]) {
      if (typeof stream !== 'string' || !stream.trim()) continue
      const parsed = parseJsonSafe(stream)
      if (parsed) {
        if (typeof parsed.error === 'string' && parsed.error.trim()) {
          return parsed.error.trim()
        }
        if (parsed.error && typeof parsed.error === 'object') {
          const msg = (parsed.error as { message?: unknown }).message
          if (typeof msg === 'string' && msg.trim()) {
            return msg.trim()
          }
        }
        if (typeof parsed.message === 'string' && parsed.message.trim()) {
          return parsed.message.trim()
        }
      }
    }
    if (typeof e.stderr === 'string' && e.stderr.trim()) {
      return e.stderr.trim()
    }
    if (typeof e.message === 'string' && e.message.trim()) {
      return e.message.trim()
    }
  }
  return fallback
}

function extractRepoId(parsed: Record<string, unknown> | null): string | null {
  if (!parsed) return null
  const result = parsed.result && typeof parsed.result === 'object' ? (parsed.result as Record<string, unknown>) : parsed
  const repo = result.repo && typeof result.repo === 'object' ? (result.repo as Record<string, unknown>) : null
  if (repo && typeof repo.id === 'string' && repo.id.trim()) {
    return repo.id.trim()
  }
  if (typeof result.id === 'string' && result.id.trim()) {
    return result.id.trim()
  }
  return null
}

function findDeepestContainingRoot(absPath: string, mountedLocalRoots: readonly string[]): string | null {
  let best: string | null = null
  for (const root of mountedLocalRoots) {
    if (!root) continue
    if (!isPathInside(absPath, root)) continue
    const resolvedRoot = path.resolve(root)
    if (!best || resolvedRoot.length > best.length) {
      best = resolvedRoot
    }
  }
  return best
}

/**
 * 自动将未注册的本地文件夹桥接为隐藏 Orca 文件夹工作区：
 * 1. 先查 `workspace.list`，已命中则直接返回；
 * 2. 防呆校验排除 `/`、盘符根与 `$HOME`；
 * 3. `orca repo add --path <bridgeDir> --kind folder --json` 注册；
 * 4. 立即通过 `project.setHidden`（失败则回退 `orca repo hide`）从左侧栏隐藏；
 * 5. 刷新 `workspace.list` 返回匹配的 `workspaceId` 与 `relativePath`。
 */
interface LocalFolderSetup {
  id: string
  repoId: string
  hostId: string
  kind: string
  path: string
}

export function newFolderSetupForRollback(repoId: string, dir: string, previous: ReadonlySet<string>, setups: LocalFolderSetup[]) {
  if (previous.has(repoId)) return undefined
  return setups.find(s => s.repoId === repoId && s.hostId === LOCAL_HOST_ID && s.kind === 'folder' &&
    canonicalBridgePath(s.path, {}) === canonicalBridgePath(dir, {}))?.id
}

export async function rollbackNewFolderRegistration(
  bin: string, run: NonNullable<BridgeLocalDeps['execOrca']>, id: string, dir: string, previous: ReadonlySet<string>
): Promise<void> {
  const local = ['--environment', 'local']
  const query = async (args: string[]) => JSON.parse((await run(bin, [...args, ...local, '--json'])).stdout).result
  const { setups } = await query(['project', 'setups', '--host', 'local'])
  const setupId = newFolderSetupForRollback(id, dir, previous, setups)
  if (!setupId) throw new Error(t('shadowProjectMissing'))
  const list = await query(['worktree', 'list', '--repo', 'id:' + id])
  const root = list.worktrees[0]
  if (!root || list.totalCount !== 1 || root.id !== id + '::' + root.path ||
      canonicalBridgePath(root.path, {}) !== canonicalBridgePath(dir, {})) {
    throw new Error(t('bridgeInUse'))
  }
  const terminals = await query(['terminal', 'list', '--worktree', 'id:' + root.id])
  if (terminals.totalCount !== 0) throw new Error(t('bridgeInUse'))
  // Orca 为新注册的目录自动保存一个根工作区；移除这条记录需要 --force。
  await query(['project', 'setup-delete', '--host', 'local', '--setup', setupId, '--force'])
}

async function hideLocalProject(orca: OrcaWorkerApi, projectId: string): Promise<boolean> {
  const result = await orca.host.call('project.setHidden', { projectId, hostId: LOCAL_HOST_ID, hidden: true })
  if (!result.hidden || result.hostId !== LOCAL_HOST_ID) return false
  const { projects } = await orca.host.call('project.list', {})
  return projects.some(p => p.id === projectId && (!p.hostId || p.hostId === LOCAL_HOST_ID) && p.hidden === true)
}

export async function bridgeLocalFolderWorkspace(
  orca: OrcaWorkerApi,
  absPath: string,
  mountedLocalRoots: readonly string[],
  deps: BridgeLocalDeps = {}
): Promise<BridgeLocalResult> {
  const resolvedTarget = path.resolve(absPath)
  let workspaces = await fetchSupportedWorkspaces(orca)

  const exactRoot = deps.exactRoot
  const match = (list: WorkspaceInfo[]) => matchLocalWorkspace(resolvedTarget,
    exactRoot ? list.filter((ws) => path.resolve(ws.path) === exactRoot) : list)
  const directMatch = match(workspaces)
  if (directMatch && directMatch.relativePath) {
    if (exactRoot) {
      const { projects } = await orca.host.call('project.list', {})
      const project = projects.find((p) => (!p.hostId || p.hostId === LOCAL_HOST_ID) && p.path && path.resolve(p.path) === exactRoot)
      if (!project) return { ok: false, reason: t('shadowProjectMissing'), workspaces }
      if (!project.hidden && !await hideLocalProject(orca, project.id)) return { ok: false, reason: t('hideShadowFailed'), workspaces }
    }
    return {
      ok: true,
      workspaceId: directMatch.workspaceId,
      relativePath: directMatch.relativePath,
      bridged: false,
      workspaces
    }
  }

  const mountRoot = findDeepestContainingRoot(resolvedTarget, mountedLocalRoots)
  const safe = resolveSafeBridgeDir(resolvedTarget, mountRoot, {
    homeDir: deps.homeDir,
    platform: deps.platform
  })
  if (!safe.ok) {
    return { ok: false, reason: safe.reason, workspaces }
  }
  if (exactRoot && safe.dir !== exactRoot) return { ok: false, reason: UNSAFE_ROOT_BRIDGE_HINT(), workspaces }

  const orcaBin = deps.locateOrcaBin ? deps.locateOrcaBin() : locateOrcaBinary({ platform: deps.platform })
  if (!orcaBin) {
    return {
      ok: false,
      reason: t('bridgeCliMissing'),
      workspaces
    }
  }

  const runCli =
    deps.execOrca ??
    ((bin: string, args: string[]) => execOrcaCli(bin, args, { platform: deps.platform }))

  const local = ['--environment', 'local']
  let createdId: string | undefined
  let previousIds = new Set<string>()
  try {
    const list = await runCli(orcaBin, ['repo', 'list', ...local, '--json'])
    const repos: { id: string; path: string; sshConnectionId?: string }[] = JSON.parse(list.stdout).result.repos
    previousIds = new Set(repos.map(repo => repo.id))
    const actual = canonicalBridgePath(safe.dir, deps)
    const existing = repos.find(r => !r.sshConnectionId && canonicalBridgePath(r.path, deps) === actual)
    if (!existing) {
      const add = await runCli(orcaBin, ['repo', 'add', ...local, '--path', safe.dir, '--kind', 'folder', '--json'])
      const id = extractRepoId(parseJsonSafe(add.stdout))
      if (!id) throw new Error(t('shadowProjectMissing'))
      if (!previousIds.has(id)) createdId = id
    }
    if (createdId || exactRoot) {
      const id = createdId ?? existing?.id
      if (!id) throw new Error(t('shadowProjectMissing'))
      let hidden = false
      if (orca.host.has('project.setHidden')) {
        try {
          const { projects } = await orca.host.call('project.list', {})
          const project = projects.find(p => (!p.hostId || p.hostId === LOCAL_HOST_ID) && (p.id === id || p.id === 'repo:' + id))
          if (project) {
            hidden = project.hidden === true || await hideLocalProject(orca, project.id)
          }
        } catch { /* 宿主接口不可用时使用本机命令检查隐藏结果。 */ }
      }
      if (!hidden) {
        const response = await runCli(orcaBin, ['repo', 'hide', ...local, '--host', 'local', '--repo', 'id:' + id, '--json'])
        const repo = JSON.parse(response.stdout).result?.repo
        if (repo?.id !== id || !repo.hiddenAt) throw new Error(t('hideShadowFailed'))
      }
    }
  } catch (err) {
    let reason = createdId ? t('bridgeHideFailed', String(err)) : withDetail('registerFailed', err)
    if (createdId) {
      try {
        await rollbackNewFolderRegistration(orcaBin, runCli, createdId, safe.dir, previousIds)
      } catch (error) {
        reason += ' ' + t('bridgeRollbackFailed', String(error))
      }
    }
    return { ok: false, reason, workspaces }
  }

  // 刷新 workspace.list，若宿主刚完成注册尚未立即可见则短暂重试一次
  workspaces = await fetchSupportedWorkspaces(orca)
  let afterMatch = match(workspaces)
  if (!afterMatch || !afterMatch.relativePath) {
    const delay = deps.retryDelayMs ?? 120
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
    workspaces = await fetchSupportedWorkspaces(orca)
    afterMatch = match(workspaces)
  }

  if (!afterMatch || !afterMatch.relativePath) {
    return {
      ok: false,
      reason: t('workspaceNotReady'),
      workspaces
    }
  }

  return {
    ok: true,
    workspaceId: afterMatch.workspaceId,
    relativePath: afterMatch.relativePath,
    bridged: Boolean(createdId),
    bridgeDir: safe.dir,
    workspaces
  }
}

export interface OpenLocalFileOptions {
  targetPath: string
  mountedLocalRoots: readonly string[]
  workspaces: readonly WorkspaceInfo[]
  autoBridgeEnabled: boolean
  isStale?: () => boolean
  bridgeLocal?: (
    orca: OrcaWorkerApi,
    absPath: string,
    mountedLocalRoots: readonly string[]
  ) => Promise<BridgeLocalResult>
}

export interface OpenLocalFileResult {
  opened: boolean
  bridged: boolean
  fallbackInline?: boolean
  stale?: boolean
  reason?: string
  workspaces: WorkspaceInfo[]
}

export function formatLocalOpenFallbackReason(err: unknown): string {
  const msg = err instanceof Error ? err.message.trim() : ''
  return msg ? t('nativeOpenError', msg) : t('nativeOpenFailed')
}

/**
 * 在 Orca 原生打开本地文件（已注册直开，未注册按需自动隐藏桥接）；
 * 若 `workspace.open` 或 `editor.open` 抛出异常，绝不静默失败，一律优雅回退面板内嵌预览并给出清晰提示；
 * 若在耗时桥接后发现已有更新的打开请求（`isStale()` 为真），直接放弃切窗防止覆盖新点击。
 */
export async function openOrBridgeLocalFile(
  orca: OrcaWorkerApi,
  options: OpenLocalFileOptions,
  deps: BridgeLocalDeps = {}
): Promise<OpenLocalFileResult> {
  const resolvedTarget = path.resolve(options.targetPath)
  const baseWorkspaces = [...options.workspaces]

  if (options.isStale?.()) {
    return { opened: false, bridged: false, stale: true, workspaces: baseWorkspaces }
  }

  const directMatch = matchLocalWorkspace(resolvedTarget, baseWorkspaces)
  if (directMatch && directMatch.relativePath) {
    try {
      await orca.host.call('workspace.open', { workspaceId: directMatch.workspaceId })
      if (options.isStale?.()) {
        return { opened: false, bridged: false, stale: true, workspaces: baseWorkspaces }
      }
      await orca.host.call('editor.open', {
        workspaceId: directMatch.workspaceId,
        path: directMatch.relativePath
      })
      return { opened: true, bridged: false, workspaces: baseWorkspaces }
    } catch (err) {
      if (options.isStale?.()) {
        return { opened: false, bridged: false, stale: true, workspaces: baseWorkspaces }
      }
      return {
        opened: false,
        bridged: false,
        fallbackInline: true,
        reason: formatLocalOpenFallbackReason(err),
        workspaces: baseWorkspaces
      }
    }
  }

  if (!options.autoBridgeEnabled) {
    return {
      opened: false,
      bridged: false,
      fallbackInline: true,
      reason: t('autoBridgeDisabled'),
      workspaces: baseWorkspaces
    }
  }

  const runBridge =
    options.bridgeLocal ??
    ((api: OrcaWorkerApi, absPath: string, localRoots: readonly string[]) =>
      bridgeLocalFolderWorkspace(api, absPath, localRoots, deps))

  const bridged = await runBridge(orca, resolvedTarget, options.mountedLocalRoots)
  if (!bridged.ok) {
    if (options.isStale?.()) {
      return { opened: false, bridged: false, stale: true, workspaces: bridged.workspaces }
    }
    return {
      opened: false,
      bridged: false,
      fallbackInline: true,
      reason: bridged.reason,
      workspaces: bridged.workspaces
    }
  }

  if (options.isStale?.()) {
    return { opened: false, bridged: bridged.bridged, stale: true, workspaces: bridged.workspaces }
  }

  try {
    await orca.host.call('workspace.open', { workspaceId: bridged.workspaceId })
    if (options.isStale?.()) {
      return { opened: false, bridged: bridged.bridged, stale: true, workspaces: bridged.workspaces }
    }
    await orca.host.call('editor.open', {
      workspaceId: bridged.workspaceId,
      path: bridged.relativePath
    })
    return { opened: true, bridged: bridged.bridged, workspaces: bridged.workspaces }
  } catch (err) {
    if (options.isStale?.()) {
      return { opened: false, bridged: bridged.bridged, stale: true, workspaces: bridged.workspaces }
    }
    return {
      opened: false,
      bridged: bridged.bridged,
      fallbackInline: true,
      reason: formatLocalOpenFallbackReason(err),
      workspaces: bridged.workspaces
    }
  }
}

export interface OpenRemoteFileOptions {
  targetPath: string
  sshHostId: string
  sshAlias: string
  sshHost: SshHostInfo | null
  mountedRootPath?: string | null
  workspaces: readonly WorkspaceInfo[]
  autoBridgeEnabled: boolean
  signal?: AbortSignal
  desktopWorkspaces?: readonly WorkspaceInfo[]
  isStale?: () => boolean
}

export interface OpenRemoteFileDeps {
  orca?: OrcaWorkerApi
  locateOrcaBin?: () => string | null
  execOrca?: (
    bin: string,
    args: string[],
    options?: { timeout?: number }
  ) => Promise<{ stdout: string; stderr: string }>
  resolveRemotePath?: typeof resolveRemoteRealPath
  platform?: NodeJS.Platform
  desktopRetryCount?: number
  desktopRetryDelayMs?: number
  isStale?: () => boolean
}

export interface OpenRemoteFileResult {
  opened: boolean
  bridged?: boolean
  bridgeDir?: string
  fallbackInline?: boolean
  stale?: boolean
  reason?: string
  workspaces: WorkspaceInfo[]
}

function isMatchingRemoteWorkspaceHost(
  ws: Pick<WorkspaceInfo, 'hostId' | 'rawHostId'>,
  sshHostId: string,
  runtimeHostId?: string
): boolean {
  if (ws.hostId === sshHostId || ws.rawHostId === sshHostId) return true
  if (runtimeHostId && (ws.hostId === runtimeHostId || ws.rawHostId === runtimeHostId)) {
    return true
  }
  return false
}

function findDeepestRemoteWorkspace(
  realPath: string,
  sshHostId: string,
  runtimeHostId: string | undefined,
  workspaces: readonly WorkspaceInfo[]
): { workspace: WorkspaceInfo; workspacePath: string; relativePath: string } | null {
  const normReal = normalizePosixPath(realPath)
  if (!normReal.startsWith('/')) return null

  let best: { workspace: WorkspaceInfo; workspacePath: string; relativePath: string } | null = null
  for (const ws of workspaces) {
    if (!ws.path || !ws.id) continue
    if (!isMatchingRemoteWorkspaceHost(ws, sshHostId, runtimeHostId)) continue
    const wsPath = normalizePosixPath(ws.path)
    if (!wsPath.startsWith('/')) continue
    if (!isPosixPathInside(normReal, wsPath)) continue
    const rel = path.posix.relative(wsPath, normReal)
    if (!rel || rel.startsWith('..') || path.posix.isAbsolute(rel)) continue
    if (!best || wsPath.length > best.workspacePath.length) {
      best = { workspace: ws, workspacePath: wsPath, relativePath: rel }
    }
  }
  return best
}

async function tryOpenRemoteInDesktopWindow(options: {
  orca?: OrcaWorkerApi
  sshHost: SshHostInfo
  targetWorktreePath: string
  realPath: string
  relPath: string
  initialWorkspaces?: readonly WorkspaceInfo[]
  retryCount: number
  retryDelayMs: number
  isStale?: () => boolean
}): Promise<{ opened: boolean; stale?: boolean; desktopWorkspaces: WorkspaceInfo[]; errorMessage?: string }> {
  const { orca, sshHost, targetWorktreePath, realPath, relPath, retryCount, retryDelayMs, isStale } = options
  if (isStale?.()) {
    return { opened: false, stale: true, desktopWorkspaces: [] }
  }
  if (!orca) {
    return { opened: false, desktopWorkspaces: [] }
  }

  const normTarget = normalizePosixPath(targetWorktreePath)
  const runtimeHostId = sshHost.runtimeHostId
  const sshHostId = sshHost.hostId
  let desktopWorkspaces: WorkspaceInfo[] = []
  let desktopWs: WorkspaceInfo | undefined

  for (let attempt = 0; attempt <= retryCount; attempt++) {
    if (isStale?.()) {
      return { opened: false, stale: true, desktopWorkspaces }
    }
    if (attempt > 0 && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
    }
    if (isStale?.()) {
      return { opened: false, stale: true, desktopWorkspaces }
    }
    desktopWorkspaces = attempt === 0 && options.initialWorkspaces
      ? [...options.initialWorkspaces]
      : await fetchSupportedWorkspaces(orca, [sshHost])
    desktopWs = desktopWorkspaces.find(
      (w) =>
        Boolean(w.desktopWorkspaceId) &&
        isMatchingRemoteWorkspaceHost(w, sshHostId, runtimeHostId) &&
        normalizePosixPath(w.path) === normTarget
    )
    if (desktopWs) break
  }

  if (isStale?.()) {
    return { opened: false, stale: true, desktopWorkspaces }
  }

  let effectiveRelPath = relPath
  if (!desktopWs) {
    const fallbackMatch = findDeepestRemoteWorkspace(
      realPath,
      sshHostId,
      runtimeHostId,
      desktopWorkspaces.filter((w) => Boolean(w.desktopWorkspaceId))
    )
    if (fallbackMatch) {
      desktopWs = fallbackMatch.workspace
      effectiveRelPath = fallbackMatch.relativePath
    }
  }

  if (!desktopWs || !desktopWs.desktopWorkspaceId) {
    return { opened: false, desktopWorkspaces }
  }

  if (!effectiveRelPath || effectiveRelPath.startsWith('..') || path.posix.isAbsolute(effectiveRelPath)) {
    return { opened: false, desktopWorkspaces }
  }

  if (isStale?.()) {
    return { opened: false, stale: true, desktopWorkspaces }
  }

  try {
    await orca.host.call('workspace.open', { workspaceId: desktopWs.desktopWorkspaceId })
    if (isStale?.()) {
      return { opened: false, stale: true, desktopWorkspaces }
    }
    await orca.host.call('editor.open', {
      workspaceId: desktopWs.desktopWorkspaceId,
      path: effectiveRelPath
    })
    return { opened: true, desktopWorkspaces }
  } catch (err) {
    if (isStale?.()) {
      return { opened: false, stale: true, desktopWorkspaces }
    }
    return {
      opened: false,
      desktopWorkspaces,
      errorMessage: err instanceof Error ? err.message : String(err || '')
    }
  }
}

/** 按真实路径打开桌面工作区，只在首次注册目录时调用远端 CLI。 */
export async function openOrBridgeRemoteFile(
  options: OpenRemoteFileOptions,
  deps: OpenRemoteFileDeps = {}
): Promise<OpenRemoteFileResult> {
  const baseWorkspaces = [...options.workspaces]

  const sshHost = options.sshHost
  const envName = sshHost?.connected ? sshHost.envName : undefined
  if (!sshHost || (!envName && !baseWorkspaces.some((w) => w.desktopWorkspaceId &&
    isMatchingRemoteWorkspaceHost(w, options.sshHostId, sshHost.runtimeHostId)))) {
    return {
      opened: false,
      fallbackInline: true,
      reason: REMOTE_HOST_NOT_CONNECTED_HINT(),
      workspaces: baseWorkspaces
    }
  }

  const isStale = options.isStale ?? deps.isStale

  const realRes = await (deps.resolveRemotePath ?? resolveRemoteRealPath)(options.sshAlias, options.targetPath, {
    mountedRoot: options.mountedRootPath,
    signal: options.signal
  })
  if (isStale?.()) {
    return { opened: false, stale: true, workspaces: baseWorkspaces }
  }
  if (!realRes.ok) {
    return {
      opened: false,
      fallbackInline: true,
      reason: realRes.error,
      workspaces: baseWorkspaces
    }
  }
  if (realRes.isDir) {
    return {
      opened: false,
      fallbackInline: true,
      reason: t('remoteFolderInTree'),
      workspaces: baseWorkspaces
    }
  }

  const realPath = normalizePosixPath(realRes.realPath)
  const envWorkspaces = baseWorkspaces.filter(
    (w) =>
      isMatchingRemoteWorkspaceHost(w, options.sshHostId, sshHost.runtimeHostId) &&
      (!envName || !w.envName || w.envName === envName)
  )

  // 用真实路径 realPath 匹配已有工作区，防止经由软链接逃逸触发 Access denied
  const directMatch = findDeepestRemoteWorkspace(
    realPath,
    options.sshHostId,
    sshHost.runtimeHostId,
    envWorkspaces
  )
  let mergedWorkspaces = baseWorkspaces

  if (directMatch) {
    // 步骤 1：优先用本机桌面 Host API 真正切到远端工作区并打开文件
    const desktopAttempt = await tryOpenRemoteInDesktopWindow({
      orca: deps.orca,
      sshHost,
      targetWorktreePath: directMatch.workspacePath,
      realPath,
      relPath: directMatch.relativePath,
      initialWorkspaces: options.desktopWorkspaces,
      retryCount: 0,
      retryDelayMs: 0,
      isStale
    })
    mergedWorkspaces = mergeWorkspaceLists(mergedWorkspaces, desktopAttempt.desktopWorkspaces)
    if (desktopAttempt.stale || isStale?.()) {
      return { opened: false, bridged: false, stale: true, workspaces: mergedWorkspaces }
    }
    if (desktopAttempt.opened) {
      return {
        opened: true,
        bridged: false,
        workspaces: mergedWorkspaces
      }
    }

    return {
      opened: false,
      bridged: false,
      fallbackInline: true,
      reason: desktopAttempt.errorMessage || REMOTE_DESKTOP_SWITCH_FALLBACK_HINT(),
      workspaces: mergedWorkspaces
    }
  }

  if (!envName) {
    return { opened: false, fallbackInline: true, reason: REMOTE_HOST_NOT_CONNECTED_HINT(), workspaces: mergedWorkspaces }
  }

  if (!options.autoBridgeEnabled) {
    return {
      opened: false,
      fallbackInline: true,
      reason: t('bridgeDisabled'),
      workspaces: mergedWorkspaces
    }
  }

  const safe = resolveSafeRemoteBridgeDir({
    realPath,
    mountedRootRealPath: realRes.mountedRootRealPath,
    symlinkRootDir: realRes.symlinkRootDir,
    remoteHomeDir: realRes.homeDir,
    remoteHomeRealPath: realRes.homeRealPath
  })
  if (!safe.ok) {
    return {
      opened: false,
      fallbackInline: true,
      reason: safe.reason,
      workspaces: mergedWorkspaces
    }
  }

  const bridgeDir = safe.dir
  const relPath = path.posix.relative(bridgeDir, realPath)
  if (!relPath || relPath.startsWith('..') || path.posix.isAbsolute(relPath)) {
    return {
      opened: false,
      fallbackInline: true,
      reason: UNSAFE_REMOTE_BRIDGE_HINT(),
      workspaces: mergedWorkspaces
    }
  }

  const orcaBin = deps.locateOrcaBin ? deps.locateOrcaBin() : locateOrcaBinary({ platform: deps.platform })

  const runCli =
    deps.execOrca ??
    ((bin: string, args: string[], execOpts?: { timeout?: number }) =>
      execOrcaCli(bin, args, { platform: deps.platform, timeout: execOpts?.timeout ?? 15_000 }))

  if (!orcaBin) {
    return {
      opened: false,
      fallbackInline: true,
      reason: t('remoteCliMissing'),
      workspaces: mergedWorkspaces
    }
  }

  // 1. 远端注册文件夹工作区
  let repoId: string | null = null
  try {
    const addRes = await runCli(orcaBin, [
      'repo',
      'add',
      '--environment',
      envName,
      '--path',
      bridgeDir,
      '--kind',
      'folder',
      '--json'
    ])
    repoId = extractRepoId(parseJsonSafe(addRes.stdout))
  } catch (err) {
    return {
      opened: false,
      fallbackInline: true,
      reason: t('bridgeRemoteFailed', extractOrcaCliErrorMessage(err, t('remoteRegisterFailed'))),
      workspaces: mergedWorkspaces
    }
  }

  // 2. 立刻在远端隐藏，绝不污染左侧栏项目列表
  const hideSelector = repoId ? `id:${repoId}` : `path:${bridgeDir}`
  try {
    await runCli(orcaBin, [
      'repo',
      'hide',
      '--environment',
      envName,
      '--repo',
      hideSelector,
      '--json'
    ])
  } catch {
    // 隐藏回退失败不阻断原生打开
  }

  // 3. 记录新桥接的远端工作区（避免后续点击重复 repo add）
  const worktreeId = repoId ? `${repoId}::${bridgeDir}` : ''
  if (worktreeId) {
    mergedWorkspaces = mergeWorkspaceLists(mergedWorkspaces, [
      {
        id: worktreeId,
        remoteWorktreeId: worktreeId,
        path: bridgeDir,
        hostId: options.sshHostId,
        envName,
        name: path.posix.basename(bridgeDir) || bridgeDir,
        branch: null,
        kind: 'folder'
      }
    ])
  }

  // 4. 步骤 1（驱动本机桌面窗口）：刚桥接新目录时最多短重试 3 次每次 250ms 等待桌面端同步
  if (isStale?.()) {
    return { opened: false, bridged: true, bridgeDir, stale: true, workspaces: mergedWorkspaces }
  }
  const desktopAttempt = await tryOpenRemoteInDesktopWindow({
    orca: deps.orca,
    sshHost,
    targetWorktreePath: bridgeDir,
    realPath,
    relPath,
    retryCount: deps.desktopRetryCount ?? DEFAULT_REMOTE_DESKTOP_RETRY_COUNT,
    retryDelayMs: deps.desktopRetryDelayMs ?? DEFAULT_REMOTE_DESKTOP_RETRY_DELAY_MS,
    isStale
  })
  mergedWorkspaces = mergeWorkspaceLists(mergedWorkspaces, desktopAttempt.desktopWorkspaces)
  if (desktopAttempt.stale || isStale?.()) {
    return { opened: false, bridged: true, bridgeDir, stale: true, workspaces: mergedWorkspaces }
  }
  if (desktopAttempt.opened) {
    return {
      opened: true,
      bridged: true,
      bridgeDir,
      workspaces: mergedWorkspaces
    }
  }

  return {
    opened: false,
    bridged: true,
    bridgeDir,
    fallbackInline: true,
    reason: desktopAttempt.errorMessage || REMOTE_DESKTOP_SWITCH_FALLBACK_HINT(),
    workspaces: mergedWorkspaces
  }
}
