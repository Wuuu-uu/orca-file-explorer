// 前后端通信协议与共享数据类型定义，供 src/worker.ts 与 src/panel.ts 共同使用（严禁引入 Node 内置模块）。

import type { LanguageSetting, Locale } from './i18n.ts'
import type { TableSummary } from './tabular.ts'

export type ThemeVariant = 'dark' | 'light'

export const LOCAL_HOST_ID = 'local'

export function isRemoteHostId(hostId?: string | null): boolean {
  return typeof hostId === 'string' && hostId.startsWith('ssh:')
}

export function isRuntimeHostId(hostId?: string | null): boolean {
  return typeof hostId === 'string' && hostId.startsWith('runtime:')
}

export function normalizeHostId(hostId?: string | null): string {
  if (typeof hostId === 'string' && hostId.trim()) {
    return hostId.trim()
  }
  return LOCAL_HOST_ID
}

/** 唯一节点/根目录标识：本地直接为 path（向后兼容旧 storage），SSH 远端为 `${hostId}::${path}` 防止不同机器同路径冲突。 */
export function makeNodeKey(hostId: string | null | undefined, targetPath: string): string {
  const effectiveHost = normalizeHostId(hostId)
  if (!isRemoteHostId(effectiveHost)) {
    return targetPath
  }
  return `${effectiveHost}::${targetPath}`
}

export const makeRootKey = makeNodeKey

/** 跨平台解析父目录（SSH 一律按 POSIX `/` 处理；本地兼容 `/` 与 Windows `\`）。 */
export function getParentPath(targetPath: string, hostId?: string | null): string | null {
  if (!targetPath) return null
  if (isRemoteHostId(hostId)) {
    const clean = targetPath.length > 1 ? targetPath.replace(/\/+$/, '') : targetPath
    const idx = clean.lastIndexOf('/')
    if (idx < 0) return null
    if (idx === 0) return clean === '/' ? null : '/'
    return clean.slice(0, idx)
  }
  const clean =
    targetPath.length > 1 && !/^[a-zA-Z]:[\\/]$/.test(targetPath)
      ? targetPath.replace(/[\\/]+$/, '')
      : targetPath
  const slashIdx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  if (slashIdx < 0) return null
  if (slashIdx === 0) return clean === '/' ? null : '/'
  if (/^[a-zA-Z]:$/.test(clean.slice(0, slashIdx))) {
    return `${clean.slice(0, slashIdx + 1)}`
  }
  return clean.slice(0, slashIdx)
}

/** 判断 childPath 是否位于 parentPath 之下（含相等）；严格区分本地与 SSH POSIX 路径。 */
export function isDescendantPath(childPath: string, parentPath: string, hostId?: string | null): boolean {
  if (!childPath || !parentPath) return false
  if (childPath === parentPath) return true
  if (isRemoteHostId(hostId)) {
    const cleanParent = parentPath.length > 1 ? parentPath.replace(/\/+$/, '') : parentPath
    if (cleanParent === '/') return childPath.startsWith('/')
    return childPath.startsWith(`${cleanParent}/`)
  }
  const sep = parentPath.includes('\\') && !parentPath.includes('/') ? '\\' : '/'
  const cleanParent =
    parentPath.length > 1 && !/^[a-zA-Z]:[\\/]$/.test(parentPath)
      ? parentPath.replace(/[\\/]+$/, '')
      : parentPath
  if (cleanParent === '/' || /^[a-zA-Z]:[\\/]$/.test(cleanParent)) {
    return childPath.startsWith(cleanParent)
  }
  return childPath.startsWith(`${cleanParent}${sep}`) || childPath.startsWith(`${cleanParent}/`)
}

export const DEFAULT_GRACE_MINUTES = 15
export const MAX_GRACE_MINUTES = 1440

export function validGraceMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_GRACE_MINUTES
}

export interface ExplorerSettings {
  language: LanguageSetting
  tempProjectGraceMinutes: number
  locale: Locale
  showHiddenFiles: boolean
  excludePatterns: string
  iconThemePlugin: string
  autoBridgeLocalFolders: boolean
}

export interface SshHostInfo {
  id: string
  hostId: string
  name: string
  selector: string
  connected: boolean
  envId?: string
  envName?: string
  runtimeHostId?: string
}

export interface MountedRoot {
  rootKey: string
  hostId: string
  hostLabel?: string
  sshTarget?: string
  path: string
  name: string
  pinned: boolean
  exists: boolean
  workspaceId: string | null
  iconKey: string
  expandedIconKey: string
}

export interface TreeEntry {
  name: string
  path: string
  hostId: string
  rootKey: string
  isDir: boolean
  isSymlink: boolean
  size: number
  mtimeMs: number
  iconKey: string
  expandedIconKey?: string
  workspaceId: string | null
  relativeToWorkspace: string | null
}

export interface DirectoryListing {
  path: string
  hostId: string
  rootKey: string
  entries: TreeEntry[]
  truncated: boolean
  totalCount: number
  offset?: number
  nextOffset?: number
  hasMore?: boolean
  error?: string
}

export interface SearchMatch {
  name: string
  path: string
  hostId: string
  rootKey: string
  hostLabel?: string
  relativePath: string
  rootPath: string
  isDir: boolean
  size: number
  mtimeMs: number
  iconKey: string
  workspaceId: string | null
  relativeToWorkspace: string | null
}

export interface SearchResult {
  matches: SearchMatch[]
  truncated: boolean
}

export interface OrcaProjectOption {
  id: string
  name: string
  path: string
  rootKey: string
  hostId: string
  hostLabel?: string
  sshTarget?: string
  kind: 'workspace' | 'project'
  subKind: string
  branch: string | null
  mounted: boolean
  exists: boolean
}

export interface IconThemeMeta {
  available: boolean
  pluginId: string | null
  name: string | null
}

export interface ExplorerInitState {
  roots: MountedRoot[]
  expandedPaths: string[]
  settings: ExplorerSettings
  iconTheme: IconThemeMeta
  quickLookPath: string | null
  platform: string
  sshHosts: SshHostInfo[]
}

export type PreviewKind = 'image' | 'markdown' | 'code' | 'pdf' | 'html' | 'binary'

export interface PreviewPayload {
  kind: PreviewKind
  path: string
  hostId: string
  hostLabel?: string
  sshTarget?: string
  name: string
  size: number
  mtimeMs: number
  iconKey: string
  workspaceId: string | null
  relativeToWorkspace: string | null
  mimeType?: string
  dataUri?: string
  scaledPreview?: boolean
  tableSummary?: TableSummary
  text?: string
  language?: string
  truncated?: boolean
  tooLarge?: boolean
  tooLargeReason?: string
  pdfThumbAvailable?: boolean
  error?: string
}

export interface QuickLookResult {
  activePath: string | null
  action: 'opened' | 'closed' | 'switched' | 'unsupported' | 'cancelled' | 'error'
  error?: string
}

/** 递归移除对象中值为 undefined 的属性键，保留 null / false / 0 / ""，确保进出 IPC 满足 Orca 严格 JsonValue 校验。 */
export function stripUndefinedDeep<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : stripUndefinedDeep(item))) as unknown as T
  }
  const cleaned: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (val !== undefined) {
      cleaned[key] = stripUndefinedDeep(val)
    }
  }
  return cleaned as T
}

declare module 'orca' {
  interface PluginRequests {
    'explorer.init': {
      input: { variant: ThemeVariant; refresh?: boolean; systemLocale?: string }
      output: ExplorerInitState
    }
    'explorer.bootstrap': PluginRequests['explorer.init']
    'explorer.nav.back': {
      input: Record<string, never> | undefined
      output: { ok: boolean; error?: string }
    }
    'explorer.roots.pick': {
      input: { variant: ThemeVariant }
      output: { cancelled: boolean; added?: MountedRoot; roots: MountedRoot[]; error?: string }
    }
    'explorer.roots.addPath': {
      input: {
        rawPath: string
        variant: ThemeVariant
        hostId?: string
        hostLabel?: string
        sshTarget?: string
      }
      output: { ok: boolean; added?: MountedRoot; roots: MountedRoot[]; error?: string }
    }
    'explorer.roots.remove': {
      input: { path?: string; rootKey?: string }
      output: { roots: MountedRoot[] }
    }
    'explorer.roots.reorder': {
      input: { path?: string; rootKey?: string; action: 'up' | 'down' | 'pin' | 'unpin' }
      output: { roots: MountedRoot[] }
    }
    'explorer.roots.listOrcaProjects': {
      input: Record<string, never> | undefined
      output: { items: OrcaProjectOption[]; sshHosts: SshHostInfo[] }
    }
    'explorer.expanded.save': {
      input: { expandedPaths: string[] }
      output: { ok: true }
    }
    'explorer.settings.get': {
      input: Record<string, never> | undefined
      output: { settings: ExplorerSettings }
    }
    'explorer.settings.update': {
      input: { language?: LanguageSetting; tempProjectGraceMinutes?: number; showHiddenFiles?: boolean; autoBridgeLocalFolders?: boolean }
      output: { settings: ExplorerSettings }
    }
    'explorer.dir.list': {
      input: {
        refresh?: boolean
        path: string
        variant: ThemeVariant
        showHidden?: boolean
        limit?: number
        offset?: number
        hostId?: string
        rootKey?: string
        sshTarget?: string
      }
      output: DirectoryListing
    }
    'explorer.search': {
      input: { query: string; variant: ThemeVariant; showHidden?: boolean; limit?: number }
      output: SearchResult
    }
    'explorer.icons.batch': {
      input: { keys: string[]; variant: ThemeVariant }
      output: { icons: Record<string, string> }
    }
    'explorer.preview': {
      input: {
        path: string
        variant: ThemeVariant
        hostId?: string
        sshTarget?: string
        hostLabel?: string
      }
      output: PreviewPayload
    }
    'explorer.quicklook.toggle': {
      input: {
        path: string
        hostId?: string
        sshTarget?: string
        size?: number
        mtimeMs?: number
      }
      output: QuickLookResult
    }
    'explorer.quicklook.close': {
      input: Record<string, never> | undefined
      output: { closed: boolean }
    }
    'explorer.open.orca': {
      input: { path: string; hostId?: string; rootKey?: string; sshTarget?: string }
      output: { opened: boolean; bridged?: boolean; fallbackInline?: boolean; stale?: boolean; reason?: string }
    }
    'explorer.open.system': {
      input: { path: string }
      output: { ok: boolean; error?: string }
    }
    'explorer.reveal.finder': {
      input: { path: string }
      output: { ok: boolean; error?: string }
    }
    'explorer.fs.create': {
      input: { parentDir: string; name: string; isDir: boolean; variant: ThemeVariant; rootKey?: string }
      output: { ok: boolean; entry?: TreeEntry; error?: string }
    }
    'explorer.fs.rename': {
      input: { targetPath: string; newName: string; variant: ThemeVariant; rootKey?: string }
      output: { ok: boolean; entry?: TreeEntry; oldPath: string; error?: string }
    }
    'explorer.fs.trash': {
      input: { targetPath: string }
      output: { ok: boolean; error?: string }
    }
  }

  interface PluginPanelEvents {
    'explorer.remote.saved': { alias: string; path: string; realPath: string }
    'explorer.workspaces.updated': { changed: true }
    'explorer.settings.changed': { settings: ExplorerSettings }
    'explorer.quicklook.changed': { activePath: string | null }
  }
}
