import { resolveLocale, t, translateMarkup, withDetail } from './i18n.ts'
import { PanelSettings, type SettingsPatch } from './panel-settings.ts'
// 本地文件浏览器 HTML 面板交互逻辑：树形懒加载、Orca 原生打开与一键返回、SSH 远端只读浏览、Material Icons 按需缓存与内嵌预览。
import type {
  PluginRequestArgs,
  PluginRequestInput,
  PluginRequestOutput,
  PluginRequests
} from 'orca'
import { buildMarkdownLink, escapeHtml, formatJson, highlightCode, renderMarkdownSafe, tablePreviewParts } from './markdown.ts'
import {
  DEFAULT_GRACE_MINUTES,
  MAX_GRACE_MINUTES,
  validGraceMinutes,
  LOCAL_HOST_ID,
  getParentPath,
  isDescendantPath,
  isRemoteHostId,
  makeNodeKey,
  stripUndefinedDeep,
  type DirectoryListing,
  type ExplorerSettings,
  type MountedRoot,
  type OrcaProjectOption,
  type PreviewPayload,
  type SearchMatch,
  type SshHostInfo,
  type ThemeVariant,
  type TreeEntry
} from './protocol.ts'
import {
  bindTreeDelegation,
  computeActiveGuideScope,
  createOpenInOrcaCoordinator,
  makeRowSelectionKey,
  migrateExpandedKeysOnRename,
  updateTreeSelectionInPlace,
  type TreeElementLike
} from './tree-interaction.ts'

interface FlatRow {
  kind: 'root' | 'entry' | 'inline-create' | 'note'
  key: string
  nodeKey: string
  selectionKey: string
  path: string
  hostId: string
  hostLabel?: string
  sshTarget?: string
  parentPath: string | null
  parentNodeKey: string | null
  rootKey: string
  rootPath: string
  depth: number
  isDir: boolean
  name: string
  size: number
  mtimeMs: number
  iconKey?: string
  expandedIconKey?: string
  workspaceId: string | null
  relativeToWorkspace: string | null
  root?: MountedRoot
  entry?: TreeEntry
  noteText?: string
  noteAction?: 'load-more' | 'retry'
  createIsDir?: boolean
}

interface ContextMenuEntry {
  type: 'item' | 'sep'
  id?: string
  label?: string
  shortcut?: string
  danger?: boolean
  disabled?: boolean
  title?: string
  onSelect?: () => void | Promise<void>
}

const INDENT_STEP = 12
const BASE_LEFT_PAD = 6

const SVG_CHEVRON =
  '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 3.75L10.25 8 6 12.25" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const SVG_EYE =
  '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M1.75 8s2.25-4 6.25-4 6.25 4 6.25 4-2.25 4-6.25 4-6.25-4-6.25-4Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/><circle cx="8" cy="8" r="1.75" stroke="currentColor" stroke-width="1.25"/></svg>'
const SVG_OPEN_ORCA =
  '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6.5 3.5H3.75A1.25 1.25 0 0 0 2.5 4.75v7.5A1.25 1.25 0 0 0 3.75 13.5h7.5a1.25 1.25 0 0 0 1.25-1.25V9.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/><path d="M9 2.5h4.5V7M13.25 2.75L7.5 8.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const SVG_NEW_FILE =
  '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>'
const SVG_REFRESH =
  '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M12.75 8A4.75 4.75 0 1 1 11.3 4.55" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/><path d="M11.75 2.5v2.4h-2.4" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const SVG_FINDER =
  '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2 4.5A1.25 1.25 0 0 1 3.25 3.25h2.9l1.2 1.35h5.4A1.25 1.25 0 0 1 14 5.85v5.9A1.25 1.25 0 0 1 12.75 13h-9.5A1.25 1.25 0 0 1 2 11.75V4.5Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>'
const SVG_REMOVE =
  '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>'
const SVG_PIN =
  '<svg class="pin-mark" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M5.5 2.75h5l-.6 3.5 1.85 1.85v1.15H8.6v4l-.6.75-.6-.75v-4H4.25V8.1L6.1 6.25l-.6-3.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>'

// DOM 引用
const treeViewEl = document.getElementById('treeView') as HTMLElement
const previewViewEl = document.getElementById('previewView') as HTMLElement
const btnNavBackEl = document.getElementById('btnNavBack') as HTMLButtonElement
const searchInputEl = document.getElementById('searchInput') as HTMLInputElement
const clearSearchBtnEl = document.getElementById('clearSearchBtn') as HTMLButtonElement
const btnAddFolderEl = document.getElementById('btnAddFolder') as HTMLButtonElement
const btnImportOrcaEl = document.getElementById('btnImportOrca') as HTMLButtonElement
const btnToggleHiddenEl = document.getElementById('btnToggleHidden') as HTMLButtonElement
const btnCollapseAllEl = document.getElementById('btnCollapseAll') as HTMLButtonElement
const btnRefreshEl = document.getElementById('btnRefresh') as HTMLButtonElement
const settingsView = document.getElementById('settingsView') as HTMLElement
const settingsButton = document.getElementById('btnSettings') as HTMLButtonElement
const languageGroup = document.getElementById('languageGroup') as HTMLElement
const graceGroup = document.getElementById('graceGroup') as HTMLElement
const graceInput = document.getElementById('graceMinutes') as HTMLInputElement
const bridgeSwitch = document.getElementById('bridgeSwitch') as HTMLButtonElement
const importDrawerEl = document.getElementById('importDrawer') as HTMLElement
const closeImportBtnEl = document.getElementById('closeImportBtn') as HTMLButtonElement
const importListEl = document.getElementById('importList') as HTMLElement
const manualPathFormEl = document.getElementById('manualPathForm') as HTMLFormElement
const manualHostSelectEl = document.getElementById('manualHostSelect') as HTMLSelectElement
const manualPathInputEl = document.getElementById('manualPathInput') as HTMLInputElement
const emptyStateEl = document.getElementById('emptyState') as HTMLElement
const emptyAddBtnEl = document.getElementById('emptyAddBtn') as HTMLButtonElement
const emptyImportLinkEl = document.getElementById('emptyImportLink') as HTMLButtonElement
const treeScrollEl = document.getElementById('treeScroll') as HTMLElement
const treeContainerEl = document.getElementById('treeContainer') as HTMLElement

const previewBackBtnEl = document.getElementById('previewBackBtn') as HTMLButtonElement
const previewTitleGroupEl = document.getElementById('previewTitleGroup') as HTMLElement
const previewIconEl = document.getElementById('previewIcon') as HTMLImageElement
const previewNameHeadEl = document.getElementById('previewNameHead') as HTMLElement
const previewNameTailEl = document.getElementById('previewNameTail') as HTMLElement
const previewModeBtnEl = document.getElementById('previewModeBtn') as HTMLButtonElement
const previewQuickLookBtnEl = document.getElementById('previewQuickLookBtn') as HTMLButtonElement
const previewOrcaBtnEl = document.getElementById('previewOrcaBtn') as HTMLButtonElement
const previewSystemBtnEl = document.getElementById('previewSystemBtn') as HTMLButtonElement
const previewFinderBtnEl = document.getElementById('previewFinderBtn') as HTMLButtonElement
const previewCopyLinkBtnEl = document.getElementById('previewCopyLinkBtn') as HTMLButtonElement
const previewBodyEl = document.getElementById('previewBody') as HTMLElement

const contextMenuEl = document.getElementById('contextMenu') as HTMLElement
const toastEl = document.getElementById('toast') as HTMLElement

// 状态
let variant: ThemeVariant = detectThemeVariant()
let platform = 'darwin'
let roots: MountedRoot[] = []
let sshHosts: SshHostInfo[] = []
let settings: ExplorerSettings = {
  language: 'auto',
  tempProjectGraceMinutes: DEFAULT_GRACE_MINUTES,
  locale: resolveLocale('auto', navigator.language),
  showHiddenFiles: false,
  excludePatterns: '',
  iconThemePlugin: 'auto',
  autoBridgeLocalFolders: true
}
const expandedKeys = new Set<string>()
const dirCache = new Map<string, DirectoryListing>()
const dirLoading = new Set<string>()
const dirAppending = new Set<string>()
const dirReqSeq = new Map<string, number>()
const iconCache = new Map<string, string>()
const iconPending = new Set<string>()

let selectedKey: string | null = null
let flatRows: FlatRow[] = []
let searchQuery = ''
let searchMatches: SearchMatch[] = []
let searchTruncated = false
let searchLoading = false
let searchError: string | null = null
let searchTimer: number | null = null
let searchSeq = 0
let settingsChangeCount = 0
const panelSettings = new PanelSettings(settings, () => {
  settingsChangeCount++
  renderPendingSettings()
})
let editingMinutes = false
let renderedTreeLocale = settings.locale
let invalidTimer: number | undefined

let renamingKey: string | null = null
let inlineCreate: { parentDir: string; parentNodeKey: string; rootKey: string; isDir: boolean } | null = null

let previewTarget: Pick<FlatRow, 'path' | 'hostId' | 'hostLabel' | 'sshTarget'> | null = null
let activePreview: PreviewPayload | null = null
let activeQuickLookKey: string | null = null
let previewAltMode = false // Markdown: false=渲染 true=源码; HTML: false=安全预览 true=源码; Image: false=适应宽度 true=100%
let previewSeq = 0
let previewController: AbortController | undefined

let toastTimer: number | null = null
let saveExpandedTimer: number | null = null
let iconFlushTimer: number | null = null
let iconCacheEpoch = 0

function fileManagerActionLabel(): string {
  if (platform === 'darwin') return t('showFinder')
  if (platform === 'win32') return t('showExplorer')
  return t('showFileManager')
}

function isMacPlatform(): boolean {
  return platform === 'darwin'
}

function fileRequestOptions(hostId: string, signal?: AbortSignal) {
  if (isRemoteHostId(hostId)) return { timeoutMs: 45_000, signal }
  return signal ? { signal } : undefined
}

/** 所有面板到 Worker 的 IPC 请求统一经由此封装清洗 undefined，防止触发宿主 Zod JsonValue 校验错误。 */
function requestWorker<K extends keyof PluginRequests>(
  name: K,
  ...args: PluginRequestArgs<K>
): Promise<PluginRequestOutput<K>> {
  const [rawInput, options] = args
  const cleanInput = rawInput === undefined ? undefined : stripUndefinedDeep(rawInput)
  if (options !== undefined) {
    return orca.plugin.request(name, ...([cleanInput, options] as unknown as PluginRequestArgs<K>))
  }
  if (cleanInput !== undefined) {
    return orca.plugin.request(name, ...([cleanInput] as unknown as PluginRequestArgs<K>))
  }
  return orca.plugin.request(name, ...([] as unknown as PluginRequestArgs<K>))
}

function resetIconCache(): void {
  iconCacheEpoch++
  iconCache.clear()
  iconPending.clear()
  if (iconFlushTimer !== null) {
    window.clearTimeout(iconFlushTimer)
    iconFlushTimer = null
  }
}

function requestRootIcons(list: readonly MountedRoot[]): void {
  const keys: string[] = []
  for (const r of list) {
    if (r.iconKey) keys.push(r.iconKey)
    if (r.expandedIconKey) keys.push(r.expandedIconKey)
  }
  if (keys.length > 0) requestIcons(keys)
}

function detectThemeVariant(): ThemeVariant {
  if (document.documentElement.classList.contains('light')) return 'light'
  if (document.documentElement.classList.contains('dark')) return 'dark'
  try {
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--orca-background').trim()
    const match = bg.match(/^#([0-9a-f]{6})$/i)
    if (match) {
      const hex = match[1]
      const r = parseInt(hex.slice(0, 2), 16)
      const g = parseInt(hex.slice(2, 4), 16)
      const b = parseInt(hex.slice(4, 6), 16)
      const luma = 0.299 * r + 0.587 * g + 0.114 * b
      return luma > 140 ? 'light' : 'dark'
    }
  } catch {
    // ignore
  }
  return 'dark'
}

function showToast(message: string, durationMs = 2400): void {
  toastEl.textContent = message
  toastEl.hidden = false
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer)
    toastTimer = null
  }
  if (durationMs > 0) {
    toastTimer = window.setTimeout(() => {
      toastEl.hidden = true
      toastTimer = null
    }, durationMs)
  }
}

function dismissToastIfMatches(expectedMessage: string): void {
  if (toastEl.textContent !== expectedMessage) return
  toastEl.hidden = true
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer)
    toastTimer = null
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatDateShort(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}



function formatSshCopyPath(sshTarget: string | undefined, hostLabel: string | undefined, remotePath: string): string {
  const host = sshTarget || hostLabel || 'ssh'
  return `${host}:${remotePath}`
}

async function copyText(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    showToast(t('copied', label))
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    document.body.removeChild(ta)
    showToast(t('copied', label))
  }
}

/** 将文件名分为前段与末尾保留段，实现真正的中间省略号截断，不丢扩展名。 */
function splitMiddleEllipsis(fileName: string): { head: string; tail: string } {
  const dotIdx = fileName.lastIndexOf('.')
  if (dotIdx > 0 && dotIdx < fileName.length - 1) {
    const ext = fileName.slice(dotIdx)
    const keepFromStem = Math.min(4, Math.max(0, dotIdx - 4))
    const tail = fileName.slice(dotIdx - keepFromStem)
    const head = fileName.slice(0, dotIdx - keepFromStem)
    if (head.length > 0 && ext.length <= 12) {
      return { head, tail }
    }
  }
  if (fileName.length > 14) {
    return { head: fileName.slice(0, -6), tail: fileName.slice(-6) }
  }
  return { head: fileName, tail: '' }
}

function scheduleSaveExpanded(): void {
  if (saveExpandedTimer !== null) window.clearTimeout(saveExpandedTimer)
  saveExpandedTimer = window.setTimeout(() => {
    saveExpandedTimer = null
    void requestWorker('explorer.expanded.save', {
      expandedPaths: Array.from(expandedKeys)
    }).catch((err) => {
      console.error('[File Explorer] saveExpanded failed:', err)
    })
  }, 250)
}

function requestIcons(keys: string[]): void {
  let added = false
  for (const key of keys) {
    if (!key || iconCache.has(key) || iconPending.has(key)) continue
    iconPending.add(key)
    added = true
  }
  if (!added) return
  if (iconFlushTimer !== null) return

  iconFlushTimer = window.setTimeout(() => {
    iconFlushTimer = null
    void flushIconRequests()
  }, 16)
}

async function flushIconRequests(): Promise<void> {
  if (iconPending.size === 0) return
  const epoch = iconCacheEpoch
  const reqVariant = variant
  const batch = Array.from(iconPending).slice(0, 60)
  for (const k of batch) iconPending.delete(k)

  try {
    const res = await requestWorker('explorer.icons.batch', {
      keys: batch,
      variant: reqVariant
    })
    if (epoch !== iconCacheEpoch) return
    const returnedEntries = Object.entries(res.icons)
    for (const [key, uri] of returnedEntries) {
      if (uri) {
        iconCache.set(key, uri)
      }
    }
    if (returnedEntries.length > 0 && returnedEntries.length < batch.length) {
      for (const k of batch) {
        if (!iconCache.has(k)) iconPending.add(k)
      }
    }
    if (returnedEntries.length > 0) {
      applyLoadedIconsToDom()
    }
  } catch (err) {
    console.error('[File Explorer] flushIconRequests failed:', err)
  }

  if (epoch === iconCacheEpoch && iconPending.size > 0) {
    void flushIconRequests()
  }
}

function applyLoadedIconsToDom(): void {
  const imgs = Array.from(document.querySelectorAll<HTMLImageElement>('img[data-icon-key]'))
  for (const img of imgs) {
    const key = img.dataset.iconKey
    if (!key) continue
    const uri = iconCache.get(key)
    if (uri) {
      if (img.getAttribute('src') !== uri) {
        img.src = uri
      }
      img.hidden = false
    }
  }
}

function findRootByKey(rootKey: string): MountedRoot | undefined {
  return roots.find((r) => r.rootKey === rootKey)
}

function parseNodeKey(nodeKey: string): { hostId: string; path: string } {
  const sepIdx = nodeKey.indexOf('::')
  if (sepIdx > 0 && nodeKey.startsWith('ssh:')) {
    return {
      hostId: nodeKey.slice(0, sepIdx),
      path: nodeKey.slice(sepIdx + 2)
    }
  }
  return { hostId: LOCAL_HOST_ID, path: nodeKey }
}

function findContainingRootForNodeKey(nodeKey: string): MountedRoot | undefined {
  const { hostId, path: nodePath } = parseNodeKey(nodeKey)
  let best: MountedRoot | undefined
  for (const r of roots) {
    if (r.hostId !== hostId) continue
    if (!isDescendantPath(nodePath, r.path, hostId)) continue
    if (!best || r.path.length > best.path.length) {
      best = r
    }
  }
  return best
}

function bumpDirReqSeq(nodeKey: string): number {
  const next = (dirReqSeq.get(nodeKey) ?? 0) + 1
  dirReqSeq.set(nodeKey, next)
  return next
}

function clearDirCacheMatching(predicate?: (key: string, listing: DirectoryListing) => boolean): void {
  for (const [key, listing] of Array.from(dirCache.entries())) {
    if (!predicate || predicate(key, listing)) {
      dirCache.delete(key)
      bumpDirReqSeq(key)
      dirLoading.delete(key)
      dirAppending.delete(key)
    }
  }
}

async function ensureExpandedDirectoriesLoaded(localOnly = false): Promise<void> {
  const jobs: Array<Promise<void>> = []
  for (const key of Array.from(expandedKeys)) {
    const parsed = parseNodeKey(key)
    if (localOnly && isRemoteHostId(parsed.hostId)) continue
    if (dirCache.has(key) || dirLoading.has(key)) continue
    const root = findContainingRootForNodeKey(key)
    if (!root) continue
    jobs.push(
      loadDirectory(parsed.path, {
        hostId: parsed.hostId,
        rootKey: root.rootKey,
        sshTarget: root.sshTarget,
        force: false
      })
    )
  }
  if (jobs.length > 0) {
    await Promise.all(jobs)
  }
}

async function loadDirectory(
  dirPath: string,
  options: {
    hostId?: string
    rootKey?: string
    sshTarget?: string
    force?: boolean
    limit?: number
    offset?: number
    append?: boolean
    refresh?: boolean
  } = {}
): Promise<void> {
  const hostId = options.hostId ?? LOCAL_HOST_ID
  const nodeKey = makeNodeKey(hostId, dirPath)
  const root = options.rootKey ? findRootByKey(options.rootKey) : findContainingRootForNodeKey(nodeKey)
  const effectiveRootKey = options.rootKey ?? root?.rootKey ?? nodeKey
  const sshTarget = options.sshTarget ?? root?.sshTarget
  const isAppend = options.append === true

  if (isAppend) {
    if (dirAppending.has(nodeKey)) return
  } else if (!options.force && (dirCache.has(nodeKey) || dirLoading.has(nodeKey))) {
    return
  }

  const prevListing = dirCache.get(nodeKey)
  const reqOffset = isAppend
    ? (options.offset ?? prevListing?.nextOffset ?? prevListing?.entries.length ?? 0)
    : (options.offset ?? 0)
  const seq = bumpDirReqSeq(nodeKey)

  if (isAppend) {
    dirAppending.add(nodeKey)
  } else {
    dirLoading.add(nodeKey)
  }
  renderTree()

  try {
    const params: PluginRequestInput<'explorer.dir.list'> = {
      path: dirPath,
      variant,
      showHidden: settings.showHiddenFiles,
      hostId,
      rootKey: effectiveRootKey,
      offset: reqOffset
    }
    if (sshTarget) params.sshTarget = sshTarget
    if (options.limit !== undefined) params.limit = options.limit
    if (options.refresh) params.refresh = true

    const listing = await requestWorker('explorer.dir.list', params, fileRequestOptions(hostId))
    // 丢弃过期乱序结果，防止旧请求覆盖新目录状态
    if (dirReqSeq.get(nodeKey) !== seq) return

    if (isAppend && prevListing && !prevListing.error) {
      if (listing.error) {
        showToast(listing.error)
      } else {
        const seenPaths = new Set(prevListing.entries.map((e) => e.path))
        const mergedEntries = [...prevListing.entries]
        for (const e of listing.entries) {
          if (!seenPaths.has(e.path)) {
            seenPaths.add(e.path)
            mergedEntries.push(e)
          }
        }
        const totalCount = Math.max(listing.totalCount, mergedEntries.length)
        const nextOffset = listing.nextOffset ?? reqOffset + listing.entries.length
        const hasMore =
          listing.hasMore !== undefined
            ? listing.hasMore && listing.entries.length > 0 && nextOffset < totalCount
            : nextOffset < totalCount
        dirCache.set(nodeKey, {
          ...listing,
          entries: mergedEntries,
          totalCount,
          offset: 0,
          nextOffset,
          hasMore,
          truncated: hasMore
        })
      }
    } else {
      dirCache.set(nodeKey, listing)
    }

    const keys: string[] = []
    for (const e of listing.entries) {
      keys.push(e.iconKey)
      if (e.expandedIconKey) keys.push(e.expandedIconKey)
    }
    requestIcons(keys)
  } catch (err) {
    if (dirReqSeq.get(nodeKey) !== seq) return
    const msg = err instanceof Error ? err.message : String(err || t('directoryLoadFailed'))
    console.error('[File Explorer] loadDirectory failed:', dirPath, err)
    if (isAppend && prevListing && !prevListing.error) {
      showToast(t('loadMoreFailed', msg))
    } else {
      dirCache.set(nodeKey, {
        path: dirPath,
        hostId,
        rootKey: effectiveRootKey,
        entries: [],
        truncated: false,
        totalCount: 0,
        offset: reqOffset,
        nextOffset: reqOffset,
        hasMore: false,
        error: t('loadError', msg)
      })
    }
  } finally {
    if (dirReqSeq.get(nodeKey) === seq) {
      dirLoading.delete(nodeKey)
      dirAppending.delete(nodeKey)
      renderTree()
    }
  }
}

function buildFlatRows(): FlatRow[] {
  const rows: FlatRow[] = []

  if (searchQuery.trim()) {
    if (searchLoading) {
      rows.push({
        kind: 'note',
        key: 'note:searching',
        nodeKey: 'note:searching',
        selectionKey: 'note:searching',
        path: '',
        hostId: LOCAL_HOST_ID,
        parentPath: null,
        parentNodeKey: null,
        rootKey: '',
        rootPath: '',
        depth: 0,
        isDir: false,
        name: '',
        size: 0,
        mtimeMs: 0,
        workspaceId: null,
        relativeToWorkspace: null,
        noteText: t('searching')
      })
      return rows
    }
    if (searchError) {
      rows.push({
        kind: 'note',
        key: 'note:search-error',
        nodeKey: 'note:search-error',
        selectionKey: 'note:search-error',
        path: '',
        hostId: LOCAL_HOST_ID,
        parentPath: null,
        parentNodeKey: null,
        rootKey: '',
        rootPath: '',
        depth: 0,
        isDir: false,
        name: '',
        size: 0,
        mtimeMs: 0,
        workspaceId: null,
        relativeToWorkspace: null,
        noteText: searchError,
        noteAction: 'retry'
      })
      return rows
    }
    if (searchMatches.length === 0) {
      rows.push({
        kind: 'note',
        key: 'note:no-match',
        nodeKey: 'note:no-match',
        selectionKey: 'note:no-match',
        path: '',
        hostId: LOCAL_HOST_ID,
        parentPath: null,
        parentNodeKey: null,
        rootKey: '',
        rootPath: '',
        depth: 0,
        isDir: false,
        name: '',
        size: 0,
        mtimeMs: 0,
        workspaceId: null,
        relativeToWorkspace: null,
        noteText: t('noMatches')
      })
      return rows
    }

    for (const m of searchMatches) {
      const nodeKey = makeNodeKey(m.hostId, m.path)
      const parentPath = getParentPath(m.path, m.hostId)
      const selectionKey = makeRowSelectionKey(m.rootKey, nodeKey)
      rows.push({
        kind: 'entry',
        key: `search:${selectionKey}`,
        nodeKey,
        selectionKey,
        path: m.path,
        hostId: m.hostId,
        hostLabel: m.hostLabel,
        parentPath,
        parentNodeKey: parentPath ? makeNodeKey(m.hostId, parentPath) : null,
        rootKey: m.rootKey,
        rootPath: m.rootPath,
        depth: 0,
        isDir: m.isDir,
        name: m.name,
        size: m.size,
        mtimeMs: m.mtimeMs,
        iconKey: m.iconKey,
        workspaceId: m.workspaceId,
        relativeToWorkspace: m.relativeToWorkspace,
        entry: {
          name: m.name,
          path: m.path,
          hostId: m.hostId,
          rootKey: m.rootKey,
          isDir: m.isDir,
          isSymlink: false,
          size: m.size,
          mtimeMs: m.mtimeMs,
          iconKey: m.iconKey,
          workspaceId: m.workspaceId,
          relativeToWorkspace: m.relativeToWorkspace
        },
        noteText: m.relativePath !== m.name ? m.relativePath : undefined
      })
    }

    if (searchTruncated) {
      rows.push({
        kind: 'note',
        key: 'note:search-truncated',
        nodeKey: 'note:search-truncated',
        selectionKey: 'note:search-truncated',
        path: '',
        hostId: LOCAL_HOST_ID,
        parentPath: null,
        parentNodeKey: null,
        rootKey: '',
        rootPath: '',
        depth: 0,
        isDir: false,
        name: '',
        size: 0,
        mtimeMs: 0,
        workspaceId: null,
        relativeToWorkspace: null,
        noteText: t('searchTruncated')
      })
    }
    return rows
  }

  const walkChildren = (dirPath: string, root: MountedRoot, depth: number): void => {
    const dirNodeKey = makeNodeKey(root.hostId, dirPath)
    const dirScopeKey = makeRowSelectionKey(root.rootKey, dirNodeKey)

    if (
      inlineCreate &&
      inlineCreate.parentNodeKey === dirNodeKey &&
      (!inlineCreate.rootKey || inlineCreate.rootKey === root.rootKey)
    ) {
      rows.push({
        kind: 'inline-create',
        key: `create:${dirScopeKey}`,
        nodeKey: `create:${dirNodeKey}`,
        selectionKey: `create:${dirScopeKey}`,
        path: `${dirPath}/__new__`,
        hostId: root.hostId,
        hostLabel: root.hostLabel,
        sshTarget: root.sshTarget,
        parentPath: dirPath,
        parentNodeKey: dirNodeKey,
        rootKey: root.rootKey,
        rootPath: root.path,
        depth,
        isDir: inlineCreate.isDir,
        name: '',
        size: 0,
        mtimeMs: 0,
        workspaceId: null,
        relativeToWorkspace: null,
        createIsDir: inlineCreate.isDir
      })
    }

    if (dirLoading.has(dirNodeKey) && !dirCache.has(dirNodeKey)) {
      rows.push({
        kind: 'note',
        key: `loading:${dirScopeKey}`,
        nodeKey: dirNodeKey,
        selectionKey: `loading:${dirScopeKey}`,
        path: dirPath,
        hostId: root.hostId,
        hostLabel: root.hostLabel,
        sshTarget: root.sshTarget,
        parentPath: dirPath,
        parentNodeKey: dirNodeKey,
        rootKey: root.rootKey,
        rootPath: root.path,
        depth,
        isDir: false,
        name: '',
        size: 0,
        mtimeMs: 0,
        workspaceId: null,
        relativeToWorkspace: null,
        noteText: isRemoteHostId(root.hostId) ? t('connecting') : t('loading')
      })
      return
    }

    const listing = dirCache.get(dirNodeKey)
    if (!listing) return

    if (listing.error) {
      rows.push({
        kind: 'note',
        key: `err:${dirScopeKey}`,
        nodeKey: dirNodeKey,
        selectionKey: `err:${dirScopeKey}`,
        path: dirPath,
        hostId: root.hostId,
        hostLabel: root.hostLabel,
        sshTarget: root.sshTarget,
        parentPath: dirPath,
        parentNodeKey: dirNodeKey,
        rootKey: root.rootKey,
        rootPath: root.path,
        depth,
        isDir: false,
        name: '',
        size: 0,
        mtimeMs: 0,
        workspaceId: null,
        relativeToWorkspace: null,
        noteText: listing.error,
        noteAction: 'retry'
      })
      return
    }

    if (listing.entries.length === 0 && !(inlineCreate && inlineCreate.parentNodeKey === dirNodeKey)) {
      rows.push({
        kind: 'note',
        key: `empty:${dirScopeKey}`,
        nodeKey: dirNodeKey,
        selectionKey: `empty:${dirScopeKey}`,
        path: dirPath,
        hostId: root.hostId,
        hostLabel: root.hostLabel,
        sshTarget: root.sshTarget,
        parentPath: dirPath,
        parentNodeKey: dirNodeKey,
        rootKey: root.rootKey,
        rootPath: root.path,
        depth,
        isDir: false,
        name: '',
        size: 0,
        mtimeMs: 0,
        workspaceId: null,
        relativeToWorkspace: null,
        noteText: t('emptyFolder')
      })
      return
    }

    for (const entry of listing.entries) {
      const entryNodeKey = makeNodeKey(root.hostId, entry.path)
      const selectionKey = makeRowSelectionKey(root.rootKey, entryNodeKey)
      const isExpanded = entry.isDir && expandedKeys.has(entryNodeKey)
      rows.push({
        kind: 'entry',
        key: `entry:${selectionKey}`,
        nodeKey: entryNodeKey,
        selectionKey,
        path: entry.path,
        hostId: root.hostId,
        hostLabel: root.hostLabel,
        sshTarget: root.sshTarget,
        parentPath: dirPath,
        parentNodeKey: dirNodeKey,
        rootKey: root.rootKey,
        rootPath: root.path,
        depth,
        isDir: entry.isDir,
        name: entry.name,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        iconKey: isExpanded && entry.expandedIconKey ? entry.expandedIconKey : entry.iconKey,
        expandedIconKey: entry.expandedIconKey,
        workspaceId: entry.workspaceId,
        relativeToWorkspace: entry.relativeToWorkspace,
        entry
      })

      if (isExpanded) {
        walkChildren(entry.path, root, depth + 1)
      }
    }

    const hasMore = listing.hasMore ?? listing.truncated
    if (hasMore) {
      const remaining = Math.max(0, listing.totalCount - listing.entries.length)
      rows.push({
        kind: 'note',
        key: `more:${dirScopeKey}`,
        nodeKey: dirNodeKey,
        selectionKey: `more:${dirScopeKey}`,
        path: dirPath,
        hostId: root.hostId,
        hostLabel: root.hostLabel,
        sshTarget: root.sshTarget,
        parentPath: dirPath,
        parentNodeKey: dirNodeKey,
        rootKey: root.rootKey,
        rootPath: root.path,
        depth,
        isDir: false,
        name: '',
        size: 0,
        mtimeMs: 0,
        workspaceId: null,
        relativeToWorkspace: null,
        noteText: dirAppending.has(dirNodeKey)
          ? t('loadingMore')
          : t('loadMore', remaining),
        noteAction: 'load-more'
      })
    }
  }

  for (const root of roots) {
    const isExpanded = expandedKeys.has(root.rootKey)
    const rootSelKey = makeRowSelectionKey(root.rootKey, root.rootKey)
    rows.push({
      kind: 'root',
      key: `root:${root.rootKey}`,
      nodeKey: root.rootKey,
      selectionKey: rootSelKey,
      path: root.path,
      hostId: root.hostId,
      hostLabel: root.hostLabel,
      sshTarget: root.sshTarget,
      parentPath: null,
      parentNodeKey: null,
      rootKey: root.rootKey,
      rootPath: root.path,
      depth: 0,
      isDir: true,
      name: root.name,
      size: 0,
      mtimeMs: 0,
      iconKey: isExpanded && root.expandedIconKey ? root.expandedIconKey : root.iconKey,
      expandedIconKey: root.expandedIconKey,
      workspaceId: root.workspaceId,
      relativeToWorkspace: null,
      root
    })
    if (isExpanded) {
      walkChildren(root.path, root, 1)
    }
  }

  return rows
}

function getActiveGuideScope(): { parentPath: string | null; hostId: string | null; rootKey: string | null; depth: number } {
  return computeActiveGuideScope(flatRows, selectedKey, expandedKeys, Boolean(searchQuery.trim()))
}

/** 原地切换文件树选中态与缩进参考线高亮，绝不销毁或重建 DOM 节点。 */
function updateSelectionInPlace(nextKey: string | null): void {
  if (nextKey !== selectedKey) openInOrcaCoordinator.cancel()
  selectedKey = nextKey
  updateTreeSelectionInPlace(treeContainerEl, flatRows, selectedKey, expandedKeys, Boolean(searchQuery.trim()))
}

function resolveRowFromElement(rowEl: TreeElementLike): FlatRow | null {
  const idxStr = rowEl.dataset?.rowIndex
  const selectionKey = rowEl.dataset?.selectionKey
  const nodeKey = rowEl.dataset?.nodeKey
  if (idxStr !== undefined) {
    const idx = Number(idxStr)
    if (Number.isInteger(idx) && idx >= 0 && idx < flatRows.length) {
      const candidate = flatRows[idx]
      if (candidate && (!selectionKey || candidate.selectionKey === selectionKey)) {
        return candidate
      }
    }
  }
  if (selectionKey) {
    const bySel = flatRows.find((r) => (r.kind === 'entry' || r.kind === 'root') && r.selectionKey === selectionKey)
    if (bySel) return bySel
  }
  if (!nodeKey) return null
  return flatRows.find((r) => (r.kind === 'entry' || r.kind === 'root') && r.nodeKey === nodeKey) ?? null
}

function renderTree(force = false): void {
  // 正在行内新建或重命名时，后台目录刷新暂缓整树重绘以保护用户正在输入的草稿；编辑结束/取消时会以 force=true 刷出最新树
  if (!force && (inlineCreate !== null || renamingKey !== null) && treeContainerEl.querySelector('.inline-input')) {
    return
  }

  renderedTreeLocale = settings.locale
  const hasRoots = roots.length > 0
  emptyStateEl.hidden = hasRoots
  treeScrollEl.hidden = !hasRoots
  btnToggleHiddenEl.setAttribute('aria-pressed', String(settings.showHiddenFiles))

  if (!hasRoots) {
    flatRows = []
    treeContainerEl.innerHTML = ''
    return
  }

  flatRows = buildFlatRows()
  const activeScope = getActiveGuideScope()
  const frag = document.createDocumentFragment()
  const missingIconKeys: string[] = []

  for (let rowIndex = 0; rowIndex < flatRows.length; rowIndex++) {
    const row = flatRows[rowIndex]
    if (row.kind === 'note') {
      const noteEl = document.createElement('div')
      noteEl.className = 'tree-note'
      noteEl.style.paddingLeft = `${BASE_LEFT_PAD + row.depth * INDENT_STEP + 16}px`
      if (row.noteAction === 'load-more') {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'tree-note-btn'
        btn.textContent = row.noteText ?? ''
        btn.disabled = dirAppending.has(row.nodeKey)
        btn.addEventListener('click', () => {
          const cur = dirCache.get(row.nodeKey)
          const nextOffset = cur?.nextOffset ?? cur?.entries.length ?? 0
          void loadDirectory(row.path, {
            hostId: row.hostId,
            rootKey: row.rootKey,
            sshTarget: row.sshTarget,
            force: true,
            append: true,
            offset: nextOffset
          })
        })
        noteEl.appendChild(btn)
      } else if (row.noteAction === 'retry') {
        noteEl.classList.add('tree-note-error')
        const textSpan = document.createElement('span')
        textSpan.className = 'tree-note-text'
        textSpan.textContent = row.noteText ?? t('loadFailed')
        textSpan.title = row.noteText ?? t('loadFailed')
        noteEl.appendChild(textSpan)

        const retryBtn = document.createElement('button')
        retryBtn.type = 'button'
        retryBtn.className = 'tree-note-btn tree-note-retry'
        retryBtn.textContent = t('retry')
        retryBtn.addEventListener('click', () => {
          if (row.key === 'note:search-error') {
            void runSearch(searchQuery)
            return
          }
          dirCache.delete(row.nodeKey)
          bumpDirReqSeq(row.nodeKey)
          renderTree()
          void loadDirectory(row.path, {
            hostId: row.hostId,
            rootKey: row.rootKey,
            sshTarget: row.sshTarget,
            force: true
          })
        })
        noteEl.appendChild(retryBtn)
      } else {
        noteEl.textContent = row.noteText ?? ''
      }
      frag.appendChild(noteEl)
      continue
    }

    const isRemote = isRemoteHostId(row.hostId)
    const rowEl = document.createElement('div')
    rowEl.className = 'tree-row'
    if (row.kind === 'root') rowEl.classList.add('root-row')
    if (row.root && !row.root.exists) rowEl.classList.add('missing-row')
    if (row.selectionKey === selectedKey && row.kind !== 'inline-create') rowEl.classList.add('selected')
    rowEl.dataset.path = row.path
    rowEl.dataset.nodeKey = row.nodeKey
    rowEl.dataset.rootKey = row.rootKey
    rowEl.dataset.selectionKey = row.selectionKey
    rowEl.dataset.hostId = row.hostId
    rowEl.dataset.kind = row.kind
    rowEl.dataset.rowIndex = String(rowIndex)
    rowEl.setAttribute('role', 'treeitem')
    if (row.isDir) {
      rowEl.setAttribute('aria-expanded', String(expandedKeys.has(row.nodeKey)))
    }
    rowEl.title = isRemote ? formatSshCopyPath(row.sshTarget, row.hostLabel, row.path) : row.path
    rowEl.style.paddingLeft = `${BASE_LEFT_PAD + row.depth * INDENT_STEP}px`

    // 缩进参考线：每级 12px，仅鼠标停在树区域时显示，选中级 20%
    if (!searchQuery.trim() && row.depth > 0) {
      for (let d = 0; d < row.depth; d++) {
        const guide = document.createElement('span')
        guide.className = 'indent-guide'
        guide.dataset.guideDepth = String(d)
        guide.style.left = `${BASE_LEFT_PAD + d * INDENT_STEP + 8}px`
        const rootMatches = activeScope.rootKey === null || activeScope.rootKey === row.rootKey
        if (
          activeScope.parentPath &&
          rootMatches &&
          activeScope.hostId === row.hostId &&
          d === activeScope.depth &&
          isDescendantPath(row.path, activeScope.parentPath, row.hostId)
        ) {
          guide.classList.add('active')
        }
        rowEl.appendChild(guide)
      }
    }

    // 折叠箭头
    if (row.isDir && !searchQuery.trim()) {
      const chev = document.createElement('span')
      chev.className = 'chevron'
      if (expandedKeys.has(row.nodeKey)) chev.classList.add('expanded')
      chev.innerHTML = SVG_CHEVRON
      rowEl.appendChild(chev)
    } else if (!searchQuery.trim()) {
      const spacer = document.createElement('span')
      spacer.className = 'chevron-spacer'
      rowEl.appendChild(spacer)
    }

    // Material Icon：已挂载根目录、子文件夹与文件均展示 16px Material Icon
    if ((row.kind === 'root' || row.kind === 'entry') && row.iconKey) {
      const img = document.createElement('img')
      img.className = 'node-icon'
      img.alt = ''
      img.dataset.iconKey = row.iconKey
      const cached = iconCache.get(row.iconKey)
      if (cached) {
        img.src = cached
      } else {
        img.hidden = true
        missingIconKeys.push(row.iconKey)
      }
      rowEl.appendChild(img)
    }

    // 行内新建输入（仅本地目录）
    if (row.kind === 'inline-create') {
      const input = document.createElement('input')
      input.type = 'text'
      input.className = 'inline-input'
      input.placeholder = row.createIsDir ? t('newFolderName') : t('newFileName')
      let settled = false
      const finish = async (commit: boolean) => {
        if (settled) return
        settled = true
        const val = input.value.trim()
        const parent = row.parentPath
        const rootKey = row.rootKey
        const isDir = Boolean(row.createIsDir)
        inlineCreate = null
        if (!commit || !val || !parent) {
          renderTree(true)
          treeScrollEl.focus()
          return
        }
        const res = await requestWorker('explorer.fs.create', {
          parentDir: parent,
          name: val,
          isDir,
          variant,
          rootKey
        })
        if (!res.ok) {
          showToast(res.error ?? t('createFailed'))
          renderTree(true)
          return
        }
        if (res.entry) {
          selectedKey = makeRowSelectionKey(rootKey, makeNodeKey(res.entry.hostId, res.entry.path))
        }
        await loadDirectory(parent, { hostId: LOCAL_HOST_ID, rootKey, force: true })
        renderTree(true)
        treeScrollEl.focus()
      }
      input.addEventListener('keydown', (e) => {
        e.stopPropagation()
        if (e.key === 'Enter') {
          e.preventDefault()
          void finish(true)
        } else if (e.key === 'Escape') {
          e.preventDefault()
          void finish(false)
        }
      })
      input.addEventListener('blur', () => {
        void finish(false)
      })
      rowEl.appendChild(input)
      frag.appendChild(rowEl)
      queueMicrotask(() => {
        input.scrollIntoView({ block: 'nearest' })
        input.focus()
      })
      continue
    }

    // 行内重命名输入（仅本地项，按 selectionKey 精确匹配当前视觉行）
    if (row.kind === 'entry' && !isRemote && renamingKey === row.selectionKey) {
      const input = document.createElement('input')
      input.type = 'text'
      input.className = 'inline-input'
      input.value = row.name
      let settled = false
      const finish = async (commit: boolean) => {
        if (settled) return
        settled = true
        const val = input.value.trim()
        const target = row.path
        const parent = row.parentPath
        const rootKey = row.rootKey
        renamingKey = null
        if (!commit || !val || val === row.name) {
          renderTree(true)
          treeScrollEl.focus()
          return
        }
        const res = await requestWorker('explorer.fs.rename', {
          targetPath: target,
          newName: val,
          variant,
          rootKey
        })
        if (!res.ok) {
          showToast(res.error ?? t('renameFailed'))
          renderTree(true)
          return
        }
        let migratedDirPaths: string[] = []
        if (res.entry) {
          const nextNodeKey = makeNodeKey(res.entry.hostId, res.entry.path)
          selectedKey = makeRowSelectionKey(rootKey, nextNodeKey)
          if (row.isDir) {
            migratedDirPaths = migrateExpandedKeysOnRename(expandedKeys, res.entry.hostId, target, res.entry.path)
            clearDirCacheMatching((key) => {
              const parsed = parseNodeKey(key)
              return parsed.hostId === res.entry!.hostId && isDescendantPath(parsed.path, target, res.entry!.hostId)
            })
            if (migratedDirPaths.length > 0) {
              scheduleSaveExpanded()
            }
          }
        }
        const reloadJobs: Array<Promise<void>> = []
        if (parent) {
          reloadJobs.push(loadDirectory(parent, { hostId: LOCAL_HOST_ID, rootKey, force: true }))
        }
        for (const migratedPath of migratedDirPaths) {
          reloadJobs.push(loadDirectory(migratedPath, { hostId: LOCAL_HOST_ID, rootKey, force: true }))
        }
        await Promise.all(reloadJobs)
        if (searchQuery.trim()) {
          await runSearch(searchQuery)
        } else {
          renderTree(true)
        }
        treeScrollEl.focus()
      }
      input.addEventListener('keydown', (e) => {
        e.stopPropagation()
        if (e.key === 'Enter') {
          e.preventDefault()
          void finish(true)
        } else if (e.key === 'Escape') {
          e.preventDefault()
          void finish(false)
        }
      })
      input.addEventListener('blur', () => {
        void finish(false)
      })
      rowEl.appendChild(input)
      frag.appendChild(rowEl)
      queueMicrotask(() => {
        input.focus()
        const dotIdx = row.isDir ? -1 : row.name.lastIndexOf('.')
        input.setSelectionRange(0, dotIdx > 0 ? dotIdx : row.name.length)
      })
      continue
    }

    // 名称（SSH 根目录在目录名右侧显示 12px 55% 前景色纯文字 `@主机名`，无胶囊无背景）
    if (row.kind === 'root' && isRemote && row.hostLabel) {
      const groupEl = document.createElement('span')
      groupEl.className = 'root-label-group'

      const labelEl = document.createElement('span')
      labelEl.className = 'row-label'
      labelEl.textContent = row.name
      groupEl.appendChild(labelEl)

      const hostTagEl = document.createElement('span')
      hostTagEl.className = 'root-host-tag'
      hostTagEl.textContent = `@${row.hostLabel}`
      groupEl.appendChild(hostTagEl)

      rowEl.appendChild(groupEl)
    } else {
      const labelEl = document.createElement('span')
      labelEl.className = 'row-label'
      labelEl.textContent = row.name
      rowEl.appendChild(labelEl)
    }

    if (row.kind === 'root' && row.root?.pinned) {
      const pinWrap = document.createElement('span')
      pinWrap.innerHTML = SVG_PIN
      pinWrap.title = t('pinned')
      rowEl.appendChild(pinWrap)
    }

    // 搜索模式展示相对路径
    if (searchQuery.trim() && row.noteText) {
      const subEl = document.createElement('span')
      subEl.className = 'row-subpath'
      subEl.textContent = row.noteText
      rowEl.appendChild(subEl)
    }

    // 文件次要信息：大小与修改时间，仅悬停或选中时出现
    if (row.kind === 'entry' && !row.isDir && !searchQuery.trim()) {
      const metaEl = document.createElement('span')
      metaEl.className = 'row-meta'
      const dateStr = formatDateShort(row.mtimeMs)
      metaEl.textContent = dateStr ? `${formatSize(row.size)} · ${dateStr}` : formatSize(row.size)
      rowEl.appendChild(metaEl)
    }

    // 行尾操作按钮（默认隐藏，hover/selected 120ms ease-out 淡入）
    const actionsEl = document.createElement('span')
    actionsEl.className = 'row-actions'

    if (row.kind === 'root') {
      if (!isRemote) {
        actionsEl.appendChild(
          makeRowActionBtn(SVG_NEW_FILE, t('createFileHere'), () => {
            void startInlineCreate(row.path, row.nodeKey, row.rootKey, false)
          })
        )
      }
      actionsEl.appendChild(
        makeRowActionBtn(SVG_REFRESH, t('refreshFolder'), () => {
          void refreshBranch(row.path, row.hostId, row.rootKey, row.sshTarget)
        })
      )
      if (!isRemote) {
        actionsEl.appendChild(
          makeRowActionBtn(SVG_FINDER, fileManagerActionLabel(), () => {
            void requestWorker('explorer.reveal.finder', { path: row.path })
          })
        )
      }
      actionsEl.appendChild(
        makeRowActionBtn(
          SVG_REMOVE,
          isRemote ? t('unmountRemote') : t('unmountLocal'),
          () => {
            void removeMountedRoot(row.rootKey, row.hostId, row.path)
          }
        )
      )
    } else if (row.kind === 'entry' && !row.isDir) {
      // 文件行严格保持最多 2 个极简悬停按钮：眼睛（空格快速预览/面板预览）+ 外链箭头（Orca 原生打开）
      const previewTitle = isMacPlatform() ? t('quickLookSpace') : t('inlineSpace')
      actionsEl.appendChild(
        makeRowActionBtn(SVG_EYE, previewTitle, () => {
          updateSelectionInPlace(row.selectionKey)
          void triggerSpacePreview(row)
        })
      )
      actionsEl.appendChild(
        makeRowActionBtn(SVG_OPEN_ORCA, t('nativeDoubleClick'), () => {
          updateSelectionInPlace(row.selectionKey)
          void triggerPrimaryFileOpen(row)
        })
      )
    }

    if (actionsEl.childNodes.length > 0) {
      rowEl.appendChild(actionsEl)
    }

    // 支持拖拽路径到聊天输入框（事件由父容器 treeContainerEl 统一委托处理）
    rowEl.draggable = true

    frag.appendChild(rowEl)
  }

  treeContainerEl.replaceChildren(frag)
  if (missingIconKeys.length > 0) {
    requestIcons(missingIconKeys)
  }
}

function makeRowActionBtn(svg: string, title: string, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'row-action-btn'
  btn.title = title
  btn.setAttribute('aria-label', title)
  btn.innerHTML = svg
  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    onClick()
  })
  return btn
}

async function toggleDirectory(row: Pick<FlatRow, 'path' | 'nodeKey' | 'hostId' | 'rootKey' | 'sshTarget'>): Promise<void> {
  if (expandedKeys.has(row.nodeKey)) {
    expandedKeys.delete(row.nodeKey)
    scheduleSaveExpanded()
    renderTree()
    return
  }
  expandedKeys.add(row.nodeKey)
  scheduleSaveExpanded()
  renderTree()
  await loadDirectory(row.path, {
    hostId: row.hostId,
    rootKey: row.rootKey,
    sshTarget: row.sshTarget,
    force: false
  })
}

async function startInlineCreate(
  parentDir: string,
  parentNodeKey: string,
  rootKey: string,
  isDir: boolean
): Promise<void> {
  // 搜索状态下触发新建：先清空搜索退出搜索模式，并展开祖先链确保行内输入框可见且不锁死键盘
  const wasSearching = Boolean(searchQuery.trim())
  if (wasSearching) {
    if (searchTimer !== null) {
      window.clearTimeout(searchTimer)
      searchTimer = null
    }
    searchSeq++
    searchQuery = ''
    searchInputEl.value = ''
    clearSearchBtnEl.hidden = true
    searchLoading = false
    searchMatches = []
    searchTruncated = false
    searchError = null
  }

  const targetRoot = findRootByKey(rootKey) ?? findContainingRootForNodeKey(parentNodeKey)
  const effectiveRootKey = targetRoot?.rootKey ?? rootKey
  const ancestorsToLoad: string[] = []
  let curPath: string | null = parentDir
  const rootPath = targetRoot?.path ?? null

  while (curPath) {
    const curKey = makeNodeKey(LOCAL_HOST_ID, curPath)
    if (!expandedKeys.has(curKey)) {
      expandedKeys.add(curKey)
    }
    ancestorsToLoad.push(curPath)
    if (!rootPath || curPath === rootPath || !isDescendantPath(curPath, rootPath, LOCAL_HOST_ID)) {
      break
    }
    const nextParent = getParentPath(curPath, LOCAL_HOST_ID)
    if (!nextParent || nextParent === curPath) break
    curPath = nextParent
  }

  scheduleSaveExpanded()
  await Promise.all(
    ancestorsToLoad.map((dir) => loadDirectory(dir, { hostId: LOCAL_HOST_ID, rootKey: effectiveRootKey, force: false }))
  )
  inlineCreate = { parentDir, parentNodeKey, rootKey: effectiveRootKey, isDir }
  renderTree(true)
  if (wasSearching) {
    void ensureExpandedDirectoriesLoaded(false)
  }
}

async function refreshBranch(
  rootOrDir: string,
  hostId: string,
  rootKey: string,
  sshTarget?: string
): Promise<void> {
  const branchNodeKey = makeNodeKey(hostId, rootOrDir)
  const toReload: Array<{ path: string; hostId: string; rootKey: string; sshTarget?: string }> = []

  for (const key of Array.from(dirCache.keys())) {
    const parsed = parseNodeKey(key)
    if (parsed.hostId === hostId && isDescendantPath(parsed.path, rootOrDir, hostId)) {
      dirCache.delete(key)
      bumpDirReqSeq(key)
      if (expandedKeys.has(key)) {
        toReload.push({ path: parsed.path, hostId, rootKey, sshTarget })
      }
    }
  }
  if ((isRemoteHostId(hostId) || expandedKeys.has(branchNodeKey)) && !toReload.some((item) => item.path === rootOrDir)) {
    toReload.push({ path: rootOrDir, hostId, rootKey, sshTarget })
  }
  renderTree()
  await Promise.all(
    toReload.map((item, index) =>
      loadDirectory(item.path, {
        hostId: item.hostId,
        rootKey: item.rootKey,
        sshTarget: item.sshTarget,
        refresh: index === 0 && isRemoteHostId(hostId),
        force: true
      })
    )
  )
}

async function refreshAll(localOnly = false, refresh = false): Promise<void> {
  const beforeRefresh = settingsChangeCount
  const initState = await requestWorker('explorer.init', { variant, refresh, systemLocale: navigator.language })
  platform = initState.platform || platform
  roots = initState.roots
  if (beforeRefresh === settingsChangeCount) panelSettings.receive(initState.settings)
  sshHosts = initState.sshHosts ?? []
  activeQuickLookKey = initState.quickLookPath
  syncManualHostSelect()
  requestRootIcons(roots)

  if (localOnly) {
    clearDirCacheMatching((_key, listing) => !isRemoteHostId(listing.hostId))
  } else {
    clearDirCacheMatching()
  }

  if (searchQuery.trim()) {
    await runSearch(searchQuery)
    return
  }

  renderTree()
  const expanded = Array.from(expandedKeys)
  const jobs: Array<Promise<void>> = []
  for (const key of expanded) {
    const parsed = parseNodeKey(key)
    if (localOnly && isRemoteHostId(parsed.hostId)) continue
    const root = findContainingRootForNodeKey(key)
    if (!root) continue
    jobs.push(
      loadDirectory(parsed.path, {
        hostId: parsed.hostId,
        rootKey: root.rootKey,
        sshTarget: root.sshTarget,
        force: true
      })
    )
  }
  await Promise.all(jobs)
}

async function removeMountedRoot(rootKey: string, hostId: string, rootPath: string): Promise<void> {
  const res = await requestWorker('explorer.roots.remove', { rootKey, path: rootPath })
  roots = res.roots
  expandedKeys.delete(rootKey)
  for (const key of Array.from(expandedKeys)) {
    const parsed = parseNodeKey(key)
    if (parsed.hostId === hostId && isDescendantPath(parsed.path, rootPath, hostId)) {
      if (!findContainingRootForNodeKey(key)) {
        expandedKeys.delete(key)
      }
    }
  }
  clearDirCacheMatching((key) => {
    const parsed = parseNodeKey(key)
    return parsed.hostId === hostId && isDescendantPath(parsed.path, rootPath, hostId) && !findContainingRootForNodeKey(key)
  })
  if (selectedKey && selectedKey.startsWith(`${rootKey}:::`)) {
    selectedKey = null
  }
  scheduleSaveExpanded()
  renderTree()
  showToast(isRemoteHostId(hostId) ? t('removedRemote') : t('removedLocal'))
}

async function pickAndMountFolder(): Promise<void> {
  const res = await requestWorker('explorer.roots.pick', { variant }, { timeoutMs: 120_000 })
  if (res.cancelled) return
  if (res.error) {
    showToast(res.error)
    return
  }
  roots = res.roots
  requestRootIcons(roots)
  if (res.added) {
    expandedKeys.add(res.added.rootKey)
    selectedKey = makeRowSelectionKey(res.added.rootKey, res.added.rootKey)
    scheduleSaveExpanded()
    renderTree()
    await loadDirectory(res.added.path, {
      hostId: res.added.hostId,
      rootKey: res.added.rootKey,
      sshTarget: res.added.sshTarget,
      force: true
    })
    showToast(t('added', res.added.name))
  } else {
    renderTree()
  }
}

async function addManualPath(
  rawPath: string,
  hostOptions: { hostId?: string; hostLabel?: string; sshTarget?: string } = {}
): Promise<void> {
  const trimmed = rawPath.trim()
  if (!trimmed) return
  const req: PluginRequestInput<'explorer.roots.addPath'> = {
    rawPath: trimmed,
    variant
  }
  if (hostOptions.hostId && isRemoteHostId(hostOptions.hostId)) {
    req.hostId = hostOptions.hostId
    if (hostOptions.hostLabel) req.hostLabel = hostOptions.hostLabel
    if (hostOptions.sshTarget) req.sshTarget = hostOptions.sshTarget
  }

  const res = await requestWorker('explorer.roots.addPath', req)
  if (!res.ok) {
    showToast(res.error ?? t('addFailed'))
    return
  }
  roots = res.roots
  requestRootIcons(roots)
  manualPathInputEl.value = ''
  importDrawerEl.hidden = true
  if (res.added) {
    expandedKeys.add(res.added.rootKey)
    selectedKey = makeRowSelectionKey(res.added.rootKey, res.added.rootKey)
    scheduleSaveExpanded()
    renderTree()
    await loadDirectory(res.added.path, {
      hostId: res.added.hostId,
      rootKey: res.added.rootKey,
      sshTarget: res.added.sshTarget,
      force: true
    })
    const label = res.added.hostLabel ? `${res.added.name} @${res.added.hostLabel}` : res.added.name
    showToast(t('added', label))
  } else {
    renderTree()
  }
}

function syncManualHostSelect(): void {
  const prevValue = manualHostSelectEl.value || LOCAL_HOST_ID
  if (sshHosts.length === 0) {
    manualHostSelectEl.hidden = true
    manualHostSelectEl.replaceChildren(new Option(t('localHost'), LOCAL_HOST_ID))
    manualHostSelectEl.value = LOCAL_HOST_ID
    if (manualPathInputEl.value.trim() === '~') {
      manualPathInputEl.value = ''
    }
    manualPathInputEl.placeholder = t('localPathExample')
    return
  }

  const frag = document.createDocumentFragment()
  const localOpt = document.createElement('option')
  localOpt.value = LOCAL_HOST_ID
  localOpt.textContent = t('localHost')
  frag.appendChild(localOpt)

  for (const host of sshHosts) {
    const opt = document.createElement('option')
    opt.value = host.hostId
    opt.textContent = host.name
    opt.dataset.sshTarget = host.name
    frag.appendChild(opt)
  }

  manualHostSelectEl.replaceChildren(frag)
  manualHostSelectEl.hidden = false
  if (prevValue === LOCAL_HOST_ID || sshHosts.some((h) => h.hostId === prevValue)) {
    manualHostSelectEl.value = prevValue
  } else {
    manualHostSelectEl.value = LOCAL_HOST_ID
    if (manualPathInputEl.value.trim() === '~') {
      manualPathInputEl.value = ''
    }
  }
  updateManualPlaceholder()
}

function updateManualPlaceholder(fromUserSwitch = false): void {
  const isRemote = isRemoteHostId(manualHostSelectEl.value)
  manualPathInputEl.placeholder = isRemote
    ? t('remotePathExample')
    : t('localPathExample')
  if (fromUserSwitch) {
    if (isRemote && manualPathInputEl.value.trim() === '') {
      manualPathInputEl.value = '~'
    } else if (!isRemote && manualPathInputEl.value.trim() === '~') {
      manualPathInputEl.value = ''
    }
  }
}

async function toggleImportDrawer(forceOpen?: boolean): Promise<void> {
  const shouldOpen = forceOpen ?? importDrawerEl.hidden
  importDrawerEl.hidden = !shouldOpen
  if (!shouldOpen) return

  importListEl.innerHTML = `<div class="import-empty">${t('loadingProjects')}</div>`
  try {
    const { items, sshHosts: freshSshHosts } = await requestWorker('explorer.roots.listOrcaProjects', {})
    sshHosts = freshSshHosts ?? sshHosts
    syncManualHostSelect()
    renderImportItems(items)
  } catch {
    importListEl.innerHTML = `<div class="import-empty">${t('projectsFailed')}</div>`
  }
}

function renderImportItems(items: OrcaProjectOption[]): void {
  if (items.length === 0) {
    importListEl.innerHTML = `<div class="import-empty">${t('noProjects')}</div>`
    return
  }

  const frag = document.createDocumentFragment()
  for (const item of items) {
    const isRemote = isRemoteHostId(item.hostId)
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'import-item'
    btn.disabled = item.mounted || !item.exists
    btn.title = isRemote ? formatSshCopyPath(item.sshTarget, item.hostLabel, item.path) : item.path

    const top = document.createElement('div')
    top.className = 'import-item-top'

    const nameSpan = document.createElement('span')
    nameSpan.className = 'import-item-name'
    nameSpan.textContent = item.branch ? `${item.name} (${item.branch})` : item.name
    top.appendChild(nameSpan)

    // 行尾中性色次要文字标注主机名与状态（无彩色徽章）
    const tagSpan = document.createElement('span')
    tagSpan.className = 'import-item-tag'
    const statusText = !item.exists ? t('missing') : item.mounted ? t('mounted') : t('add')
    tagSpan.textContent = isRemote && item.hostLabel ? `${item.hostLabel} · ${statusText}` : statusText
    top.appendChild(tagSpan)

    const pathDiv = document.createElement('div')
    pathDiv.className = 'import-item-path'
    pathDiv.textContent = item.path

    btn.appendChild(top)
    btn.appendChild(pathDiv)

    btn.addEventListener('click', () => {
      void addManualPath(item.path, {
        hostId: item.hostId,
        hostLabel: item.hostLabel,
        sshTarget: item.sshTarget
      })
    })
    frag.appendChild(btn)
  }
  importListEl.replaceChildren(frag)
}

async function navigateBack(): Promise<void> {
  const res = await requestWorker('explorer.nav.back', {})
  if (!res.ok && res.error) {
    showToast(res.error)
  }
}

async function triggerSpacePreview(
  target: Pick<FlatRow, 'path' | 'hostId' | 'hostLabel' | 'sshTarget'> & { size?: number; mtimeMs?: number }
): Promise<void> {
  if (!isMacPlatform()) {
    await openInlinePreview(target)
    return
  }

  const isRemote = isRemoteHostId(target.hostId)
  const logicalKey = makeNodeKey(target.hostId, target.path)
  const willPullRemote = isRemote && activeQuickLookKey !== logicalKey
  if (willPullRemote) {
    showToast(t('fetchingPreview'), 15_000)
  }

  const req: PluginRequestInput<'explorer.quicklook.toggle'> = {
    path: target.path,
    hostId: target.hostId
  }
  if (target.sshTarget) req.sshTarget = target.sshTarget
  if (typeof target.size === 'number' && Number.isFinite(target.size)) req.size = target.size
  if (typeof target.mtimeMs === 'number' && Number.isFinite(target.mtimeMs)) req.mtimeMs = target.mtimeMs

  const res = await requestWorker('explorer.quicklook.toggle', req)
  activeQuickLookKey = res.activePath

  if (res.action === 'cancelled') {
    dismissToastIfMatches(t('fetchingPreview'))
    return
  }
  if (res.action === 'unsupported') {
    dismissToastIfMatches(t('fetchingPreview'))
    await openInlinePreview(target)
    return
  }
  if (res.action === 'error' && res.error) {
    showToast(res.error)
    return
  }
  if (willPullRemote && (res.action === 'opened' || res.action === 'switched')) {
    dismissToastIfMatches(t('fetchingPreview'))
  }
}

type OpenOrcaTarget = Pick<FlatRow, 'path' | 'hostId' | 'hostLabel' | 'sshTarget' | 'rootKey'>

const openInOrcaCoordinator = createOpenInOrcaCoordinator<OpenOrcaTarget>({
  getKey: (target) => makeNodeKey(target.hostId, target.path),
  isRemote: (target) => isRemoteHostId(target.hostId),
  requestOpen: (target, signal) => {
    const req: PluginRequestInput<'explorer.open.orca'> = {
      path: target.path,
      hostId: target.hostId,
      rootKey: target.rootKey
    }
    if (target.sshTarget) req.sshTarget = target.sshTarget
    return requestWorker('explorer.open.orca', req, fileRequestOptions(target.hostId, signal))
  },
  openInlinePreview: (target) => openInlinePreview(target),
  showToast,
  dismissToastIfMatches
})

async function triggerPrimaryFileOpen(
  row: Pick<FlatRow, 'path' | 'hostId' | 'hostLabel' | 'sshTarget' | 'rootKey' | 'workspaceId'>
): Promise<void> {
  await openInOrca(row, true)
}

async function openInOrca(target: OpenOrcaTarget, allowFallbackInline = true): Promise<void> {
  await openInOrcaCoordinator.open(target, allowFallbackInline)
}

async function openWithSystem(absPath: string): Promise<void> {
  const res = await requestWorker('explorer.open.system', { path: absPath })
  if (!res.ok) {
    showToast(res.error ?? t('openFailed'))
  }
}

// ---------- 右键菜单（含本地原地废纸篓二次确认，SSH 隐藏仅本地操作） ----------

function closeContextMenu(): void {
  contextMenuEl.hidden = true
  contextMenuEl.innerHTML = ''
}

function openContextMenuForRow(row: FlatRow, clientX: number, clientY: number): void {
  const items: ContextMenuEntry[] = []
  const isRemote = isRemoteHostId(row.hostId)

  if (row.kind === 'root' && row.root) {
    const root = row.root
    const idx = roots.findIndex((r) => r.rootKey === root.rootKey)
    if (!isRemote) {
      items.push(
        { type: 'item', label: t('newFile'), onSelect: () => startInlineCreate(root.path, root.rootKey, root.rootKey, false) },
        { type: 'item', label: t('newFolder'), onSelect: () => startInlineCreate(root.path, root.rootKey, root.rootKey, true) }
      )
    }
    items.push(
      {
        type: 'item',
        label: t('refresh'),
        onSelect: () => refreshBranch(root.path, root.hostId, root.rootKey, root.sshTarget)
      },
      { type: 'sep' },
      {
        type: 'item',
        label: root.pinned ? t('unpin') : t('pin'),
        onSelect: async () => {
          const res = await requestWorker('explorer.roots.reorder', {
            rootKey: root.rootKey,
            path: root.path,
            action: root.pinned ? 'unpin' : 'pin'
          })
          roots = res.roots
          renderTree()
        }
      },
      {
        type: 'item',
        label: t('moveUp'),
        disabled: idx <= 0 || Boolean(roots[idx - 1]?.pinned) !== Boolean(root.pinned),
        onSelect: async () => {
          const res = await requestWorker('explorer.roots.reorder', {
            rootKey: root.rootKey,
            path: root.path,
            action: 'up'
          })
          roots = res.roots
          renderTree()
        }
      },
      {
        type: 'item',
        label: t('moveDown'),
        disabled: idx < 0 || idx >= roots.length - 1 || Boolean(roots[idx + 1]?.pinned) !== Boolean(root.pinned),
        onSelect: async () => {
          const res = await requestWorker('explorer.roots.reorder', {
            rootKey: root.rootKey,
            path: root.path,
            action: 'down'
          })
          roots = res.roots
          renderTree()
        }
      },
      { type: 'sep' }
    )

    if (isRemote) {
      items.push(
        {
          type: 'item',
          label: t('copyRemotePath'),
          onSelect: () => copyText(root.path, t('remotePath'))
        },
        {
          type: 'item',
          label: t('copySshPath'),
          onSelect: () => copyText(formatSshCopyPath(root.sshTarget, root.hostLabel, root.path), t('sshPath'))
        }
      )
    } else {
      items.push(
        {
          type: 'item',
          label: fileManagerActionLabel(),
          onSelect: () => requestWorker('explorer.reveal.finder', { path: root.path }).then(() => {})
        },
        {
          type: 'item',
          label: t('copyAbsolutePath'),
          onSelect: () => copyText(root.path, t('absolutePath'))
        }
      )
    }

    items.push(
      { type: 'sep' },
      {
        type: 'item',
        label: isRemote ? t('unmountRemote') : t('unmountLocal'),
        onSelect: () => removeMountedRoot(root.rootKey, root.hostId, root.path)
      }
    )
  } else if (row.kind === 'entry') {
    if (isRemote) {
      // SSH 远端节点：隐藏 Finder / 系统默认程序 / 重命名 / 废纸篓等仅本地操作；支持原生打开与 macOS Quick Look
      if (!row.isDir) {
        items.push({
          type: 'item',
          label: t('openInOrca'),
          shortcut: t('doubleClick'),
          onSelect: () => triggerPrimaryFileOpen(row)
        })
        if (isMacPlatform()) {
          items.push(
            {
              type: 'item',
              label: t('quickLook'),
              shortcut: t('spaceKey'),
              onSelect: () => triggerSpacePreview(row)
            },
            {
              type: 'item',
              label: t('previewHere'),
              onSelect: () => openInlinePreview(row)
            }
          )
        } else {
          items.push({
            type: 'item',
            label: t('inlinePreview'),
            shortcut: t('spaceKey'),
            onSelect: () => openInlinePreview(row)
          })
        }
        items.push({ type: 'sep' })
      } else {
        items.push(
          {
            type: 'item',
            label: t('refresh'),
            onSelect: () => refreshBranch(row.path, row.hostId, row.rootKey, row.sshTarget)
          },
          { type: 'sep' }
        )
      }
      items.push(
        {
          type: 'item',
          label: t('copyRemotePath'),
          onSelect: () => copyText(row.path, t('remotePath'))
        },
        {
          type: 'item',
          label: t('copySshPath'),
          onSelect: () => copyText(formatSshCopyPath(row.sshTarget, row.hostLabel, row.path), t('sshPath'))
        }
      )
    } else {
      // 本地节点
      if (!row.isDir) {
        items.push({
          type: 'item',
          label: t('openInOrca'),
          shortcut: t('doubleClick'),
          onSelect: () => triggerPrimaryFileOpen(row)
        })
        if (isMacPlatform()) {
          items.push(
            {
              type: 'item',
              label: t('quickLook'),
              shortcut: t('spaceKey'),
              onSelect: () => triggerSpacePreview(row)
            },
            {
              type: 'item',
              label: t('previewHere'),
              onSelect: () => openInlinePreview(row)
            }
          )
        } else {
          items.push({
            type: 'item',
            label: t('previewHere'),
            shortcut: t('spaceKey'),
            onSelect: () => openInlinePreview(row)
          })
        }
        items.push(
          {
            type: 'item',
            label: t('openDefaultApp'),
            onSelect: () => openWithSystem(row.path)
          },
          { type: 'sep' }
        )
      } else {
        items.push(
          {
            type: 'item',
            label: t('newFile'),
            onSelect: () => startInlineCreate(row.path, row.nodeKey, row.rootKey, false)
          },
          {
            type: 'item',
            label: t('newFolder'),
            onSelect: () => startInlineCreate(row.path, row.nodeKey, row.rootKey, true)
          },
          { type: 'sep' }
        )
      }

      items.push(
        {
          type: 'item',
          label: fileManagerActionLabel(),
          onSelect: () => requestWorker('explorer.reveal.finder', { path: row.path }).then(() => {})
        },
        {
          type: 'item',
          label: t('copyAbsolutePath'),
          onSelect: () => copyText(row.path, t('absolutePath'))
        },
        {
          type: 'item',
          label: t('copyMarkdown'),
          onSelect: () => copyText(buildMarkdownLink(row.path, row.name), t('markdownLink'))
        },
        {
          type: 'item',
          label: t('rename'),
          shortcut: 'F2',
          onSelect: () => {
            renamingKey = row.selectionKey
            renderTree(true)
          }
        },
        { type: 'sep' },
        {
          type: 'item',
          id: 'trash',
          label: platform === 'win32' ? t('recycle') : t('trash'),
          danger: true,
          onSelect: async () => {
            const res = await requestWorker('explorer.fs.trash', { targetPath: row.path })
            if (!res.ok) {
              showToast(res.error ?? t('trashFailed'))
              return
            }
            if (selectedKey === row.selectionKey) {
              selectedKey = row.parentNodeKey ? makeRowSelectionKey(row.rootKey, row.parentNodeKey) : null
            }
            for (const key of Array.from(expandedKeys)) {
              const parsed = parseNodeKey(key)
              if (parsed.hostId === LOCAL_HOST_ID && isDescendantPath(parsed.path, row.path, LOCAL_HOST_ID)) {
                expandedKeys.delete(key)
              }
            }
            clearDirCacheMatching((key) => {
              const parsed = parseNodeKey(key)
              return parsed.hostId === LOCAL_HOST_ID && isDescendantPath(parsed.path, row.path, LOCAL_HOST_ID)
            })
            scheduleSaveExpanded()
            if (row.parentPath) {
              await loadDirectory(row.parentPath, {
                hostId: LOCAL_HOST_ID,
                rootKey: row.rootKey,
                force: true
              })
            } else {
              await refreshAll(true)
            }
            if (searchQuery.trim()) {
              await runSearch(searchQuery)
            }
            showToast(
              platform === 'win32' ? t('recycled', row.name) : t('trashed', row.name)
            )
          }
        }
      )
    }
  }

  renderContextMenu(items, clientX, clientY)
}

function renderContextMenu(items: ContextMenuEntry[], x: number, y: number): void {
  const frag = document.createDocumentFragment()

  for (const item of items) {
    if (item.type === 'sep') {
      const sep = document.createElement('div')
      sep.className = 'menu-sep'
      sep.setAttribute('role', 'separator')
      frag.appendChild(sep)
      continue
    }

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'menu-item'
    btn.setAttribute('role', 'menuitem')
    if (item.danger) btn.classList.add('danger')
    if (item.disabled) btn.disabled = true
    if (item.title) btn.title = item.title

    const labelSpan = document.createElement('span')
    labelSpan.textContent = item.label ?? ''
    btn.appendChild(labelSpan)

    if (item.shortcut) {
      const keySpan = document.createElement('span')
      keySpan.className = 'menu-shortcut'
      keySpan.textContent = item.shortcut
      btn.appendChild(keySpan)
    }

    if (item.id === 'trash') {
      let armed = false
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        if (!armed) {
          // 原地变为确认文案，再点一次执行，不弹额外确认框
          armed = true
          btn.classList.add('armed')
          labelSpan.textContent = platform === 'win32' ? t('confirmRecycle') : t('confirmTrash')
          return
        }
        closeContextMenu()
        void item.onSelect?.()
      })
    } else {
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        if (item.disabled) return
        closeContextMenu()
        void item.onSelect?.()
      })
    }

    frag.appendChild(btn)
  }

  contextMenuEl.replaceChildren(frag)
  contextMenuEl.hidden = false

  // 计算安全可视位置，不超出面板边界
  const rect = contextMenuEl.getBoundingClientRect()
  const maxX = Math.max(4, window.innerWidth - rect.width - 6)
  const maxY = Math.max(4, window.innerHeight - rect.height - 6)
  contextMenuEl.style.left = `${Math.min(x, maxX)}px`
  contextMenuEl.style.top = `${Math.min(y, maxY)}px`
}

// ---------- 内嵌预览视图 ----------

async function openInlinePreview(
  target: Pick<FlatRow, 'path' | 'hostId' | 'hostLabel' | 'sshTarget'>
): Promise<void> {
  openInOrcaCoordinator.cancel()
  closeContextMenu()
  previewTarget = target
  activePreview = null
  previewAltMode = false
  treeViewEl.hidden = true
  previewViewEl.hidden = false
  const { head, tail } = splitMiddleEllipsis(target.path.split('/').pop() || target.path)
  previewNameHeadEl.textContent = head
  previewNameTailEl.textContent = tail
  previewTitleGroupEl.title = target.path
  for (const control of [previewIconEl, previewModeBtnEl, previewQuickLookBtnEl, previewOrcaBtnEl,
    previewSystemBtnEl, previewFinderBtnEl, previewCopyLinkBtnEl]) control.hidden = true
  previewBodyEl.innerHTML = `<div class="preview-banner">${isRemoteHostId(target.hostId) ? t('readingSshPreview') : t('loadingPreview')}</div>`

  await loadInlinePreview(target, true)
}

async function loadInlinePreview(
  target: Pick<FlatRow, 'path' | 'hostId' | 'hostLabel' | 'sshTarget'>,
  focus: boolean
): Promise<void> {
  previewController?.abort()
  const controller = new AbortController()
  previewController = controller
  const seq = ++previewSeq
  try {
    const req: PluginRequestInput<'explorer.preview'> = {
      path: target.path,
      variant,
      hostId: target.hostId
    }
    if (target.sshTarget) req.sshTarget = target.sshTarget
    if (target.hostLabel) req.hostLabel = target.hostLabel

    const payload = await requestWorker('explorer.preview', req, fileRequestOptions(target.hostId, controller.signal))
    if (seq !== previewSeq) return
    activePreview = payload
    requestIcons([payload.iconKey])
    renderPreview()
    if (focus) previewBodyEl.focus()
  } catch (err) {
    if (seq !== previewSeq) return
    const msg = withDetail('previewFailed', err)
    previewBodyEl.innerHTML = `<div class="file-info-view"><div class="file-info-meta">${escapeHtml(msg)}</div></div>`
  }
}

function closeInlinePreview(): void {
  openInOrcaCoordinator.cancel()
  previewController?.abort()
  previewController = undefined
  previewSeq++
  activePreview = null
  previewTarget = null
  previewViewEl.hidden = true
  treeViewEl.hidden = false
  treeScrollEl.focus()
}

function renderPreview(): void {
  if (!activePreview) return
  const p = activePreview
  const isRemote = isRemoteHostId(p.hostId)

  const { head, tail } = splitMiddleEllipsis(p.name)
  previewNameHeadEl.textContent = head
  previewNameTailEl.textContent = tail
  previewTitleGroupEl.title = isRemote ? formatSshCopyPath(p.sshTarget, p.hostLabel, p.path) : p.path

  previewIconEl.dataset.iconKey = p.iconKey
  const iconUri = iconCache.get(p.iconKey)
  if (iconUri) {
    if (previewIconEl.getAttribute('src') !== iconUri) {
      previewIconEl.src = iconUri
    }
    previewIconEl.hidden = false
  } else {
    previewIconEl.hidden = true
    requestIcons([p.iconKey])
  }

  previewQuickLookBtnEl.hidden = !isMacPlatform()
  previewOrcaBtnEl.hidden = false
  previewSystemBtnEl.hidden = isRemote
  previewFinderBtnEl.hidden = isRemote
  previewFinderBtnEl.title = fileManagerActionLabel()
  previewFinderBtnEl.setAttribute('aria-label', fileManagerActionLabel())
  previewCopyLinkBtnEl.hidden = false
  previewCopyLinkBtnEl.title = isRemote ? t('copySshPath') : t('copyMarkdown')
  previewCopyLinkBtnEl.setAttribute('aria-label', isRemote ? t('copySshPath') : t('copyMarkdown'))

  // 模式切换按钮（Markdown 渲染/源码、HTML 安全预览/源码、图片 适应/100%）
  const table = p.language === 'csv' || p.language === 'tsv'
  const json = p.language === 'json' || p.language === 'jsonl'
  if (p.kind === 'code' && (table || json)) {
    previewModeBtnEl.hidden = false
    previewModeBtnEl.textContent = previewAltMode ? (table ? t('table') : t('formatted')) : t('raw')
  } else if (p.kind === 'markdown') {
    previewModeBtnEl.hidden = false
    previewModeBtnEl.textContent = previewAltMode ? t('rendered') : t('source')
  } else if (p.kind === 'html') {
    previewModeBtnEl.hidden = false
    previewModeBtnEl.textContent = previewAltMode ? t('preview') : t('source')
  } else if (p.kind === 'image' && p.dataUri) {
    previewModeBtnEl.hidden = false
    previewModeBtnEl.textContent = previewAltMode ? t('fit') : '100%'
  } else {
    previewModeBtnEl.hidden = true
  }

  if (p.error) {
    previewBodyEl.innerHTML = `<div class="file-info-view"><div class="file-info-meta">${escapeHtml(p.error)}</div></div>`
    return
  }

  if (p.kind === 'image') {
    if (p.tooLarge || !p.dataUri) {
      renderFileInfoView(p, p.tooLargeReason ?? t('imageUnavailable'))
      return
    }
    const wrap = document.createElement('div')
    wrap.className = previewAltMode ? 'preview-image-wrap actual-size' : 'preview-image-wrap'
    const img = document.createElement('img')
    img.className = previewAltMode ? 'preview-image actual' : 'preview-image'
    img.src = p.dataUri
    img.alt = p.name
    wrap.appendChild(img)

    const cap = document.createElement('div')
    cap.className = 'preview-image-caption'
    cap.textContent = p.scaledPreview
      ? t('scaledPreview', formatSize(p.size))
      : `${formatSize(p.size)} · ${formatDateShort(p.mtimeMs)}`
    wrap.appendChild(cap)
    previewBodyEl.replaceChildren(wrap)
    return
  }

  if (p.kind === 'markdown') {
    const frag = document.createDocumentFragment()
    if (p.truncated) {
      const banner = document.createElement('div')
      banner.className = 'preview-banner'
      banner.textContent = t('textExcerpt', formatSize(p.size))
      frag.appendChild(banner)
    }
    if (!previewAltMode) {
      const md = document.createElement('article')
      md.className = 'md-content'
      md.innerHTML = renderMarkdownSafe(p.text ?? '')
      md.addEventListener('click', (e) => {
        const anchor = (e.target as HTMLElement).closest('a')
        if (!anchor) return
        const href = anchor.getAttribute('href') ?? ''
        if (/^(https?:|mailto:)/i.test(href)) {
          e.preventDefault()
          void orca.shell?.openExternal(href)
        }
      })
      frag.appendChild(md)
    } else {
      frag.appendChild(buildCodeViewElement(p.text ?? '', 'markdown'))
    }
    previewBodyEl.replaceChildren(frag)
    return
  }

  if (p.kind === 'html') {
    const frag = document.createDocumentFragment()
    if (p.truncated) {
      const banner = document.createElement('div')
      banner.className = 'preview-banner'
      banner.textContent = t('textExcerpt', formatSize(p.size))
      frag.appendChild(banner)
    }
    if (!previewAltMode) {
      const iframe = document.createElement('iframe')
      iframe.className = 'html-sandbox-frame'
      iframe.setAttribute('sandbox', '')
      const policy = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"
      iframe.srcdoc = `<meta http-equiv="Content-Security-Policy" content="${policy}">` + (p.text ?? '')
      iframe.title = p.name
      frag.appendChild(iframe)
    } else {
      frag.appendChild(buildCodeViewElement(p.text ?? '', 'html'))
    }
    previewBodyEl.replaceChildren(frag)
    return
  }

  if (p.kind === 'code') {
    const frag = document.createDocumentFragment()
    if (p.truncated && (!table || previewAltMode)) {
      const banner = document.createElement('div')
      banner.className = 'preview-banner'
      banner.textContent = t('codeExcerpt', formatSize(p.size))
      frag.appendChild(banner)
    }
    const source = p.text ?? ''
    if (table && !previewAltMode) {
      const view = document.createElement('div')
      const parts = tablePreviewParts(source, p.language!, p.truncated, p.tableSummary)
      const banner = document.createElement('div')
      banner.className = 'preview-banner'
      banner.textContent = parts.label
      view.innerHTML = parts.table
      view.prepend(banner)
      frag.appendChild(view)
    } else {
      const text = json && !previewAltMode ? formatJson(source, p.language!) : source
      frag.appendChild(buildCodeViewElement(text, p.language ?? 'text'))
    }
    previewBodyEl.replaceChildren(frag)
    return
  }

  if (p.kind === 'pdf') {
    renderPdfPreview(p)
    return
  }

  renderFileInfoView(p, t('binaryDetails'))
}

function buildCodeViewElement(source: string, language: string): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'code-view'
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const highlightedLines = highlightCode(source.replace(/\r\n?/g, '\n'), language).split('\n')
  const rowsHtml: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const lineHtml = highlightedLines[i] ?? escapeHtml(lines[i])
    rowsHtml.push(`<tr><td class="code-ln">${i + 1}</td><td class="code-line">${lineHtml || ' '}</td></tr>`)
  }
  wrap.innerHTML = `<table class="code-table"><tbody>${rowsHtml.join('')}</tbody></table>`
  return wrap
}

function renderPdfPreview(p: PreviewPayload): void {
  const isRemote = isRemoteHostId(p.hostId)
  const box = document.createElement('div')
  box.className = 'file-info-view'

  if (p.dataUri) {
    const img = document.createElement('img')
    img.className = 'pdf-thumb'
    img.src = p.dataUri
    img.alt = t('firstPage', p.name)
    box.appendChild(img)
  } else {
    const icon = document.createElement('img')
    icon.className = 'file-info-icon'
    icon.dataset.iconKey = p.iconKey
    icon.alt = ''
    const uri = iconCache.get(p.iconKey)
    if (uri) {
      icon.src = uri
    } else {
      icon.hidden = true
      requestIcons([p.iconKey])
    }
    box.appendChild(icon)
  }

  const meta = document.createElement('div')
  meta.className = 'file-info-meta'
  meta.textContent = t('pdfUpdated', formatSize(p.size), formatDateShort(p.mtimeMs))
  box.appendChild(meta)

  const actions = document.createElement('div')
  actions.className = 'file-info-actions'

  const orcaBtn = document.createElement('button')
  orcaBtn.type = 'button'
  orcaBtn.className = 'primary-btn'
  orcaBtn.textContent = t('openInOrca')
  orcaBtn.addEventListener('click', () =>
    void openInOrca(
      { path: p.path, hostId: p.hostId, hostLabel: p.hostLabel, sshTarget: p.sshTarget, rootKey: '' },
      false
    )
  )
  actions.appendChild(orcaBtn)

  if (isMacPlatform()) {
    const qlBtn = document.createElement('button')
    qlBtn.type = 'button'
    qlBtn.className = 'secondary-btn'
    qlBtn.textContent = t('quickLookTip')
    qlBtn.addEventListener('click', () =>
      void triggerSpacePreview({
        path: p.path,
        hostId: p.hostId,
        hostLabel: p.hostLabel,
        sshTarget: p.sshTarget,
        size: p.size,
        mtimeMs: p.mtimeMs
      })
    )
    actions.appendChild(qlBtn)
  }

  if (!isRemote) {
    const sysBtn = document.createElement('button')
    sysBtn.type = 'button'
    sysBtn.className = 'secondary-btn'
    sysBtn.textContent = t('openSystem')
    sysBtn.addEventListener('click', () => void openWithSystem(p.path))
    actions.appendChild(sysBtn)
  }

  if (actions.childNodes.length > 0) {
    box.appendChild(actions)
  }
  previewBodyEl.replaceChildren(box)
}

function renderFileInfoView(p: PreviewPayload, extraNotice?: string): void {
  const isRemote = isRemoteHostId(p.hostId)
  const box = document.createElement('div')
  box.className = 'file-info-view'

  const icon = document.createElement('img')
  icon.className = 'file-info-icon'
  icon.dataset.iconKey = p.iconKey
  icon.alt = ''
  const uri = iconCache.get(p.iconKey)
  if (uri) {
    icon.src = uri
  } else {
    icon.hidden = true
    requestIcons([p.iconKey])
  }
  box.appendChild(icon)

  const nameEl = document.createElement('div')
  nameEl.className = 'file-info-name'
  nameEl.textContent = p.name
  box.appendChild(nameEl)

  const metaEl = document.createElement('div')
  metaEl.className = 'file-info-meta'
  metaEl.textContent = t('modified', formatSize(p.size), formatDateShort(p.mtimeMs))
  box.appendChild(metaEl)

  if (extraNotice) {
    const notice = document.createElement('div')
    notice.className = 'file-info-meta'
    notice.textContent = extraNotice
    box.appendChild(notice)
  }

  const pathEl = document.createElement('div')
  pathEl.className = 'file-info-path'
  pathEl.textContent = isRemote ? formatSshCopyPath(p.sshTarget, p.hostLabel, p.path) : p.path
  box.appendChild(pathEl)

  const actions = document.createElement('div')
  actions.className = 'file-info-actions'

  const orcaBtn = document.createElement('button')
  orcaBtn.type = 'button'
  orcaBtn.className = 'primary-btn'
  orcaBtn.textContent = t('openInOrca')
  orcaBtn.addEventListener('click', () =>
    void openInOrca(
      { path: p.path, hostId: p.hostId, hostLabel: p.hostLabel, sshTarget: p.sshTarget, rootKey: '' },
      false
    )
  )
  actions.appendChild(orcaBtn)

  if (isMacPlatform()) {
    const qlBtn = document.createElement('button')
    qlBtn.type = 'button'
    qlBtn.className = 'secondary-btn'
    qlBtn.textContent = t('quickLookTip')
    qlBtn.addEventListener('click', () =>
      void triggerSpacePreview({
        path: p.path,
        hostId: p.hostId,
        hostLabel: p.hostLabel,
        sshTarget: p.sshTarget,
        size: p.size,
        mtimeMs: p.mtimeMs
      })
    )
    actions.appendChild(qlBtn)
  }

  if (!isRemote) {
    const sysBtn = document.createElement('button')
    sysBtn.type = 'button'
    sysBtn.className = 'secondary-btn'
    sysBtn.textContent = t('systemApp')
    sysBtn.addEventListener('click', () => void openWithSystem(p.path))
    actions.appendChild(sysBtn)
  }

  if (actions.childNodes.length > 0) {
    box.appendChild(actions)
  }
  previewBodyEl.replaceChildren(box)
}

// ---------- 搜索 ----------

async function runSearch(query: string): Promise<void> {
  const seq = ++searchSeq
  const trimmed = query.trim()
  clearSearchBtnEl.hidden = !trimmed
  searchError = null
  if (!trimmed) {
    searchLoading = false
    searchMatches = []
    searchTruncated = false
    renderTree()
    // 若在搜索期间执行过刷新清缓存，退出搜索时自动补齐展开目录
    void ensureExpandedDirectoriesLoaded(false)
    return
  }

  searchLoading = true
  renderTree()
  try {
    const res = await requestWorker('explorer.search', {
      query: trimmed,
      variant,
      showHidden: settings.showHiddenFiles
    })
    if (seq !== searchSeq) return
    searchMatches = res.matches
    searchTruncated = res.truncated
    requestIcons(res.matches.map((m) => m.iconKey))
  } catch (err) {
    if (seq !== searchSeq) return
    const msg = err instanceof Error ? err.message : String(err || t('searchFailed'))
    console.error('[File Explorer] runSearch failed:', err)
    searchMatches = []
    searchTruncated = false
    searchError = t('searchError', msg)
  } finally {
    if (seq === searchSeq) {
      searchLoading = false
      renderTree()
    }
  }
}

// ---------- 键盘导航 ----------

function selectableRows(): FlatRow[] {
  return flatRows.filter((r) => r.kind === 'root' || r.kind === 'entry')
}

function ensureSelectedVisible(): void {
  if (!selectedKey) return
  const el = treeContainerEl.querySelector<HTMLElement>('.tree-row.selected')
  el?.scrollIntoView({ block: 'nearest' })
}

async function handleTreeKeydown(e: KeyboardEvent): Promise<void> {
  if (renamingKey || inlineCreate) return

  if (e.key === 'Escape') {
    if (!contextMenuEl.hidden) {
      closeContextMenu()
      return
    }
    if (!importDrawerEl.hidden) {
      importDrawerEl.hidden = true
      return
    }
    if (searchQuery) {
      searchQuery = ''
      searchInputEl.value = ''
      void runSearch('')
      return
    }
    void requestWorker('explorer.quicklook.close', {})
    return
  }

  const rows = selectableRows()
  if (rows.length === 0) return

  const curIdx = rows.findIndex((r) => r.selectionKey === selectedKey)
  const curRow = curIdx >= 0 ? rows[curIdx] : null

  if (e.key === 'ArrowDown') {
    e.preventDefault()
    const next = rows[curIdx < 0 ? 0 : Math.min(rows.length - 1, curIdx + 1)]
    if (next) {
      updateSelectionInPlace(next.selectionKey)
      ensureSelectedVisible()
    }
    return
  }

  if (e.key === 'ArrowUp') {
    e.preventDefault()
    const prev = rows[curIdx < 0 ? rows.length - 1 : Math.max(0, curIdx - 1)]
    if (prev) {
      updateSelectionInPlace(prev.selectionKey)
      ensureSelectedVisible()
    }
    return
  }

  if (!curRow) return

  if (e.key === 'ArrowRight' && !searchQuery.trim()) {
    e.preventDefault()
    if (curRow.isDir) {
      if (!expandedKeys.has(curRow.nodeKey)) {
        await toggleDirectory(curRow)
      } else if (
        curIdx + 1 < rows.length &&
        rows[curIdx + 1].rootKey === curRow.rootKey &&
        rows[curIdx + 1].parentNodeKey === curRow.nodeKey
      ) {
        updateSelectionInPlace(rows[curIdx + 1].selectionKey)
        ensureSelectedVisible()
      }
    }
    return
  }

  if (e.key === 'ArrowLeft' && !searchQuery.trim()) {
    e.preventDefault()
    if (curRow.isDir && expandedKeys.has(curRow.nodeKey)) {
      await toggleDirectory(curRow)
    } else if (curRow.parentNodeKey) {
      updateSelectionInPlace(makeRowSelectionKey(curRow.rootKey, curRow.parentNodeKey))
      ensureSelectedVisible()
    }
    return
  }

  if (e.key === ' ' || e.code === 'Space') {
    e.preventDefault()
    if (e.repeat) return
    if (!curRow.isDir) {
      await triggerSpacePreview(curRow)
    }
    return
  }

  if (e.key === 'Enter') {
    e.preventDefault()
    if (curRow.isDir && !searchQuery.trim()) {
      await toggleDirectory(curRow)
    } else if (!curRow.isDir) {
      await triggerPrimaryFileOpen(curRow)
    }
    return
  }

  if (e.key === 'F2') {
    e.preventDefault()
    if (curRow.kind === 'entry' && !isRemoteHostId(curRow.hostId)) {
      renamingKey = curRow.selectionKey
      renderTree(true)
    }
  }
}

// ---------- 全局事件绑定与初始化 ----------

function bindEvents(): void {
  bindSettingsControls()
  btnNavBackEl.addEventListener('click', () => void navigateBack())
  btnAddFolderEl.addEventListener('click', () => {
    importDrawerEl.hidden = true
    void pickAndMountFolder()
  })
  emptyAddBtnEl.addEventListener('click', () => void pickAndMountFolder())
  btnImportOrcaEl.addEventListener('click', () => void toggleImportDrawer())
  emptyImportLinkEl.addEventListener('click', () => void toggleImportDrawer(true))
  closeImportBtnEl.addEventListener('click', () => {
    importDrawerEl.hidden = true
  })

  manualHostSelectEl.addEventListener('change', () => {
    updateManualPlaceholder(true)
  })

  manualPathFormEl.addEventListener('submit', (e) => {
    e.preventDefault()
    const hostId = manualHostSelectEl.value || LOCAL_HOST_ID
    const selectedHost = sshHosts.find((h) => h.hostId === hostId)
    void addManualPath(manualPathInputEl.value, {
      hostId,
      hostLabel: selectedHost?.name,
      sshTarget: selectedHost?.name
    })
  })

  btnToggleHiddenEl.addEventListener('click', () => {
    void (async () => {
      const nextVal = !settings.showHiddenFiles
      const res = await requestWorker('explorer.settings.update', { showHiddenFiles: nextVal })
      panelSettings.receive(res.settings)
      await refreshAll(false)
      showToast(settings.showHiddenFiles ? t('hiddenShown') : t('hiddenHidden'))
    })()
  })

  btnCollapseAllEl.addEventListener('click', () => {
    expandedKeys.clear()
    scheduleSaveExpanded()
    renderTree()
  })

  btnRefreshEl.addEventListener('click', () => {
    void refreshAll(false, true)
  })

  searchInputEl.addEventListener('input', () => {
    searchQuery = searchInputEl.value
    clearSearchBtnEl.hidden = !searchQuery.trim()
    if (searchTimer !== null) window.clearTimeout(searchTimer)
    searchTimer = window.setTimeout(() => {
      searchTimer = null
      void runSearch(searchQuery)
    }, 160)
  })

  searchInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      searchQuery = ''
      searchInputEl.value = ''
      void runSearch('')
      treeScrollEl.focus()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      treeScrollEl.focus()
      const rows = selectableRows()
      if (rows.length > 0) {
        updateSelectionInPlace(rows[0].selectionKey)
        ensureSelectedVisible()
      }
    }
  })

  clearSearchBtnEl.addEventListener('click', () => {
    searchQuery = ''
    searchInputEl.value = ''
    void runSearch('')
    searchInputEl.focus()
  })

  // 在稳定的父容器 treeContainerEl 上统一绑定文件树事件委托，杜绝 DOM 重建与双击竞态
  bindTreeDelegation<FlatRow>(treeContainerEl, {
    resolveRow: resolveRowFromElement,
    isSearching: () => Boolean(searchQuery.trim()),
    onCloseContextMenu: closeContextMenu,
    onFocusTree: () => treeScrollEl.focus({ preventScroll: true }),
    onSelectInPlace: (nodeKey) => updateSelectionInPlace(nodeKey),
    onToggleDirectory: (row) => toggleDirectory(row),
    onPrimaryFileOpen: (row) => triggerPrimaryFileOpen(row),
    onRevealSearchDir: (row) => requestWorker('explorer.reveal.finder', { path: row.path }).then(() => {}),
    onOpenContextMenu: (row, clientX, clientY) => openContextMenuForRow(row, clientX, clientY),
    formatDragText: (row) =>
      isRemoteHostId(row.hostId) ? formatSshCopyPath(row.sshTarget, row.hostLabel, row.path) : row.path
  })

  treeScrollEl.addEventListener('mousedown', () => {
    treeScrollEl.classList.remove('keyboard-nav')
  })

  treeScrollEl.addEventListener('keydown', (e) => {
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' ', 'Enter', 'F2'].includes(e.key)) {
      treeScrollEl.classList.add('keyboard-nav')
    }
    void handleTreeKeydown(e)
  })

  // 预览头操作按钮
  previewBackBtnEl.addEventListener('click', () => closeInlinePreview())
  previewModeBtnEl.addEventListener('click', () => {
    previewAltMode = !previewAltMode
    renderPreview()
  })
  previewQuickLookBtnEl.addEventListener('click', () => {
    if (activePreview) {
      void triggerSpacePreview({
        path: activePreview.path,
        hostId: activePreview.hostId,
        hostLabel: activePreview.hostLabel,
        sshTarget: activePreview.sshTarget,
        size: activePreview.size,
        mtimeMs: activePreview.mtimeMs
      })
    }
  })
  previewOrcaBtnEl.addEventListener('click', () => {
    if (activePreview) {
      void openInOrca(
        {
          path: activePreview.path,
          hostId: activePreview.hostId,
          hostLabel: activePreview.hostLabel,
          sshTarget: activePreview.sshTarget,
          rootKey: ''
        },
        false
      )
    }
  })
  previewSystemBtnEl.addEventListener('click', () => {
    if (activePreview && !isRemoteHostId(activePreview.hostId)) {
      void openWithSystem(activePreview.path)
    }
  })
  previewFinderBtnEl.addEventListener('click', () => {
    if (activePreview && !isRemoteHostId(activePreview.hostId)) {
      void requestWorker('explorer.reveal.finder', { path: activePreview.path })
    }
  })
  previewCopyLinkBtnEl.addEventListener('click', () => {
    if (!activePreview) return
    if (isRemoteHostId(activePreview.hostId)) {
      void copyText(
        formatSshCopyPath(activePreview.sshTarget, activePreview.hostLabel, activePreview.path),
        t('sshPath')
      )
    } else {
      void copyText(buildMarkdownLink(activePreview.path, activePreview.name), t('markdownLink'))
    }
  })

  // 全局快捷键：Cmd/Ctrl+F 或 `/` 聚焦搜索；预览页（含加载中/失败态）Esc 必可返回 / 空格 Quick Look（防连发）
  document.addEventListener('keydown', (e) => {
    if (!settingsView.hidden) {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (document.activeElement === graceInput && editingMinutes) resetMinutes()
        else leaveSettings()
      }
      return
    }
    const activeTag = (document.activeElement?.tagName ?? '').toLowerCase()
    const isEditing = activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select'
    const isPreviewVisible = !previewViewEl.hidden

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
      if (!isPreviewVisible) {
        e.preventDefault()
        searchInputEl.focus()
        searchInputEl.select()
      }
      return
    }

    if (e.key === '/' && !isEditing && !isPreviewVisible && roots.length > 0) {
      e.preventDefault()
      searchInputEl.focus()
      return
    }

    if (e.key === 'Escape') {
      openInOrcaCoordinator.cancel()
      if (!contextMenuEl.hidden) {
        e.preventDefault()
        closeContextMenu()
        return
      }
      if (isPreviewVisible) {
        e.preventDefault()
        closeInlinePreview()
        return
      }
      if (!importDrawerEl.hidden) {
        e.preventDefault()
        importDrawerEl.hidden = true
      }
      return
    }

    if (
      activePreview &&
      isMacPlatform() &&
      (e.key === ' ' || e.code === 'Space') &&
      !isEditing
    ) {
      e.preventDefault()
      if (e.repeat) return
      void triggerSpacePreview({
        path: activePreview.path,
        hostId: activePreview.hostId,
        hostLabel: activePreview.hostLabel,
        sshTarget: activePreview.sshTarget,
        size: activePreview.size,
        mtimeMs: activePreview.mtimeMs
      })
    }
  })

  // 点击空白处或窗口失焦时关闭右键菜单（同时取消原地废纸篓确认态）
  document.addEventListener('click', (e) => {
    if (!contextMenuEl.hidden && !contextMenuEl.contains(e.target as Node)) {
      closeContextMenu()
    }
  })
  window.addEventListener('blur', () => closeContextMenu())
  window.addEventListener('resize', () => closeContextMenu())
}

function setRadio(group: HTMLElement, value: string) {
  const buttons = Array.from(group.querySelectorAll<HTMLButtonElement>('button'))
  const selected = buttons.find(button => button.dataset.value === value)
  for (const button of buttons) {
    button.setAttribute('aria-checked', String(button === selected))
    button.tabIndex = button === (selected ?? buttons[0]) ? 0 : -1
  }
}

function customMinutes() {
  const value = Number(graceInput.value)
  return /^\d+$/.test(graceInput.value) && validGraceMinutes(value) && value > 0 ? value : null
}

function renderSettingsControls() {
  const minutes = settings.tempProjectGraceMinutes
  setRadio(languageGroup, settings.language)
  setRadio(graceGroup, editingMinutes ? String(customMinutes() ?? '') : String(minutes))
  for (const button of Array.from(graceGroup.querySelectorAll<HTMLButtonElement>('button:not([data-i18n])'))) {
    const label = t('gracePreset', button.dataset.value)
    if (button.textContent !== label) button.textContent = label
  }
  document.getElementById('graceEnabled')!.hidden = minutes === 0
  document.getElementById('graceDisabled')!.hidden = minutes !== 0
  if (!editingMinutes) graceInput.value = String(minutes)
  bridgeSwitch.setAttribute('aria-checked', String(settings.autoBridgeLocalFolders))
}

function resetMinutes() {
  editingMinutes = false
  renderSettingsControls()
}

function renderPendingSettings() {
  const next = panelSettings.visible(navigator.language)
  const changed = next.locale !== settings.locale
  if (next.tempProjectGraceMinutes !== settings.tempProjectGraceMinutes) editingMinutes = false
  settings = next
  if (changed) translateMarkup(document, next.locale)
  renderSettingsControls()
  if (!changed) return
  if (!settingsView.hidden) return
  syncManualHostSelect()
  toastEl.hidden = true
  closeContextMenu()
  renderTree()
  if (!importDrawerEl.hidden) void toggleImportDrawer(true)
  if (previewTarget) {
    if (activePreview && !activePreview.error && !activePreview.tooLargeReason) renderPreview()
    else {
      previewBodyEl.textContent = t(isRemoteHostId(previewTarget.hostId) ? 'readingSshPreview' : 'loadingPreview')
      void loadInlinePreview(previewTarget, false)
    }
  }
}

function changeSetting(patch: SettingsPatch) {
  void panelSettings.write(patch, async value => (await requestWorker('explorer.settings.update', value)).settings)
    .catch(error => showToast(t('settingSaveFailed', error instanceof Error ? error.message : String(error))))
}

async function readSettings() {
  await panelSettings.settled
  const before = ++settingsChangeCount
  try {
    const result = await requestWorker('explorer.settings.get', {})
    if (before === settingsChangeCount) panelSettings.receive(result.settings)
  } catch (error) {
    showToast(error instanceof Error ? error.message : String(error))
  }
}

function leaveSettings() {
  settingsView.hidden = true
  treeViewEl.hidden = false
  if (settings.locale !== renderedTreeLocale) {
    syncManualHostSelect()
    renderTree()
  }
  if (!document.hidden) settingsButton.focus({ preventScroll: true })
}

function bindSettingsControls() {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && !settingsView.hidden) leaveSettings()
  })
  settingsButton.addEventListener('click', () => {
    openInOrcaCoordinator.cancel()
    closeContextMenu()
    importDrawerEl.hidden = true
    treeViewEl.hidden = true
    settingsView.hidden = false
    resetMinutes()
    languageGroup.querySelector<HTMLButtonElement>('[aria-checked="true"]')!.focus()
    const focused = document.activeElement
    void readSettings().then(() => {
      if (!settingsView.hidden && document.activeElement === focused && languageGroup.contains(focused)) {
        languageGroup.querySelector<HTMLButtonElement>('[aria-checked="true"]')!.focus()
      }
    })
  })
  document.getElementById('settingsBack')!.addEventListener('click', leaveSettings)
  window.addEventListener('focus', () => { void readSettings() })
  for (const group of [languageGroup, graceGroup]) {
    const buttons = Array.from(group.querySelectorAll<HTMLButtonElement>('button'))
    for (const [index, button] of buttons.entries()) {
      button.addEventListener('click', () => {
        const value = button.dataset.value!
        if (group === languageGroup) changeSetting({ language: value as ExplorerSettings['language'] })
        else {
          editingMinutes = false
          changeSetting({ tempProjectGraceMinutes: Number(value) })
        }
      })
      button.addEventListener('keydown', event => {
        const targets: Record<string, number> = {
          ArrowLeft: (index + buttons.length - 1) % buttons.length, ArrowRight: (index + 1) % buttons.length,
          Home: 0, End: buttons.length - 1
        }
        const next = targets[event.key]
        if (next === undefined) return
        event.preventDefault()
        buttons[next].focus()
        buttons[next].click()
      })
    }
  }
  bridgeSwitch.addEventListener('click', () => changeSetting({ autoBridgeLocalFolders: !settings.autoBridgeLocalFolders }))
  const typed = () => {
    editingMinutes = graceInput.value !== String(settings.tempProjectGraceMinutes)
    setRadio(graceGroup, String(customMinutes() ?? ''))
  }
  const commit = () => {
    if (!editingMinutes) return
    const value = customMinutes()
    if (value === null) {
      resetMinutes()
      graceInput.setAttribute('aria-invalid', 'true')
      window.clearTimeout(invalidTimer)
      invalidTimer = window.setTimeout(() => graceInput.removeAttribute('aria-invalid'), 1200)
      return
    }
    editingMinutes = false
    changeSetting({ tempProjectGraceMinutes: value })
  }
  graceInput.addEventListener('input', typed)
  graceInput.addEventListener('blur', event => {
    if (event.relatedTarget instanceof HTMLElement && graceGroup.contains(event.relatedTarget)) resetMinutes()
    else commit()
  })
  graceInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); commit(); return }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    const base = customMinutes() ?? settings.tempProjectGraceMinutes
    const step = (event.shiftKey ? 5 : 1) * (event.key === 'ArrowUp' ? 1 : -1)
    graceInput.value = String(Math.min(MAX_GRACE_MINUTES, Math.max(1, base + step)))
    typed()
  })
}

async function init(): Promise<void> {
  translateMarkup(document, settings.locale)
  bindEvents()
  window.addEventListener('languagechange', () => {
    if (settings.language === 'auto') void refreshAll()
  })

  // 监听 Orca 深浅色切换，自动切换 Material Icons 深/浅色版本
  orca.on('theme', ({ colorScheme }) => {
    const nextVariant: ThemeVariant = colorScheme === 'light' ? 'light' : 'dark'
    if (nextVariant !== variant) {
      variant = nextVariant
      resetIconCache()
      clearDirCacheMatching()
      void refreshAll(false)
      if (activePreview) {
        void openInlinePreview({
          path: activePreview.path,
          hostId: activePreview.hostId,
          hostLabel: activePreview.hostLabel,
          sshTarget: activePreview.sshTarget
        })
      }
    }
  })

  orca.plugin.on('explorer.workspaces.updated', () => {
    void refreshAll(true)
  })

  orca.plugin.on('explorer.settings.changed', ({ settings: nextSettings }) => {
    const previous = panelSettings.saved
    panelSettings.receive(nextSettings)
    if (previous.iconThemePlugin !== nextSettings.iconThemePlugin) resetIconCache()
    if (previous.iconThemePlugin !== nextSettings.iconThemePlugin || previous.showHiddenFiles !== nextSettings.showHiddenFiles ||
      previous.excludePatterns !== nextSettings.excludePatterns) void refreshAll(false)
  })

  orca.plugin.on('explorer.remote.saved', ({ alias, path, realPath }) => {
    if (activePreview?.sshTarget === alias && [path, realPath].includes(activePreview.path)) {
      void loadInlinePreview(activePreview, false)
    }
  })

  orca.plugin.on('explorer.quicklook.changed', ({ activePath }) => {
    activeQuickLookKey = activePath
  })

  try {
    const beforeRefresh = settingsChangeCount
    const state = await requestWorker('explorer.bootstrap', { variant, systemLocale: navigator.language })
    platform = state.platform || 'darwin'
    roots = state.roots
    if (beforeRefresh === settingsChangeCount) panelSettings.receive(state.settings)
    sshHosts = state.sshHosts ?? []
    activeQuickLookKey = state.quickLookPath
    syncManualHostSelect()
    requestRootIcons(roots)
    expandedKeys.clear()
    for (const p of state.expandedPaths) {
      expandedKeys.add(p)
    }

    renderTree()

    // 仅预加载当前处于展开状态的目录（1 级懒加载）
    const jobs: Array<Promise<void>> = []
    for (const key of Array.from(expandedKeys)) {
      const root = findContainingRootForNodeKey(key)
      if (!root) continue
      const parsed = parseNodeKey(key)
      jobs.push(
        loadDirectory(parsed.path, {
          hostId: parsed.hostId,
          rootKey: root.rootKey,
          sshTarget: root.sshTarget,
          force: false
        })
      )
    }
    await Promise.all(jobs)
  } catch (err) {
    renderTree()
    showToast(err instanceof Error ? t('initError', err.message) : t('initFailed'))
  }
}

void init()
