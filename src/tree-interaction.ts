import { t } from './i18n.ts'
// 文件树纯前端交互辅助：原地更新选中与缩进参考线、稳定容器事件委托、改名子树迁移与异步打开防重入协调（零 Node 依赖，可独立单测）。
import { LOCAL_HOST_ID, isDescendantPath, isRemoteHostId, makeNodeKey } from './protocol.ts'

/** 构造包含所属挂载根与节点键的唯一视觉行选中标识，避免同时挂载父子目录时双行同时高亮。 */
export function makeRowSelectionKey(rootKey: string, nodeKey: string): string {
  return rootKey ? `${rootKey}:::${nodeKey}` : nodeKey
}

export interface TreeRowDescriptor {
  kind: 'root' | 'entry' | 'inline-create' | 'note'
  key: string
  nodeKey: string
  rootKey?: string
  selectionKey?: string
  path: string
  hostId: string
  hostLabel?: string
  sshTarget?: string
  parentPath: string | null
  depth: number
  isDir: boolean
}

export interface TreeGuideScope {
  parentPath: string | null
  hostId: string | null
  rootKey: string | null
  depth: number
}

export interface ClassListLike {
  toggle(token: string, force?: boolean): boolean
}

export interface TreeElementLike {
  readonly dataset?: Record<string, string | undefined>
  readonly classList: ClassListLike
  closest(selector: string): TreeElementLike | null
  querySelectorAll(selector: string): ArrayLike<TreeElementLike>
}

export interface TreeEventLike {
  readonly target: unknown
  readonly clientX?: number
  readonly clientY?: number
  readonly dataTransfer?: {
    effectAllowed: string
    setData(format: string, data: string): void
  } | null
  preventDefault(): void
}

export interface TreeContainerLike {
  querySelectorAll(selector: string): ArrayLike<TreeElementLike>
  addEventListener(type: string, listener: (event: TreeEventLike) => void): void
  removeEventListener?(type: string, listener: (event: TreeEventLike) => void): void
}

function getRowSelectionKey(row: Pick<TreeRowDescriptor, 'rootKey' | 'nodeKey' | 'selectionKey'>): string {
  if (row.selectionKey) return row.selectionKey
  return row.rootKey ? makeRowSelectionKey(row.rootKey, row.nodeKey) : row.nodeKey
}

/** 计算当前选中节点对应的缩进参考线高亮范围（按 rootKey 隔离，防止父子双挂载串扰）。 */
export function computeActiveGuideScope(
  rows: readonly TreeRowDescriptor[],
  selectedKey: string | null,
  expandedKeys: ReadonlySet<string>,
  isSearching: boolean
): TreeGuideScope {
  if (!selectedKey || isSearching) return { parentPath: null, hostId: null, rootKey: null, depth: -1 }
  const selectedRow = rows.find(
    (r) =>
      (r.kind === 'entry' || r.kind === 'root') &&
      (getRowSelectionKey(r) === selectedKey || r.nodeKey === selectedKey)
  )
  if (!selectedRow) return { parentPath: null, hostId: null, rootKey: null, depth: -1 }
  const scopeRootKey = selectedRow.rootKey ?? null
  if (selectedRow.isDir && expandedKeys.has(selectedRow.nodeKey)) {
    return {
      parentPath: selectedRow.path,
      hostId: selectedRow.hostId,
      rootKey: scopeRootKey,
      depth: selectedRow.depth
    }
  }
  if (selectedRow.parentPath && selectedRow.depth > 0) {
    return {
      parentPath: selectedRow.parentPath,
      hostId: selectedRow.hostId,
      rootKey: scopeRootKey,
      depth: selectedRow.depth - 1
    }
  }
  return { parentPath: null, hostId: null, rootKey: null, depth: -1 }
}

/**
 * 原地更新文件树选中态与缩进参考线高亮：
 * 直接切换现有 `.tree-row` 的 `.selected` 类名与 `.indent-guide` 的 `.active` 类名，
 * 绝不销毁或重建 DOM 节点，避免吞掉浏览器 `dblclick` 事件。
 */
export function updateTreeSelectionInPlace(
  container: Pick<TreeContainerLike, 'querySelectorAll'>,
  rows: readonly TreeRowDescriptor[],
  nextKey: string | null,
  expandedKeys: ReadonlySet<string>,
  isSearching: boolean
): void {
  const activeScope = computeActiveGuideScope(rows, nextKey, expandedKeys, isSearching)
  const rowEls = Array.from(container.querySelectorAll('.tree-row'))

  for (const rowEl of rowEls) {
    const kind = rowEl.dataset?.kind ?? ''
    const rowSelectionKey = rowEl.dataset?.selectionKey || rowEl.dataset?.nodeKey || ''
    const isSelected = Boolean(nextKey) && kind !== 'inline-create' && rowSelectionKey === nextKey
    rowEl.classList.toggle('selected', isSelected)

    const guides = Array.from(rowEl.querySelectorAll('.indent-guide'))
    if (guides.length === 0) continue

    const rowPath = rowEl.dataset?.path ?? ''
    const rowHostId = rowEl.dataset?.hostId || LOCAL_HOST_ID
    const rowRootKey = rowEl.dataset?.rootKey ?? null
    const rootMatches = activeScope.rootKey === null || rowRootKey === null || activeScope.rootKey === rowRootKey
    const scopeMatchesRow =
      Boolean(activeScope.parentPath) &&
      rootMatches &&
      activeScope.hostId === rowHostId &&
      isDescendantPath(rowPath, activeScope.parentPath!, rowHostId)

    for (const guide of guides) {
      const guideDepth = Number(guide.dataset?.guideDepth ?? '-1')
      guide.classList.toggle('active', scopeMatchesRow && guideDepth === activeScope.depth)
    }
  }
}

/** 目录重命名后迁移该目录及其全部已展开子目录的 expandedKeys 前缀，返回迁移后的新路径列表。 */
export function migrateExpandedKeysOnRename(
  expandedKeys: Set<string>,
  hostId: string,
  oldPath: string,
  newPath: string
): string[] {
  const migratedPaths: string[] = []
  const toDelete: string[] = []
  const toAdd: string[] = []

  const parseKey = (key: string): { hostId: string; path: string } => {
    const sepIdx = key.indexOf('::')
    if (sepIdx > 0 && key.startsWith('ssh:')) {
      return { hostId: key.slice(0, sepIdx), path: key.slice(sepIdx + 2) }
    }
    return { hostId: LOCAL_HOST_ID, path: key }
  }

  for (const key of Array.from(expandedKeys)) {
    const parsed = parseKey(key)
    if (parsed.hostId !== hostId) continue
    if (!isDescendantPath(parsed.path, oldPath, hostId)) continue
    const suffix = parsed.path === oldPath ? '' : parsed.path.slice(oldPath.length)
    const nextPath = `${newPath}${suffix}`
    const nextKey = makeNodeKey(hostId, nextPath)
    toDelete.push(key)
    toAdd.push(nextKey)
    migratedPaths.push(nextPath)
  }

  for (const k of toDelete) expandedKeys.delete(k)
  for (const k of toAdd) expandedKeys.add(k)
  return migratedPaths
}

function asElementLike(target: unknown): TreeElementLike | null {
  if (!target || typeof target !== 'object') return null
  if ('closest' in target && typeof (target as TreeElementLike).closest === 'function') {
    return target as TreeElementLike
  }
  if ('parentElement' in target) {
    const parent = (target as { parentElement?: unknown }).parentElement
    if (parent && typeof parent === 'object' && 'closest' in parent && typeof (parent as TreeElementLike).closest === 'function') {
      return parent as TreeElementLike
    }
  }
  return null
}

export interface TreeDelegationCallbacks<TRow extends TreeRowDescriptor> {
  resolveRow: (rowEl: TreeElementLike) => TRow | null
  isSearching: () => boolean
  onCloseContextMenu: () => void
  onFocusTree: () => void
  onSelectInPlace: (nodeKey: string) => void
  onToggleDirectory: (row: TRow) => void | Promise<void>
  onPrimaryFileOpen: (row: TRow) => void | Promise<void>
  onRevealSearchDir: (row: TRow) => void | Promise<void>
  onOpenContextMenu: (row: TRow, clientX: number, clientY: number) => void
  formatDragText: (row: TRow) => string
}

/**
 * 在稳定的父容器 `treeContainerEl` 上统一绑定 `click`、`dblclick`、`contextmenu` 与 `dragstart` 事件委托：
 * - 通过 `target.closest('.tree-row')` 定位当前行，彻底消除 DOM 重绘与双击竞态；
 * - 自动忽略 `.row-actions` 按钮区和 `.inline-input` 输入框内交互；
 * - 文件行单击仅原地更新选中态（绝不销毁重建 DOM），双击稳定触发主打开动作。
 */
export function bindTreeDelegation<TRow extends TreeRowDescriptor>(
  container: TreeContainerLike,
  callbacks: TreeDelegationCallbacks<TRow>
): () => void {
  const findActionableRow = (
    target: unknown,
    ignoreRowActions: boolean
  ): { rowEl: TreeElementLike; row: TRow } | null => {
    const el = asElementLike(target)
    if (!el) return null
    if (el.closest('.inline-input') || el.closest('input')) return null
    if (ignoreRowActions && el.closest('.row-actions')) return null
    const rowEl = el.closest('.tree-row')
    if (!rowEl) return null
    const row = callbacks.resolveRow(rowEl)
    if (!row || row.kind === 'inline-create' || row.kind === 'note') return null
    return { rowEl, row }
  }

  const onClick = (e: TreeEventLike): void => {
    const hit = findActionableRow(e.target, true)
    if (!hit) return
    const { row } = hit
    const selKey = getRowSelectionKey(row)
    callbacks.onCloseContextMenu()
    callbacks.onFocusTree()
    if (row.isDir && !callbacks.isSearching()) {
      callbacks.onSelectInPlace(selKey)
      void callbacks.onToggleDirectory(row)
    } else {
      callbacks.onSelectInPlace(selKey)
    }
  }

  const onDblClick = (e: TreeEventLike): void => {
    const hit = findActionableRow(e.target, true)
    if (!hit) return
    const { row } = hit
    e.preventDefault()
    callbacks.onSelectInPlace(getRowSelectionKey(row))
    if (!row.isDir) {
      void callbacks.onPrimaryFileOpen(row)
    } else if (callbacks.isSearching() && !isRemoteHostId(row.hostId)) {
      void callbacks.onRevealSearchDir(row)
    }
  }

  const onContextMenu = (e: TreeEventLike): void => {
    const hit = findActionableRow(e.target, false)
    if (!hit) return
    const { row } = hit
    e.preventDefault()
    callbacks.onSelectInPlace(getRowSelectionKey(row))
    callbacks.onOpenContextMenu(row, e.clientX ?? 0, e.clientY ?? 0)
  }

  const onDragStart = (e: TreeEventLike): void => {
    const hit = findActionableRow(e.target, true)
    if (!hit || !e.dataTransfer) return
    e.dataTransfer.effectAllowed = 'copy'
    e.dataTransfer.setData('text/plain', callbacks.formatDragText(hit.row))
  }

  container.addEventListener('click', onClick)
  container.addEventListener('dblclick', onDblClick)
  container.addEventListener('contextmenu', onContextMenu)
  container.addEventListener('dragstart', onDragStart)

  return () => {
    container.removeEventListener?.('click', onClick)
    container.removeEventListener?.('dblclick', onDblClick)
    container.removeEventListener?.('contextmenu', onContextMenu)
    container.removeEventListener?.('dragstart', onDragStart)
  }
}

export interface OpenOrcaResponseLike {
  opened: boolean
  bridged?: boolean
  fallbackInline?: boolean
  stale?: boolean
  reason?: string
}

export interface OpenInOrcaCoordinatorDeps<TTarget> {
  getKey: (target: TTarget) => string
  isRemote: (target: TTarget) => boolean
  requestOpen: (target: TTarget, signal: AbortSignal) => Promise<OpenOrcaResponseLike>
  openInlinePreview: (target: TTarget) => Promise<void>
  showToast: (message: string, durationMs?: number) => void
  dismissToastIfMatches: (expectedMessage: string) => void
}

export const OPENING_LOCAL_TOAST = () => t('openingLocal')
export const OPENING_REMOTE_TOAST = () => t('openingRemote')

/**
 * 统一封装 `openInOrca` 的防重入锁、竞态序号保护与异步打开即时提示：
 * - 同一文件在途请求期间忽略连点/重复触发，避免重复发 IPC；
 * - 触发瞬间立即展示“正在打开…” / “正在打开远端文件…”；
 * - 收到结果后立即自动收起提示，或展示真实原因并切换高清内嵌预览。
 */
export function createOpenInOrcaCoordinator<TTarget>(
  deps: OpenInOrcaCoordinatorDeps<TTarget>
): {
  open: (target: TTarget, allowFallbackInline?: boolean) => Promise<void>
  isOpening: (key: string) => boolean
  cancel: () => void
} {
  let active: { key: string; controller: AbortController; message: string } | undefined

  function cancel(): void {
    if (!active) return
    active.controller.abort()
    deps.dismissToastIfMatches(active.message)
    active = undefined
  }

  return {
    cancel,
    isOpening: (key) => active?.key === key,
    async open(target: TTarget, allowFallbackInline = true): Promise<void> {
      const key = deps.getKey(target)
      if (active?.key === key) return
      cancel()
      const controller = new AbortController()
      const pendingMsg = deps.isRemote(target) ? OPENING_REMOTE_TOAST() : OPENING_LOCAL_TOAST()
      active = { key, controller, message: pendingMsg }
      deps.showToast(pendingMsg, 0)

      try {
        const res = await deps.requestOpen(target, controller.signal)
        if (controller.signal.aborted) return
        if (res.stale) {
          deps.dismissToastIfMatches(pendingMsg)
          return
        }
        if (res.opened) {
          deps.dismissToastIfMatches(pendingMsg)
          return
        }
        if (res.fallbackInline && allowFallbackInline) {
          if (res.reason) {
            deps.showToast(res.reason, 3600)
          } else {
            deps.dismissToastIfMatches(pendingMsg)
          }
          await deps.openInlinePreview(target)
          return
        }
        deps.showToast(res.reason ?? t('openNativeFailed'), 3600)
      } catch (err) {
        if (controller.signal.aborted) return
        const msg = err instanceof Error && err.message.trim() ? err.message.trim() : t('openNativeFailed')
        if (allowFallbackInline) {
          deps.showToast(t('switchedPreview', msg), 3600)
          await deps.openInlinePreview(target)
        } else {
          deps.showToast(msg, 3600)
        }
      } finally {
        if (active?.controller === controller) active = undefined
      }
    }
  }
}
