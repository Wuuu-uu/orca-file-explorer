// Material Icon Theme 跨平台探测、文件/文件夹图标键解析与 SVG 按需批量加载器。
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { IconThemeMeta, ThemeVariant } from './protocol.ts'

export const BUILTIN_FILE_KEY = '__builtin__/file'
export const BUILTIN_FOLDER_KEY = '__builtin__/folder'
export const BUILTIN_FOLDER_OPEN_KEY = '__builtin__/folder-open'

const BUILTIN_SVGS: Record<string, string> = {
  [BUILTIN_FILE_KEY]:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none"><path d="M4 1.75h5.25L12.75 5.25v9A1 1 0 0 1 11.75 15.25h-7.75a1 1 0 0 1-1-1v-11.5a1 1 0 0 1 1-1Z" stroke="#90a4ae" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 1.75v3.75h3.75" stroke="#90a4ae" stroke-width="1.2" stroke-linejoin="round"/></svg>',
  [BUILTIN_FOLDER_KEY]:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none"><path d="M1.75 3.75A1.25 1.25 0 0 1 3 2.5h3.1l1.3 1.5H13A1.25 1.25 0 0 1 14.25 5.25v7A1.25 1.25 0 0 1 13 13.5H3a1.25 1.25 0 0 1-1.25-1.25v-8.5Z" fill="#90a4ae" fill-opacity="0.22" stroke="#90a4ae" stroke-width="1.2" stroke-linejoin="round"/></svg>',
  [BUILTIN_FOLDER_OPEN_KEY]:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none"><path d="M1.75 4A1.25 1.25 0 0 1 3 2.75h3.1l1.25 1.4H13A1.25 1.25 0 0 1 14.25 5.4V6.5H2.8L1.75 12.25V4Z" stroke="#90a4ae" stroke-width="1.2" stroke-linejoin="round"/><path d="M2.6 6.5h11.65l-1.1 6.2a1 1 0 0 1-.98.8H2.85a1 1 0 0 1-.98-1.18L2.6 6.5Z" fill="#90a4ae" fill-opacity="0.26" stroke="#90a4ae" stroke-width="1.2" stroke-linejoin="round"/></svg>'
}

interface RawIconThemeJson {
  schemaVersion?: number
  icons?: Record<string, string>
  fileNames?: Record<string, string>
  fileExtensions?: Record<string, string>
  folderNames?: Record<string, string>
  folderNamesExpanded?: Record<string, string>
}

interface CompiledTheme {
  defaultFile: string
  defaultFolder: string
  defaultFolderOpen: string
  fileNames: Map<string, string>
  fileExtensions: Map<string, string>
  folderNames: Map<string, string>
  folderNamesExpanded: Map<string, string>
}

interface IconThemeContribution {
  id?: string
  title?: string
  path?: string
}

interface PluginManifestLite {
  id?: string
  publisher?: string
  name?: string
  contributes?: {
    iconThemes?: IconThemeContribution[]
  }
}

export interface IconThemeResolverOptions {
  pluginsDir?: string
  pluginsDirs?: string[]
  preferredPlugin?: string
  platform?: NodeJS.Platform
  homeDir?: string
  env?: NodeJS.ProcessEnv
}

const MAX_BATCH_KEYS = 80
const MAX_BATCH_BYTES = 512 * 1024

/** 按操作系统探测 Orca 默认插件安装目录列表（支持 macOS / Windows / Linux）。 */
export function getDefaultOrcaPluginsDirs(
  options: {
    platform?: NodeJS.Platform
    homeDir?: string
    env?: NodeJS.ProcessEnv
  } = {}
): string[] {
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? os.homedir()
  const env = options.env ?? process.env
  const dirs: string[] = []
  const pushUnique = (p: string) => {
    const trimmed = p.trim()
    if (trimmed && !dirs.includes(trimmed)) {
      dirs.push(trimmed)
    }
  }

  if (platform === 'darwin') {
    pushUnique(path.posix.join(homeDir, 'Library', 'Application Support', 'orca', 'plugins'))
    return dirs
  }

  if (platform === 'win32') {
    const appData = env.APPDATA?.trim()
    const localAppData = env.LOCALAPPDATA?.trim()
    if (appData) {
      pushUnique(path.win32.join(appData, 'orca', 'plugins'))
    } else if (homeDir) {
      pushUnique(path.win32.join(homeDir, 'AppData', 'Roaming', 'orca', 'plugins'))
    }
    if (localAppData) {
      pushUnique(path.win32.join(localAppData, 'orca', 'plugins'))
    } else if (homeDir) {
      pushUnique(path.win32.join(homeDir, 'AppData', 'Local', 'orca', 'plugins'))
    }
    return dirs
  }

  // Linux 与其他 POSIX 系统
  const xdgConfig = env.XDG_CONFIG_HOME?.trim()
  if (xdgConfig) {
    pushUnique(path.posix.join(xdgConfig, 'orca', 'plugins'))
  }
  pushUnique(path.posix.join(homeDir, '.config', 'orca', 'plugins'))
  pushUnique(path.posix.join(homeDir, '.local', 'share', 'orca', 'plugins'))
  return dirs
}

function expandHomePath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

function toLowerMap(record?: Record<string, string>): Map<string, string> {
  const map = new Map<string, string>()
  if (!record || typeof record !== 'object') return map
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === 'string' && v.trim()) {
      map.set(k.toLowerCase(), v.trim())
    }
  }
  return map
}

function compileTheme(raw: RawIconThemeJson): CompiledTheme {
  const icons = raw.icons ?? {}
  return {
    defaultFile: typeof icons.file === 'string' && icons.file ? icons.file : BUILTIN_FILE_KEY,
    defaultFolder: typeof icons.folder === 'string' && icons.folder ? icons.folder : BUILTIN_FOLDER_KEY,
    defaultFolderOpen:
      typeof icons['folder-open'] === 'string' && icons['folder-open']
        ? icons['folder-open']
        : BUILTIN_FOLDER_OPEN_KEY,
    fileNames: toLowerMap(raw.fileNames),
    fileExtensions: toLowerMap(raw.fileExtensions),
    folderNames: toLowerMap(raw.folderNames),
    folderNamesExpanded: toLowerMap(raw.folderNamesExpanded)
  }
}

function themePath(root: string, relative: string): string | null {
  try {
    const realRoot = fs.realpathSync(root)
    const real = fs.realpathSync(path.resolve(realRoot, relative))
    const child = path.relative(realRoot, real)
    return child && child !== '..' && !child.startsWith('..' + path.sep) && !path.isAbsolute(child) ? real : null
  } catch { return null }
}

function readJsonFile<T>(filePath: string | null): T | null {
  if (!filePath) return null
  try {
    const text = fs.readFileSync(filePath, 'utf8')
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

function resolvePluginVersionDir(pluginDir: string): string | null {
  try {
    const stat = fs.statSync(pluginDir)
    if (!stat.isDirectory()) return null
  } catch {
    return null
  }

  const directManifest = path.join(pluginDir, 'orca-plugin.json')
  if (fs.existsSync(directManifest)) {
    return pluginDir
  }

  const currentFile = themePath(pluginDir, 'current')
  if (currentFile) {
    try {
      const hash = fs.readFileSync(currentFile, 'utf8').trim()
      if (hash && !hash.includes('/') && !hash.includes('\\') && hash !== '..') {
        const versionDir = themePath(pluginDir, hash)
        if (versionDir && themePath(versionDir, 'orca-plugin.json')) {
          return versionDir
        }
      }
    } catch {
      return null
    }
  }

  return null
}

/** 清理 SVG，移除潜在脚本或内联事件处理器，转为安全的 data URI。 */
export function sanitizeSvgToDataUri(svgContent: string): string {
  const cleaned = svgContent
    .replace(/^\uFEFF/, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript\s*:/gi, '')
    .trim()
  const base64 = Buffer.from(cleaned, 'utf8').toString('base64')
  return `data:image/svg+xml;base64,${base64}`
}

export class IconThemeResolver {
  private pluginsDirs: string[]
  private preferredPlugin: string
  private themeRoot: string | null = null
  private darkTheme: CompiledTheme | null = null
  private lightTheme: CompiledTheme | null = null
  private meta: IconThemeMeta = { available: false, pluginId: null, name: null }
  private svgCache = new Map<string, string>()

  constructor(options: IconThemeResolverOptions = {}) {
    if (options.pluginsDirs && options.pluginsDirs.length > 0) {
      this.pluginsDirs = [...options.pluginsDirs]
    } else if (options.pluginsDir) {
      this.pluginsDirs = [options.pluginsDir]
    } else {
      this.pluginsDirs = getDefaultOrcaPluginsDirs({
        platform: options.platform,
        homeDir: options.homeDir,
        env: options.env
      })
    }
    this.preferredPlugin = (options.preferredPlugin ?? 'auto').trim() || 'auto'
    this.reload(this.preferredPlugin)
  }

  getMeta(): IconThemeMeta {
    return { ...this.meta }
  }

  reload(preferredPlugin?: string): IconThemeMeta {
    if (typeof preferredPlugin === 'string') {
      this.preferredPlugin = preferredPlugin.trim() || 'auto'
    }
    this.themeRoot = null
    this.darkTheme = null
    this.lightTheme = null
    this.svgCache.clear()
    this.meta = { available: false, pluginId: null, name: null }

    const candidateDirs = this.findCandidateDirs()
    for (const dir of candidateDirs) {
      if (this.tryLoadFromDir(dir)) {
        break
      }
    }

    return this.getMeta()
  }

  private findCandidateDirs(): string[] {
    const candidates: string[] = []
    const pushUnique = (dir: string) => {
      if (dir && !candidates.includes(dir)) {
        candidates.push(dir)
      }
    }
    const pref = this.preferredPlugin

    if (pref && pref !== 'auto') {
      const expanded = expandHomePath(pref)
      if (path.isAbsolute(expanded)) {
        pushUnique(expanded)
      } else {
        for (const baseDir of this.pluginsDirs) {
          pushUnique(path.join(baseDir, expanded))
        }
      }
    }

    // 优先匹配官方 Material Icons 插件
    for (const baseDir of this.pluginsDirs) {
      pushUnique(path.join(baseDir, 'stablyai.orca-material-icons'))
    }

    // 扫描各 plugins 目录下其他已安装插件，寻找带 contributes.iconThemes 的插件
    for (const baseDir of this.pluginsDirs) {
      try {
        const entries = fs.readdirSync(baseDir, { withFileTypes: true })
        for (const entry of entries) {
          if (!entry.isDirectory()) continue
          pushUnique(path.join(baseDir, entry.name))
        }
      } catch {
        // pluginsDir 不存在时安静降级到内置图标
      }
    }

    return candidates
  }

  private tryLoadFromDir(pluginDir: string): boolean {
    const versionDir = resolvePluginVersionDir(pluginDir)
    if (!versionDir) return false

    const manifest = readJsonFile<PluginManifestLite>(themePath(versionDir, 'orca-plugin.json'))
    if (!manifest) return false
    const iconThemes = manifest.contributes?.iconThemes
    if (!Array.isArray(iconThemes) || iconThemes.length === 0) return false

    let darkPath: string | null = null
    let lightPath: string | null = null

    for (const item of iconThemes) {
      if (!item || typeof item.path !== 'string' || !item.path.trim()) continue
      const idLower = (item.id ?? '').toLowerCase()
      const pathLower = item.path.toLowerCase()
      const isLight = idLower.includes('light') || pathLower.includes('light')
      if (isLight && !lightPath) {
        lightPath = item.path
      } else if (!isLight && !darkPath) {
        darkPath = item.path
      }
    }

    if (!darkPath && lightPath) darkPath = lightPath
    if (!lightPath && darkPath) lightPath = darkPath
    if (!darkPath) return false

    const resolvedDark = themePath(versionDir, darkPath)
    const resolvedLight = lightPath ? themePath(versionDir, lightPath) : null
    if (!resolvedDark) return false

    const darkRaw = readJsonFile<RawIconThemeJson>(resolvedDark)
    if (!darkRaw) return false
    const lightRaw = resolvedLight ? readJsonFile<RawIconThemeJson>(resolvedLight) : null

    this.themeRoot = versionDir
    this.darkTheme = compileTheme(darkRaw)
    this.lightTheme = lightRaw ? compileTheme(lightRaw) : this.darkTheme
    const pluginId = manifest.publisher ? `${manifest.publisher}.${manifest.id ?? ''}` : (manifest.id ?? path.basename(pluginDir))
    this.meta = {
      available: true,
      pluginId,
      name: manifest.name ?? pluginId
    }
    return true
  }



  private getTheme(variant: ThemeVariant): CompiledTheme | null {
    return variant === 'light' ? (this.lightTheme ?? this.darkTheme) : (this.darkTheme ?? this.lightTheme)
  }

  /**
   * 严格按优先级解析文件图标键：
   * 1. fileNames（小写精确匹配）
   * 2. 最长多段后缀匹配（如 foo.d.ts 优先查 d.ts，再查 ts）
   * 3. 默认 icons.file
   */
  resolveFileIconKey(fileName: string, variant: ThemeVariant = 'dark'): string {
    const theme = this.getTheme(variant)
    if (!theme) return BUILTIN_FILE_KEY

    const lower = fileName.toLowerCase()
    const exact = theme.fileNames.get(lower)
    if (exact) return exact

    let dotIdx = lower.indexOf('.', 1)
    while (dotIdx !== -1) {
      const ext = lower.slice(dotIdx + 1)
      if (ext) {
        const matched = theme.fileExtensions.get(ext)
        if (matched) return matched
      }
      dotIdx = lower.indexOf('.', dotIdx + 1)
    }

    return theme.defaultFile
  }

  /**
   * 解析文件夹图标键：
   * - 展开态优先查 folderNamesExpanded，回退 icons['folder-open']
   * - 折叠态优先查 folderNames，回退 icons.folder
   */
  resolveFolderIconKey(folderName: string, expanded: boolean, variant: ThemeVariant = 'dark'): string {
    const theme = this.getTheme(variant)
    if (!theme) {
      return expanded ? BUILTIN_FOLDER_OPEN_KEY : BUILTIN_FOLDER_KEY
    }

    const lower = folderName.toLowerCase()
    if (expanded) {
      return theme.folderNamesExpanded.get(lower) ?? theme.defaultFolderOpen
    }
    return theme.folderNames.get(lower) ?? theme.defaultFolder
  }

  /** 按需批量读取 SVG 并返回 data URI，受限于单次键数与总字节数以保障 IPC 安全。 */
  loadIconsBatch(keys: string[], _variant: ThemeVariant = 'dark'): Record<string, string> {
    const result: Record<string, string> = {}
    let totalBytes = 0
    const seen = new Set<string>()

    for (const rawKey of keys) {
      if (seen.size >= MAX_BATCH_KEYS) break
      if (typeof rawKey !== 'string' || !rawKey || seen.has(rawKey)) continue
      seen.add(rawKey)

      const dataUri = this.loadSingleIcon(rawKey)
      if (!dataUri) continue
      if (totalBytes + dataUri.length > MAX_BATCH_BYTES && Object.keys(result).length > 0) {
        break
      }
      result[rawKey] = dataUri
      totalBytes += dataUri.length
    }

    return result
  }

  private loadSingleIcon(key: string): string {
    const cached = this.svgCache.get(key)
    if (cached) return cached

    if (BUILTIN_SVGS[key]) {
      const uri = sanitizeSvgToDataUri(BUILTIN_SVGS[key])
      this.svgCache.set(key, uri)
      return uri
    }

    if (this.themeRoot && key.toLowerCase().endsWith('.svg')) {
      const resolved = themePath(this.themeRoot, key)
      if (resolved) {
        try {
          const stat = fs.statSync(resolved)
          if (stat.isFile() && stat.size <= 128 * 1024) {
            const raw = fs.readFileSync(resolved, 'utf8')
            const uri = sanitizeSvgToDataUri(raw)
            this.svgCache.set(key, uri)
            return uri
          }
        } catch {
          // 单个图标缺失时优雅降级
        }
      }
    }

    const fallbackKey = key.includes('folder-open')
      ? BUILTIN_FOLDER_OPEN_KEY
      : key.includes('folder')
        ? BUILTIN_FOLDER_KEY
        : BUILTIN_FILE_KEY
    const fallbackUri = sanitizeSvgToDataUri(BUILTIN_SVGS[fallbackKey])
    this.svgCache.set(key, fallbackUri)
    return fallbackUri
  }
}
