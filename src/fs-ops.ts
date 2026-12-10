import { t, withDetail } from './i18n.ts'
// 文件系统安全读写、本地与 SSH 工作区路径匹配、搜索、跨平台废纸篓移动与多格式预览数据生成。
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { tableParser } from './tabular.ts'
import { buildMarkdownLink } from './markdown.ts'
import { IconThemeResolver, sanitizeSvgToDataUri } from './icon-theme.ts'
import {
  LOCAL_HOST_ID,
  isRemoteHostId,
  type DirectoryListing,
  type PreviewPayload,
  type SearchMatch,
  type SearchResult,
  type ThemeVariant,
  type TreeEntry
} from './protocol.ts'

const execFileAsync = promisify(execFile)

export const DEFAULT_EXCLUDE_PATTERNS =
  '.git,node_modules,__pycache__,.DS_Store,.venv,dist,build,.next,.cache'

export const DEFAULT_DIR_LIMIT = 400
export const MAX_DIR_PAGE_LIMIT = 1000
/** 单次 explorer.dir.list 响应估算字节上限（远低于 Orca 1 MiB 硬限）。 */
export const MAX_DIR_RESPONSE_BYTES = 512 * 1024
const DEFAULT_SEARCH_LIMIT = 150
const MAX_SEARCH_NODES = 8000
export const MAX_TEXT_PREVIEW_BYTES = 256 * 1024
export const MAX_TABLE_READ_BYTES = 2 * 1024 * 1024

export function tableExcerpt(bytes: Buffer, size: number, language: string) {
  const truncated = size > MAX_TEXT_PREVIEW_BYTES
  const partial = size > bytes.length
  const text = bytes.subarray(0, MAX_TEXT_PREVIEW_BYTES).toString('utf8')
  if (!truncated) return { text, truncated }
  const { parser, summary } = tableParser(language)
  parser.write(bytes.toString('utf8'))
  if (!partial) parser.end()
  return { text, truncated, tableSummary: { ...summary(), ...(partial && { partial: true }) } }
}
export const MAX_IMAGE_SOURCE_BYTES = 12 * 1024 * 1024
/** Orca panels.handle 单次响应上限 1 MiB，base64 膨胀约 1.33 倍，原始图限 640 KiB。 */
export const MAX_INLINE_IMAGE_BYTES = 640 * 1024

/** 多档自适应 JPEG 缩略梯队：命中 ≤ 640 KiB 即立刻返回，确保 900 KB+ 大图清晰可看。 */
export const IMAGE_SCALE_PROFILES = [
  { maxEdge: 1600, quality: 80 },
  { maxEdge: 1280, quality: 72 },
  { maxEdge: 960, quality: 62 },
  { maxEdge: 720, quality: 50 }
] as const

export interface WorkspaceInfo {
  id: string
  path: string
  hostId: string | null
  /** 若该工作区来自本机桌面端 workspace.list，记录桌面端用于 workspace.open / editor.open 的 ID。 */
  desktopWorkspaceId?: string
  projectId?: string
  /** 本机桌面端 workspace.list 返回的原始 hostId（如 local、null、ssh:...、runtime:<envId>）。 */
  rawHostId?: string | null
  /** 若该工作区来自远端 orcad（--environment worktree list / repo add），记录远端 worktree ID。 */
  remoteWorktreeId?: string
  envName?: string
  name?: string
  branch?: string | null
  kind?: string
}

/** 向后兼容 v0.1.x 类型别名。 */
export type LocalWorkspaceInfo = WorkspaceInfo

export const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif'
}

export const MARKDOWN_EXTS = new Set(['.md', '.mdx', '.markdown'])
export const HTML_EXTS = new Set(['.html', '.htm'])
export const PDF_EXTS = new Set(['.pdf'])

export const CODE_LANG_BY_EXT: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.jsonl': 'jsonl',
  '.ndjson': 'jsonl',
  '.jsonc': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.xml': 'xml',
  '.css': 'css',
  '.scss': 'css',
  '.less': 'css',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.cc': 'cpp',
  '.java': 'java',
  '.kt': 'kotlin',
  '.swift': 'swift',
  '.rb': 'ruby',
  '.php': 'php',
  '.sh': 'bash',
  '.sbatch': 'bash',
  '.zsh': 'bash',
  '.bash': 'bash',
  '.sql': 'sql',
  '.tex': 'tex',
  '.bib': 'tex',
  '.csv': 'csv',
  '.tsv': 'tsv',
  '.txt': 'text',
  '.log': 'log',
  '.out': 'log',
  '.err': 'log',
  '.ini': 'ini',
  '.cfg': 'ini',
  '.conf': 'ini',
  '.env': 'ini',
  '.gitignore': 'text',
  '.gitattributes': 'text',
  '.editorconfig': 'ini',
  '.dockerfile': 'bash',
  '.vue': 'html',
  '.svelte': 'html',
  '.graphql': 'graphql',
  '.proto': 'protobuf',
  '.r': 'r',
  '.lua': 'lua'
}

export const TEXT_EXACT_NAMES = new Set([
  'makefile',
  'dockerfile',
  'containerfile',
  'license',
  'readme',
  'changelog',
  'gemfile',
  'rakefile',
  'procfile',
  'brewfile',
  'justfile',
  '.gitignore',
  '.gitattributes',
  '.env',
  '.npmrc',
  '.nvmrc',
  '.editorconfig'
])

/** 展开路径中的 ~ 并清理首尾空格和引号。 */
export function expandUserPath(rawPath: string): string {
  let trimmed = rawPath.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1).trim()
  }
  if (!trimmed) return ''
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

/** 校验并规范化绝对目录路径。 */
export async function resolveExistingDirectory(
  rawPath: string, source: 'input' | 'picker' = 'input'
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const expanded = source === 'picker' ? rawPath : expandUserPath(rawPath)
  if (!expanded || expanded.includes('\0')) {
    return { ok: false, error: t('enterLocalDir') }
  }
  if (!path.isAbsolute(expanded)) {
    return { ok: false, error: t('localAbsolute') }
  }
  const normalized = path.resolve(expanded)
  try {
    const stat = await fsp.stat(normalized)
    if (!stat.isDirectory()) {
      return { ok: false, error: t('notFolder') }
    }
    return { ok: true, path: normalized }
  } catch {
    return { ok: false, error: t('localMissing') }
  }
}

/** 校验新建或重命名时的单个文件/文件夹名称，严格防御路径穿越。 */
export function validateEntryName(name: string, platform = process.platform): { ok: true; name: string } | { ok: false; error: string } {
  const trimmed = name.trim()
  if (!trimmed) {
    return { ok: false, error: t('emptyName') }
  }
  if (platform === 'win32' && (/[<>:"|?*]/.test(name) || /[. ]$/.test(name) ||
    /^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(trimmed))) {
    return { ok: false, error: t('nameCharacters') }
  }
  if (trimmed === '.' || trimmed === '..') {
    return { ok: false, error: t('dotName') }
  }
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    return { ok: false, error: t('nameCharacters') }
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: t('nameControls') }
  }
  return { ok: true, name: trimmed }
}

/** 安全判断本地 targetPath 是否位于 parentDir 内部（含相等）。 */
export function isPathInside(targetPath: string, parentDir: string): boolean {
  const target = path.resolve(targetPath)
  const parent = path.resolve(parentDir)
  if (target === parent) return true
  const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep
  return target.startsWith(prefix)
}

/**
 * 规范化来自操作系统或远端目录扫描的真实 POSIX 绝对路径：
 * 严禁 `.trim()` 或把 `\` 替换为 `/`，完整保留含反斜杠或尾空格的合法 POSIX 文件名。
 */
export function normalizePosixPath(rawPath: string): string {
  if (!rawPath) return ''
  const norm = path.posix.normalize(rawPath)
  if (norm.length > 1 && norm.endsWith('/')) {
    return norm.slice(0, -1)
  }
  return norm
}

/**
 * 规范化用户手工输入的远端 POSIX 路径（允许首尾空白、外层引号与 Windows 误输反斜杠容错）。
 * 仅用于用户输入入口，严禁用于 `readdir`/`scandir` 返回的真实文件名。
 */
export function normalizeUserPosixInput(rawPath: string): string {
  let cleaned = rawPath.trim()
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim()
  }
  if (!cleaned) return ''
  const slashNorm = cleaned.replace(/\\+/g, '/')
  if (slashNorm === '~' || slashNorm.startsWith('~/')) {
    return slashNorm.length > 2 ? slashNorm.replace(/\/+$/, '') : slashNorm
  }
  return normalizePosixPath(slashNorm)
}

/** 判断远端 POSIX targetPath 是否位于 parentDir 内部（含相等）。 */
export function isPosixPathInside(targetPath: string, parentDir: string): boolean {
  const target = normalizePosixPath(targetPath)
  const parent = normalizePosixPath(parentDir)
  if (!target || !parent) return false
  if (target === parent) return true
  if (parent === '/') return target.startsWith('/')
  return target.startsWith(`${parent}/`)
}

/** 计算给定路径所属的最深本地 Orca 工作区及其相对路径。 */
export function matchLocalWorkspace(
  targetPath: string,
  workspaces: readonly WorkspaceInfo[]
): { workspaceId: string; relativePath: string } | null {
  const resolvedTarget = path.resolve(targetPath)
  let best: { id: string; root: string } | null = null

  for (const ws of workspaces) {
    if (ws.hostId !== null && ws.hostId !== LOCAL_HOST_ID) continue
    if (!ws.path) continue
    const wsRoot = path.resolve(ws.path)
    if (!isPathInside(resolvedTarget, wsRoot)) continue
    if (!best || wsRoot.length > best.root.length) {
      best = { id: ws.id, root: wsRoot }
    }
  }

  if (!best) return null
  const rel = path.relative(best.root, resolvedTarget).split(path.sep).join('/')
  return { workspaceId: best.id, relativePath: rel }
}

/** 计算给定 hostId + 路径所属的最深 Orca 工作区（本地走本机路径规则，SSH 一律走 POSIX 规则）。 */
export function matchWorkspaceForHost(
  targetPath: string,
  hostId: string | null | undefined,
  workspaces: readonly WorkspaceInfo[]
): { workspaceId: string; relativePath: string } | null {
  if (!isRemoteHostId(hostId)) {
    return matchLocalWorkspace(targetPath, workspaces)
  }

  const normTarget = normalizePosixPath(targetPath)
  if (!normTarget.startsWith('/')) return null
  let best: { id: string; root: string } | null = null

  for (const ws of workspaces) {
    if (ws.hostId !== hostId) continue
    if (!ws.path) continue
    const wsRoot = normalizePosixPath(ws.path)
    if (!wsRoot.startsWith('/')) continue
    if (!isPosixPathInside(normTarget, wsRoot)) continue
    if (!best || wsRoot.length > best.root.length) {
      best = { id: ws.id, root: wsRoot }
    }
  }

  if (!best) return null
  const rel = path.posix.relative(best.root, normTarget)
  return { workspaceId: best.id, relativePath: rel }
}

/** 解析逗号分隔的排除模式。 */
export function parseExcludePatterns(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, 'i')
}

export function isNameExcluded(name: string, patterns: readonly string[]): boolean {
  const lower = name.toLowerCase()
  for (const pat of patterns) {
    if (pat.includes('*') || pat.includes('?')) {
      if (wildcardToRegex(pat).test(name)) return true
    } else if (lower === pat.toLowerCase()) {
      return true
    }
  }
  return false
}

const zhCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

export function compareTreeEntries(a: { name: string; isDir: boolean }, b: { name: string; isDir: boolean }): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
  return zhCollator.compare(a.name, b.name)
}

export function buildTreeEntry(
  fullPath: string,
  name: string,
  isDir: boolean,
  isSymlink: boolean,
  size: number,
  mtimeMs: number,
  iconResolver: IconThemeResolver,
  variant: ThemeVariant,
  workspaces: readonly WorkspaceInfo[],
  options: { hostId?: string; rootKey?: string } = {}
): TreeEntry {
  const hostId = options.hostId ?? LOCAL_HOST_ID
  const rootKey = options.rootKey ?? fullPath
  const matched = matchWorkspaceForHost(fullPath, hostId, workspaces)
  const iconKey = isDir
    ? iconResolver.resolveFolderIconKey(name, false, variant)
    : iconResolver.resolveFileIconKey(name, variant)

  const entry: TreeEntry = {
    name,
    path: fullPath,
    hostId,
    rootKey,
    isDir,
    isSymlink,
    size,
    mtimeMs,
    iconKey,
    workspaceId: matched?.workspaceId ?? null,
    relativeToWorkspace: matched?.relativePath ?? null
  }
  if (isDir) {
    entry.expandedIconKey = iconResolver.resolveFolderIconKey(name, true, variant)
  }
  return entry
}

/** 按每批数量上限与估算 JSON 响应字节上限（≤ 512 KiB）裁切当前目录页，返回真实分页元数据。 */
export function applyDirectoryByteBudget(
  entries: readonly TreeEntry[],
  options: {
    baseOffset: number
    totalCount: number
    limit: number
    maxResponseBytes?: number
  }
): {
  entries: TreeEntry[]
  offset: number
  nextOffset: number
  hasMore: boolean
  truncated: boolean
  totalCount: number
} {
  const offset = Math.max(0, Math.floor(options.baseOffset))
  const limit = Math.max(1, Math.min(Math.floor(options.limit), MAX_DIR_PAGE_LIMIT))
  const maxBytes = Math.max(4096, options.maxResponseBytes ?? MAX_DIR_RESPONSE_BYTES)
  let usedBytes = 2048
  const page: TreeEntry[] = []

  for (let i = 0; i < entries.length && page.length < limit; i++) {
    const entry = entries[i]
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 2
    if (page.length > 0 && usedBytes + entryBytes > maxBytes) {
      break
    }
    page.push(entry)
    usedBytes += entryBytes
  }

  const totalCount = Math.max(options.totalCount, offset + entries.length)
  const nextOffset = offset + page.length
  const hasMore = nextOffset < totalCount
  return {
    entries: page,
    offset,
    nextOffset,
    hasMore,
    truncated: hasMore,
    totalCount
  }
}

export async function listDirectory(
  dirPath: string,
  options: {
    variant: ThemeVariant
    showHidden: boolean
    excludePatterns: readonly string[]
    limit?: number
    offset?: number
    maxResponseBytes?: number
    rootKey?: string
    iconResolver: IconThemeResolver
    workspaces: readonly WorkspaceInfo[]
  }
): Promise<DirectoryListing> {
  const resolved = path.resolve(dirPath)
  const rootKey = options.rootKey ?? resolved
  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? DEFAULT_DIR_LIMIT), MAX_DIR_PAGE_LIMIT))
  const offset = Math.max(0, Math.floor(options.offset ?? 0))

  let dirents: fs.Dirent[]
  try {
    dirents = await fsp.readdir(resolved, { withFileTypes: true })
  } catch (err) {
    return {
      path: resolved,
      hostId: LOCAL_HOST_ID,
      rootKey,
      entries: [],
      truncated: false,
      totalCount: 0,
      offset,
      nextOffset: offset,
      hasMore: false,
      error: withDetail('directoryUnreadable', err)
    }
  }

  const filtered = dirents.filter((d) => {
    if (!options.showHidden && d.name.startsWith('.')) return false
    if (isNameExcluded(d.name, options.excludePatterns)) return false
    return true
  })

  // 先做轻量排序（仅对软链接解析目标类型），再按 offset 切片后执行完整 stat 与字节预算控制
  const sortable: Array<{ dirent: fs.Dirent; name: string; isDir: boolean; isSymlink: boolean }> = []
  for (const dirent of filtered) {
    const isSymlink = dirent.isSymbolicLink()
    let isDir = dirent.isDirectory()
    if (isSymlink) {
      try {
        isDir = (await fsp.stat(path.join(resolved, dirent.name))).isDirectory()
      } catch {
        isDir = false
      }
    }
    sortable.push({ dirent, name: dirent.name, isDir, isSymlink })
  }

  sortable.sort(compareTreeEntries)
  const totalCount = sortable.length
  const windowSlice = sortable.slice(offset, offset + limit)
  const maxBytes = Math.max(4096, options.maxResponseBytes ?? MAX_DIR_RESPONSE_BYTES)
  let usedBytes = 2048
  const pageEntries: TreeEntry[] = []

  for (const item of windowSlice) {
    const full = path.join(resolved, item.name)
    let isDir = item.isDir
    let size = 0
    let mtimeMs = 0

    try {
      const lstat = await fsp.lstat(full)
      size = lstat.size
      mtimeMs = lstat.mtimeMs
      if (item.isSymlink) {
        try {
          const targetStat = await fsp.stat(full)
          isDir = targetStat.isDirectory()
          size = targetStat.size
          mtimeMs = targetStat.mtimeMs
        } catch {
          isDir = false
        }
      }
    } catch {
      // 无法 stat 的条目保持默认值
    }

    const entry = buildTreeEntry(
      full,
      item.name,
      isDir,
      item.isSymlink,
      size,
      mtimeMs,
      options.iconResolver,
      options.variant,
      options.workspaces,
      { hostId: LOCAL_HOST_ID, rootKey }
    )
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 2
    if (pageEntries.length > 0 && usedBytes + entryBytes > maxBytes) {
      break
    }
    pageEntries.push(entry)
    usedBytes += entryBytes
  }

  const nextOffset = offset + pageEntries.length
  const hasMore = nextOffset < totalCount
  return {
    path: resolved,
    hostId: LOCAL_HOST_ID,
    rootKey,
    entries: pageEntries,
    truncated: hasMore,
    totalCount,
    offset,
    nextOffset,
    hasMore
  }
}

export async function searchInRoots(
  rootPaths: readonly string[],
  query: string,
  options: {
    variant: ThemeVariant
    showHidden: boolean
    excludePatterns: readonly string[]
    limit?: number
    iconResolver: IconThemeResolver
    workspaces: readonly WorkspaceInfo[]
  }
): Promise<SearchResult> {
  const q = query.trim().toLowerCase()
  if (!q) return { matches: [], truncated: false }

  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_SEARCH_LIMIT, 300))
  const matches: SearchMatch[] = []
  let visitedNodes = 0
  let truncated = false
  const visitedRealDirs = new Set<string>()

  const queue: Array<{ dir: string; root: string }> = []
  for (const r of rootPaths) {
    const resolved = path.resolve(r)
    try {
      const real = await fsp.realpath(resolved)
      if (!visitedRealDirs.has(real)) {
        visitedRealDirs.add(real)
        queue.push({ dir: resolved, root: resolved })
      }
    } catch {
      // 根目录不存在则跳过
    }
  }

  while (queue.length > 0) {
    if (visitedNodes >= MAX_SEARCH_NODES || matches.length >= limit) {
      truncated = true
      break
    }

    const current = queue.shift()!
    let dirents: fs.Dirent[]
    try {
      dirents = await fsp.readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const d of dirents) {
      if (visitedNodes >= MAX_SEARCH_NODES || matches.length >= limit) {
        truncated = true
        break
      }
      if (!options.showHidden && d.name.startsWith('.')) continue
      if (isNameExcluded(d.name, options.excludePatterns)) continue
      visitedNodes++

      const full = path.join(current.dir, d.name)
      const isDir = d.isDirectory()
      const rel = path.relative(current.root, full).split(path.sep).join('/')

      if (d.name.toLowerCase().includes(q) || rel.toLowerCase().includes(q)) {
        let size = 0
        let mtimeMs = 0
        try {
          const st = await fsp.stat(full)
          size = st.size
          mtimeMs = st.mtimeMs
        } catch {
          // ignore
        }
        const wsMatch = matchLocalWorkspace(full, options.workspaces)
        matches.push({
          name: d.name,
          path: full,
          hostId: LOCAL_HOST_ID,
          rootKey: current.root,
          relativePath: rel,
          rootPath: current.root,
          isDir,
          size,
          mtimeMs,
          iconKey: isDir
            ? options.iconResolver.resolveFolderIconKey(d.name, false, options.variant)
            : options.iconResolver.resolveFileIconKey(d.name, options.variant),
          workspaceId: wsMatch?.workspaceId ?? null,
          relativeToWorkspace: wsMatch?.relativePath ?? null
        })
      }

      if (isDir && !d.isSymbolicLink()) {
        try {
          const real = await fsp.realpath(full)
          if (!visitedRealDirs.has(real)) {
            visitedRealDirs.add(real)
            queue.push({ dir: full, root: current.root })
          }
        } catch {
          // ignore
        }
      }
    }
  }

  matches.sort((a, b) => {
    const aNameHit = a.name.toLowerCase().includes(q) ? 0 : 1
    const bNameHit = b.name.toLowerCase().includes(q) ? 0 : 1
    if (aNameHit !== bNameHit) return aNameHit - bNameHit
    const aStarts = a.name.toLowerCase().startsWith(q) ? 0 : 1
    const bStarts = b.name.toLowerCase().startsWith(q) ? 0 : 1
    if (aStarts !== bStarts) return aStarts - bStarts
    return compareTreeEntries(a, b)
  })

  return { matches, truncated }
}

export function isMountedParent(parent: string, roots: readonly string[]): boolean {
  if (!path.isAbsolute(parent) || !roots.some(root => isPathInside(parent, root))) return false
  try {
    const actual = fs.realpathSync(parent)
    return roots.some(root => {
      try { return isPathInside(actual, fs.realpathSync(root)) } catch { return false }
    })
  } catch {
    return false
  }
}

/** 在指定父目录内安全新建文件或文件夹。 */
export async function createFsEntry(
  parentDir: string,
  rawName: string,
  isDir: boolean,
  options: {
    variant: ThemeVariant
    iconResolver: IconThemeResolver
    workspaces: readonly WorkspaceInfo[]
    rootKey?: string
    mountedRoots?: readonly string[]
  }
): Promise<{ ok: boolean; entry?: TreeEntry; error?: string }> {
  const validName = validateEntryName(rawName)
  if (!validName.ok) return { ok: false, error: validName.error }

  const resolvedParent = path.resolve(parentDir)
  if (options.mountedRoots && !isMountedParent(parentDir, options.mountedRoots)) return { ok: false, error: t('outsideMount') }
  const target = path.resolve(resolvedParent, validName.name)
  if (!isPathInside(target, resolvedParent) || target === resolvedParent) {
    return { ok: false, error: t('outsideFolder') }
  }

  try {
    await fsp.lstat(target)
    return { ok: false, error: t('nameExists', validName.name) }
  } catch {
    // 目标不存在，可以继续创建
  }

  try {
    if (isDir) {
      await fsp.mkdir(target)
    } else {
      await fsp.writeFile(target, '', { encoding: 'utf8', flag: 'wx' })
    }
    const stat = await fsp.lstat(target)
    return {
      ok: true,
      entry: buildTreeEntry(
        target,
        validName.name,
        isDir,
        false,
        stat.size,
        stat.mtimeMs,
        options.iconResolver,
        options.variant,
        options.workspaces,
        { hostId: LOCAL_HOST_ID, rootKey: options.rootKey ?? resolvedParent }
      )
    }
  } catch (err) {
    return { ok: false, error: withDetail('createFailed', err) }
  }
}

export type RenameLstatFn = (p: string) => Promise<{ dev: number | bigint; ino: number | bigint }>

/** 判断两路径的 lstat 元信息是否确凿指向同一个文件系统目录项（相同 dev + 非零 ino）。 */
function isSameInodeEntry(
  oldStat: { dev: number | bigint; ino: number | bigint },
  newStat: { dev: number | bigint; ino: number | bigint }
): boolean {
  const oldIno = typeof oldStat.ino === 'bigint' ? oldStat.ino : BigInt(Math.trunc(oldStat.ino || 0))
  const newIno = typeof newStat.ino === 'bigint' ? newStat.ino : BigInt(Math.trunc(newStat.ino || 0))
  if (oldIno <= 0n || newIno <= 0n) return false
  const oldDev = typeof oldStat.dev === 'bigint' ? oldStat.dev : BigInt(Math.trunc(oldStat.dev || 0))
  const newDev = typeof newStat.dev === 'bigint' ? newStat.dev : BigInt(Math.trunc(newStat.dev || 0))
  return oldDev === newDev && oldIno === newIno
}

/** 同目录内安全重命名文件或文件夹（通过 dev + ino 防呆，严禁在区分大小写文件系统上静默覆盖同名项）。 */
export async function renameFsEntry(
  targetPath: string,
  rawNewName: string,
  options: {
    variant: ThemeVariant
    iconResolver: IconThemeResolver
    workspaces: readonly WorkspaceInfo[]
    rootKey?: string
    mountedRoots?: readonly string[]
    lstatImpl?: RenameLstatFn
    renameImpl?: (oldPath: string, newPath: string) => Promise<void>
  }
): Promise<{ ok: boolean; entry?: TreeEntry; oldPath: string; error?: string }> {
  const resolvedOld = path.resolve(targetPath)
  const validName = validateEntryName(rawNewName)
  if (!validName.ok) return { ok: false, oldPath: resolvedOld, error: validName.error }

  const parentDir = path.dirname(resolvedOld)
  if (options.mountedRoots && !isMountedParent(parentDir, options.mountedRoots)) {
    return { ok: false, oldPath: resolvedOld, error: t('outsideMount') }
  }
  const resolvedNew = path.resolve(parentDir, validName.name)
  if (!isPathInside(resolvedNew, parentDir) || resolvedNew === parentDir) {
    return { ok: false, oldPath: resolvedOld, error: t('outsideParent') }
  }

  if (resolvedNew === resolvedOld) {
    try {
      const stat = await fsp.lstat(resolvedOld)
      return {
        ok: true,
        oldPath: resolvedOld,
        entry: buildTreeEntry(
          resolvedOld,
          validName.name,
          stat.isDirectory(),
          stat.isSymbolicLink(),
          stat.size,
          stat.mtimeMs,
          options.iconResolver,
          options.variant,
          options.workspaces,
          { hostId: LOCAL_HOST_ID, rootKey: options.rootKey ?? parentDir }
        )
      }
    } catch (err) {
      return { ok: false, oldPath: resolvedOld, error: withDetail('targetMissing', err) }
    }
  }

  const lstatId: RenameLstatFn =
    options.lstatImpl ?? ((p: string) => fsp.lstat(p, { bigint: true }))

  let oldIdStat: { dev: number | bigint; ino: number | bigint }
  try {
    oldIdStat = await lstatId(resolvedOld)
  } catch (err) {
    return { ok: false, oldPath: resolvedOld, error: withDetail('targetMissing', err) }
  }

  // 无论是否仅大小写不同，都先检查目标是否存在；只有 dev + ino 确认指向同一文件/目录时才放行纯大小写重命名
  const isCaseOnlyRename = resolvedOld.toLowerCase() === resolvedNew.toLowerCase()
  let targetExists = false
  let newIdStat: { dev: number | bigint; ino: number | bigint } | null = null
  try {
    newIdStat = await lstatId(resolvedNew)
    targetExists = true
  } catch (err) {
    const code = (err as { code?: string })?.code
    if (code && code !== 'ENOENT') {
      return { ok: false, oldPath: resolvedOld, error: withDetail('targetCheckFailed', err) }
    }
  }

  if (targetExists) {
    const sameFile = isCaseOnlyRename && newIdStat !== null && isSameInodeEntry(oldIdStat, newIdStat)
    if (!sameFile) {
      return { ok: false, oldPath: resolvedOld, error: t('nameExists', validName.name) }
    }
  }

  try {
    const doRename = options.renameImpl ?? ((a: string, b: string) => fsp.rename(a, b))
    await doRename(resolvedOld, resolvedNew)
    const stat = await fsp.lstat(resolvedNew)
    return {
      ok: true,
      oldPath: resolvedOld,
      entry: buildTreeEntry(
        resolvedNew,
        validName.name,
        stat.isDirectory(),
        stat.isSymbolicLink(),
        stat.size,
        stat.mtimeMs,
        options.iconResolver,
        options.variant,
        options.workspaces,
        { hostId: LOCAL_HOST_ID, rootKey: options.rootKey ?? parentDir }
      )
    }
  } catch (err) {
    return { ok: false, oldPath: resolvedOld, error: withDetail('renameFailed', err) }
  }
}

export type TrashExecFileFn = (
  file: string,
  args: string[],
  options?: { timeout?: number; env?: NodeJS.ProcessEnv }
) => Promise<{ stdout: string; stderr: string }>

export function windowsTrashCommand(target: string, env: NodeJS.ProcessEnv) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName Microsoft.VisualBasic',
    '$p = $env:ORCA_FILE_EXPLORER_TRASH_TARGET',
    "if (Test-Path -LiteralPath $p -PathType Container) { " +
      "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin') " +
      "} else { " +
      "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin') }"
  ].join('; ')
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', script],
    env: { ...env, ORCA_FILE_EXPLORER_TRASH_TARGET: target }
  }
}

function formatFreeDesktopDeletionDate(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

function encodeFreeDesktopTrashPath(absPath: string): string {
  return absPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

async function moveToLinuxFreeDesktopTrash(
  resolved: string,
  env: NodeJS.ProcessEnv
): Promise<{ ok: boolean; error?: string }> {
  const dataHome = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')
  const trashBase = path.join(dataHome, 'Trash')
  const filesDir = path.join(trashBase, 'files')
  const infoDir = path.join(trashBase, 'info')

  try {
    await fsp.mkdir(filesDir, { recursive: true })
    await fsp.mkdir(infoDir, { recursive: true })

    const base = path.basename(resolved)
    const ext = path.extname(base)
    const stem = ext ? base.slice(0, -ext.length) : base
    const infoBody = `[Trash Info]\nPath=${encodeFreeDesktopTrashPath(resolved)}\nDeletionDate=${formatFreeDesktopDeletionDate()}\n`

    let chosenName = ''
    let infoPath = ''
    let destPath = ''

    for (let attempt = 0; attempt < 100; attempt++) {
      const candidate = attempt === 0 ? base : `${stem}-${Date.now()}-${attempt}${ext}`
      const candInfo = path.join(infoDir, `${candidate}.trashinfo`)
      const candDest = path.join(filesDir, candidate)
      if (fs.existsSync(candDest)) continue
      try {
        await fsp.writeFile(candInfo, infoBody, { encoding: 'utf8', flag: 'wx' })
        chosenName = candidate
        infoPath = candInfo
        destPath = candDest
        break
      } catch (err) {
        const code = (err as { code?: string })?.code
        if (code === 'EEXIST') continue
        throw err
      }
    }

    if (!chosenName || !infoPath || !destPath) {
      return { ok: false, error: t('trashNameFailed') }
    }

    try {
      await fsp.rename(resolved, destPath)
      return { ok: true }
    } catch (err) {
      await fsp.rm(infoPath, { force: true }).catch(() => {})
      throw err
    }
  } catch (err) {
    return {
      ok: false,
      error: withDetail('linuxTrashFailed', err)
    }
  }
}

/**
 * 跨平台安全移到废纸篓 / 回收站（严禁直接永久删除）：
 * - macOS：优先 Finder AppleScript（argv 传参防注入），回退 ~/.Trash；
 * - Linux：优先 `gio trash -- <path>`，回退 FreeDesktop `$XDG_DATA_HOME/Trash/files` 或 `~/.local/share/Trash/files`；
 * - Windows：PowerShell 从环境变量读取路径，调用 Microsoft.VisualBasic 移入回收站。
 */
export async function moveToTrashSafe(
  targetPath: string,
  options: {
    useFinder?: boolean
    fallbackTrashDir?: string
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    execFileImpl?: TrashExecFileFn
  } = {}
): Promise<{ ok: boolean; error?: string }> {
  if (!targetPath || targetPath.includes('\0')) {
    return { ok: false, error: t('invalidPath') }
  }
  const resolved = path.resolve(targetPath)
  if (resolved === path.parse(resolved).root || /^[a-zA-Z]:[\\/]?$/.test(resolved)) {
    return { ok: false, error: t('rootRemoval') }
  }

  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const execImpl: TrashExecFileFn =
    options.execFileImpl ??
    ((file, args, opts) => execFileAsync(file, args, { ...opts, encoding: 'utf8' }))

  let item: fs.Stats
  try {
    item = await fsp.lstat(resolved)
  } catch {
    return { ok: false, error: t('itemMissing') }
  }

  // 测试环境显式指定 fallbackTrashDir 时直接移入该目录，避免干扰系统废纸篓
  if (!options.fallbackTrashDir) {
    if (platform === 'darwin') {
      const useFinder = options.useFinder ?? true
      if (useFinder && !item.isSymbolicLink()) {
        try {
          await execImpl(
            'osascript',
            [
              '-e',
              'on run argv',
              '-e',
              'tell application "Finder" to delete POSIX file (item 1 of argv)',
              '-e',
              'end run',
              '--',
              resolved
            ],
            { timeout: 15_000 }
          )
          return { ok: true }
        } catch {
          // 若无 Finder 自动化权限，继续回退到 ~/.Trash
        }
      }
    } else if (platform === 'win32') {
      try {
        const command = windowsTrashCommand(resolved, env)
        await execImpl(command.file, command.args, { timeout: 15_000, env: command.env })
        return { ok: true }
      } catch (err) {
        return {
          ok: false,
          error: withDetail('windowsTrashFailed', err)
        }
      }
    } else if (platform === 'linux') {
      try {
        await execImpl('gio', ['trash', '--', resolved], { timeout: 15_000 })
        return { ok: true }
      } catch {
        // 回退到 FreeDesktop Trash 目录
      }
    }
  }

  if (!options.fallbackTrashDir && platform === 'linux') {
    return moveToLinuxFreeDesktopTrash(resolved, env)
  }

  const trashDir = options.fallbackTrashDir ?? path.join(os.homedir(), '.Trash')

  try {
    await fsp.mkdir(trashDir, { recursive: true })
    const base = path.basename(resolved)
    let dest = path.join(trashDir, base)
    if (fs.existsSync(dest)) {
      const ext = path.extname(base)
      const stem = ext ? base.slice(0, -ext.length) : base
      dest = path.join(trashDir, `${stem}-${Date.now()}${ext}`)
    }
    await fsp.rename(resolved, dest)
    return { ok: true }
  } catch (err) {
    return {
      ok: false,
      error: withDetail('trashFailed', err)
    }
  }
}

/** 编码本地绝对路径为标准 file:// Markdown 链接（兼容 macOS/Linux 与 Windows 路径）。 */
export function buildMarkdownFileLink(absPath: string, displayName?: string): string {
  const isWinDrive = /^[a-zA-Z]:[\\/]/.test(absPath)
  const name = displayName ?? (isWinDrive ? path.win32.basename(absPath) : path.basename(absPath))
  return buildMarkdownLink(absPath, name)
}

export function isLikelyTextBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096)
  if (sampleLen === 0) return true
  let suspicious = 0
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i]
    if (b === 0) return false
    if (b < 7 || (b > 14 && b < 32)) suspicious++
  }
  return suspicious / sampleLen < 0.08
}

export type ScaleImageExecFn = (
  file: string,
  args: string[],
  options?: { timeout?: number; signal?: AbortSignal }
) => Promise<{ stdout: string; stderr: string }>

export interface ScaleImageOptions {
  signal?: AbortSignal
  platform?: NodeJS.Platform
  maxBytes?: number
  execFileImpl?: ScaleImageExecFn
}

function isExecNotFound(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: number | string }).code
  return code === 'ENOENT' || code === 127
}

export async function createScaledJpegDataUri(
  absPath: string,
  options: ScaleImageOptions = {}
): Promise<string | null> {
  const platform = options.platform ?? process.platform
  const maxBytes = options.maxBytes ?? MAX_INLINE_IMAGE_BYTES
  const execImpl: ScaleImageExecFn =
    options.execFileImpl ?? ((file, args, opts) => execFileAsync(file, args, { ...opts, encoding: 'utf8' }))

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-file-explorer-img-'))
  try {
    if (platform === 'darwin') {
      for (let i = 0; i < IMAGE_SCALE_PROFILES.length; i++) {
        const profile = IMAGE_SCALE_PROFILES[i]
        const outPath = path.join(tmpDir, `preview-${i}.jpg`)
        await execImpl(
          'sips',
          [
            '-Z',
            String(profile.maxEdge),
            '-s',
            'format',
            'jpeg',
            '-s',
            'formatOptions',
            String(profile.quality),
            absPath,
            '--out',
            outPath
          ],
          { timeout: 8_000, signal: options.signal }
        )
        const buf = await fsp.readFile(outPath)
        if (buf.length > 0 && buf.length <= maxBytes) {
          return `data:image/jpeg;base64,${buf.toString('base64')}`
        }
      }
      return null
    }

    // Windows / Linux: 按需尝试轻量本机命令（magick -> Linux 下 convert -> ffmpeg），无安装时静默降级返回 null
    const runners: Array<{
      bin: string
      buildArgs: (maxEdge: number, quality: number, outPath: string) => string[]
    }> = [
      {
        bin: 'magick',
        buildArgs: (maxEdge, quality, outPath) => [
          absPath,
          '-auto-orient',
          '-resize',
          `${maxEdge}x${maxEdge}>`,
          '-quality',
          String(quality),
          outPath
        ]
      },
      ...(platform === 'linux'
        ? [
            {
              bin: 'convert',
              buildArgs: (maxEdge: number, quality: number, outPath: string) => [
                absPath,
                '-auto-orient',
                '-resize',
                `${maxEdge}x${maxEdge}>`,
                '-quality',
                String(quality),
                outPath
              ]
            }
          ]
        : []),
      {
        bin: 'ffmpeg',
        buildArgs: (maxEdge, quality, outPath) => {
          const qScale = Math.max(2, Math.min(20, Math.round((100 - quality) / 4) + 2))
          return [
            '-y',
            '-loglevel',
            'error',
            '-i',
            absPath,
            '-vf',
            `scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease`,
            '-frames:v',
            '1',
            '-q:v',
            String(qScale),
            outPath
          ]
        }
      }
    ]

    for (const runner of runners) {
      let runnerMissing = false
      for (let i = 0; i < IMAGE_SCALE_PROFILES.length; i++) {
        const profile = IMAGE_SCALE_PROFILES[i]
        const outPath = path.join(tmpDir, `${runner.bin}-${i}.jpg`)
        try {
          await execImpl(runner.bin, runner.buildArgs(profile.maxEdge, profile.quality, outPath), {
            timeout: 8_000, signal: options.signal
          })
          const buf = await fsp.readFile(outPath)
          if (buf.length > 0 && buf.length <= maxBytes) {
            return `data:image/jpeg;base64,${buf.toString('base64')}`
          }
        } catch (err) {
          options.signal?.throwIfAborted()
          if (isExecNotFound(err)) {
            runnerMissing = true
            break
          }
          break
        }
      }
      if (runnerMissing) continue
    }
    return null
  } catch {
    return null
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function createScaledJpegDataUriFromBuffer(
  raw: Buffer,
  ext = '.png',
  options: ScaleImageOptions = {}
): Promise<string | null> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-file-explorer-rimg-'))
  const safeExt = /^\.[a-z0-9]{1,8}$/i.test(ext) ? ext : '.png'
  const srcPath = path.join(tmpDir, `source${safeExt}`)
  try {
    await fsp.writeFile(srcPath, raw, { signal: options.signal })
    return await createScaledJpegDataUri(srcPath, options)
  } catch {
    return null
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function createPdfThumbnailDataUri(absPath: string, signal?: AbortSignal): Promise<string | null> {
  if (process.platform !== 'darwin') return null
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-file-explorer-pdf-'))
  try {
    await execFileAsync('qlmanage', ['-t', '-s', '800', '-o', tmpDir, absPath], { timeout: 6_000, signal })
    const files = await fsp.readdir(tmpDir)
    const pngName = files.find((f) => f.toLowerCase().endsWith('.png'))
    if (!pngName) return null
    const pngPath = path.join(tmpDir, pngName)
    const buf = await fsp.readFile(pngPath)
    if (buf.length <= MAX_INLINE_IMAGE_BYTES) {
      return `data:image/png;base64,${buf.toString('base64')}`
    }
    return await createScaledJpegDataUri(pngPath, { signal })
  } catch {
    return null
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

/** 读取指定本地文件的安全内嵌预览数据。 */
export async function readPreviewPayload(
  targetPath: string,
  options: {
    variant: ThemeVariant
    iconResolver: IconThemeResolver
    workspaces: readonly WorkspaceInfo[]
    signal?: AbortSignal
  }
): Promise<PreviewPayload> {
  options.signal?.throwIfAborted()
  const resolved = path.resolve(targetPath)
  const name = path.basename(resolved) || resolved
  const iconKey = options.iconResolver.resolveFileIconKey(name, options.variant)
  const matched = matchLocalWorkspace(resolved, options.workspaces)

  let stat: fs.Stats
  try {
    stat = await fsp.stat(resolved)
  } catch (err) {
    return {
      kind: 'binary',
      path: resolved,
      hostId: LOCAL_HOST_ID,
      name,
      size: 0,
      mtimeMs: 0,
      iconKey,
      workspaceId: matched?.workspaceId ?? null,
      relativeToWorkspace: matched?.relativePath ?? null,
      error: withDetail('fileUnreadable', err)
    }
  }

  const base = {
    path: resolved,
    hostId: LOCAL_HOST_ID,
    name,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    iconKey,
    workspaceId: matched?.workspaceId ?? null,
    relativeToWorkspace: matched?.relativePath ?? null
  }

  if (stat.isDirectory()) {
    return {
      ...base,
      kind: 'binary',
      iconKey: options.iconResolver.resolveFolderIconKey(name, false, options.variant),
      error: t('folderInTree')
    }
  }

  // 严防命名管道 (FIFO)、设备节点或 Unix Socket 阻塞 fsp.open/readFile
  if (!stat.isFile()) {
    return {
      ...base,
      kind: 'binary',
      error: t('specialInline')
    }
  }

  const ext = path.extname(name).toLowerCase()
  const lowerName = name.toLowerCase()

  // 1. 图片预览
  if (IMAGE_MIME_BY_EXT[ext]) {
    const mimeType = IMAGE_MIME_BY_EXT[ext]
    if (stat.size > MAX_IMAGE_SOURCE_BYTES) {
      return {
        ...base,
        kind: 'image',
        mimeType,
        tooLarge: true,
        tooLargeReason: t('largeImage')
      }
    }

    if (ext === '.svg') {
      if (stat.size > MAX_INLINE_IMAGE_BYTES) {
        return {
          ...base,
          kind: 'image',
          mimeType,
          tooLarge: true,
          tooLargeReason: t('largeSvg')
        }
      }
      const rawSvg = await fsp.readFile(resolved, { encoding: 'utf8', signal: options.signal })
      return {
        ...base,
        kind: 'image',
        mimeType,
        dataUri: sanitizeSvgToDataUri(rawSvg)
      }
    }

    if (stat.size <= MAX_INLINE_IMAGE_BYTES) {
      const buf = await fsp.readFile(resolved, { signal: options.signal })
      return {
        ...base,
        kind: 'image',
        mimeType,
        dataUri: `data:${mimeType};base64,${buf.toString('base64')}`
      }
    }

    // 超出单次 IPC 安全体积但 ≤ 8 MiB 时，自动生成高质量缩略预览图避免 IPC too_large
    const scaled = await createScaledJpegDataUri(resolved, { signal: options.signal })
    if (scaled) {
      return {
        ...base,
        kind: 'image',
        mimeType: 'image/jpeg',
        dataUri: scaled,
        scaledPreview: true
      }
    }

    return {
      ...base,
      kind: 'image',
      mimeType,
      tooLarge: true,
      tooLargeReason: t('imageLimit')
    }
  }

  // 2. PDF 预览（首页缩略图 + Orca 原生打开 / Quick Look / 系统打开）
  if (PDF_EXTS.has(ext)) {
    const thumb = stat.size <= 64 * 1024 * 1024 ? await createPdfThumbnailDataUri(resolved, options.signal) : null
    const payload: PreviewPayload = {
      ...base,
      kind: 'pdf',
      mimeType: 'application/pdf',
      pdfThumbAvailable: Boolean(thumb)
    }
    if (thumb) {
      payload.dataUri = thumb
    }
    return payload
  }

  // 3. Markdown / HTML / 代码文本预览
  const isMarkdown = MARKDOWN_EXTS.has(ext)
  const isHtml = HTML_EXTS.has(ext)
  const knownCodeLang = CODE_LANG_BY_EXT[ext] ?? (TEXT_EXACT_NAMES.has(lowerName) ? 'text' : undefined)

  if (knownCodeLang === 'csv' || knownCodeLang === 'tsv') {
    const chunks: Buffer[] = []
    if (stat.size) {
      const stream = fs.createReadStream(resolved, {
        end: Math.min(stat.size, MAX_TABLE_READ_BYTES) - 1, signal: options.signal
      })
      for await (const chunk of stream) chunks.push(chunk)
    }
    options.signal?.throwIfAborted()
    return { ...base, kind: 'code', language: knownCodeLang, ...tableExcerpt(Buffer.concat(chunks), stat.size, knownCodeLang) }
  }
  if (isMarkdown || isHtml || knownCodeLang || stat.size <= MAX_TEXT_PREVIEW_BYTES) {
    const handle = await fsp.open(resolved, 'r')
    try {
      const readLen = Math.min(stat.size, MAX_TEXT_PREVIEW_BYTES)
      const buf = Buffer.alloc(readLen)
      if (readLen > 0) {
        await handle.read(buf, 0, readLen, 0)
      }
      const isText = isMarkdown || isHtml || Boolean(knownCodeLang) || isLikelyTextBuffer(buf)
      if (isText) {
        const text = buf.toString('utf8')
        const truncated = stat.size > MAX_TEXT_PREVIEW_BYTES
        if (isMarkdown) {
          return { ...base, kind: 'markdown', text, truncated, language: 'markdown' }
        }
        if (isHtml) {
          return { ...base, kind: 'html', text, truncated, language: 'html' }
        }

        return {
          ...base,
          kind: 'code',
          text,
          truncated,
          language: knownCodeLang ?? 'text'
        }
      }
    } finally {
      await handle.close()
    }
  }

  // 4. 其他二进制文件
  return {
    ...base,
    kind: 'binary'
  }
}
