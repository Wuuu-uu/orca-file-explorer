// 文件树原地选中、稳定事件委托与异步打开防重入防回归单元测试。
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { LOCAL_HOST_ID } from './protocol.ts'
import {
  OPENING_LOCAL_TOAST,
  OPENING_REMOTE_TOAST,
  bindTreeDelegation,
  createOpenInOrcaCoordinator,
  makeRowSelectionKey,
  migrateExpandedKeysOnRename,
  updateTreeSelectionInPlace,
  type TreeContainerLike,
  type TreeElementLike,
  type TreeEventLike,
  type TreeRowDescriptor
} from './tree-interaction.ts'

class MockClassList {
  private readonly set = new Set<string>()

  constructor(initial: string[] = []) {
    for (const c of initial) this.set.add(c)
  }

  toggle(token: string, force?: boolean): boolean {
    if (force === true) {
      this.set.add(token)
      return true
    }
    if (force === false) {
      this.set.delete(token)
      return false
    }
    if (this.set.has(token)) {
      this.set.delete(token)
      return false
    }
    this.set.add(token)
    return true
  }

  contains(token: string): boolean {
    return this.set.has(token)
  }
}

class MockElement implements TreeElementLike {
  readonly tagName: string
  readonly classList: MockClassList
  readonly dataset: Record<string, string | undefined>
  readonly children: MockElement[] = []
  parentElement: MockElement | null = null

  constructor(tagName: string, classes: string[] = [], dataset: Record<string, string | undefined> = {}) {
    this.tagName = tagName.toLowerCase()
    this.classList = new MockClassList(classes)
    this.dataset = { ...dataset }
  }

  appendChild(child: MockElement): MockElement {
    child.parentElement = this
    this.children.push(child)
    return child
  }

  matches(selector: string): boolean {
    if (selector.startsWith('.')) {
      return this.classList.contains(selector.slice(1))
    }
    return this.tagName === selector.toLowerCase()
  }

  closest(selector: string): MockElement | null {
    let cur: MockElement | null = this
    while (cur) {
      if (cur.matches(selector)) return cur
      cur = cur.parentElement
    }
    return null
  }

  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = []
    const walk = (node: MockElement): void => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }
}

class MockTreeContainer extends MockElement implements TreeContainerLike {
  private readonly listeners = new Map<string, Array<(event: TreeEventLike) => void>>()

  constructor() {
    super('div', ['tree-container'])
  }

  addEventListener(type: string, listener: (event: TreeEventLike) => void): void {
    const arr = this.listeners.get(type) ?? []
    arr.push(listener)
    this.listeners.set(type, arr)
  }

  removeEventListener(type: string, listener: (event: TreeEventLike) => void): void {
    const arr = this.listeners.get(type)
    if (!arr) return
    const idx = arr.indexOf(listener)
    if (idx >= 0) arr.splice(idx, 1)
  }

  dispatch(type: string, event: Partial<TreeEventLike> & { target: unknown }): { defaultPrevented: boolean } {
    let defaultPrevented = false
    const fullEvent: TreeEventLike = {
      target: event.target,
      clientX: event.clientX ?? 0,
      clientY: event.clientY ?? 0,
      dataTransfer: event.dataTransfer ?? null,
      preventDefault() {
        defaultPrevented = true
      }
    }
    for (const fn of this.listeners.get(type) ?? []) {
      fn(fullEvent)
    }
    return { defaultPrevented }
  }
}

function buildMockTree(rows: readonly TreeRowDescriptor[]): {
  container: MockTreeContainer
  rowEls: Map<string, MockElement>
} {
  const container = new MockTreeContainer()
  const rowEls = new Map<string, MockElement>()

  rows.forEach((row, idx) => {
    const rowEl = new MockElement('div', ['tree-row'], {
      kind: row.kind,
      nodeKey: row.nodeKey,
      ...(row.rootKey ? { rootKey: row.rootKey } : {}),
      ...(row.selectionKey ? { selectionKey: row.selectionKey } : {}),
      path: row.path,
      hostId: row.hostId,
      rowIndex: String(idx)
    })
    for (let d = 0; d < row.depth; d++) {
      rowEl.appendChild(new MockElement('span', ['indent-guide'], { guideDepth: String(d) }))
    }
    rowEl.appendChild(new MockElement('span', ['row-label']))
    const actions = new MockElement('span', ['row-actions'])
    actions.appendChild(new MockElement('button', ['row-action-btn']))
    rowEl.appendChild(actions)

    container.appendChild(rowEl)
    rowEls.set(row.nodeKey, rowEl)
  })

  return { container, rowEls }
}

test('updateTreeSelectionInPlace 与 bindTreeDelegation: 文件单击不销毁重建 DOM，双击稳定触发主打开动作', () => {
  const rows: TreeRowDescriptor[] = [
    {
      kind: 'root',
      key: 'root:/repo',
      nodeKey: '/repo',
      path: '/repo',
      hostId: LOCAL_HOST_ID,
      parentPath: null,
      depth: 0,
      isDir: true
    },
    {
      kind: 'entry',
      key: 'entry:/repo/src',
      nodeKey: '/repo/src',
      path: '/repo/src',
      hostId: LOCAL_HOST_ID,
      parentPath: '/repo',
      depth: 1,
      isDir: true
    },
    {
      kind: 'entry',
      key: 'entry:/repo/src/app.ts',
      nodeKey: '/repo/src/app.ts',
      path: '/repo/src/app.ts',
      hostId: LOCAL_HOST_ID,
      parentPath: '/repo/src',
      depth: 2,
      isDir: false
    },
    {
      kind: 'entry',
      key: 'entry:/repo/README.md',
      nodeKey: '/repo/README.md',
      path: '/repo/README.md',
      hostId: LOCAL_HOST_ID,
      parentPath: '/repo',
      depth: 1,
      isDir: false
    }
  ]

  const expandedKeys = new Set<string>(['/repo', '/repo/src'])
  const { container, rowEls } = buildMockTree(rows)

  let renderTreeCalls = 0
  let selectedKey: string | null = null
  const openedFiles: string[] = []
  const toggledDirs: string[] = []
  const contextOpened: Array<{ nodeKey: string; x: number; y: number }> = []

  const dispose = bindTreeDelegation(container, {
    resolveRow: (rowEl) => rows[Number(rowEl.dataset?.rowIndex)] ?? null,
    isSearching: () => false,
    onCloseContextMenu: () => {},
    onFocusTree: () => {},
    onSelectInPlace: (nodeKey) => {
      selectedKey = nodeKey
      updateTreeSelectionInPlace(container, rows, selectedKey, expandedKeys, false)
    },
    onToggleDirectory: (row) => {
      renderTreeCalls++
      toggledDirs.push(row.nodeKey)
    },
    onPrimaryFileOpen: (row) => {
      openedFiles.push(row.nodeKey)
    },
    onRevealSearchDir: () => {},
    onOpenContextMenu: (row, x, y) => {
      contextOpened.push({ nodeKey: row.nodeKey, x, y })
    },
    formatDragText: (row) => row.path
  })

  const appRowEl = rowEls.get('/repo/src/app.ts')!
  const appLabelEl = appRowEl.querySelectorAll('.row-label')[0]
  const readmeRowEl = rowEls.get('/repo/README.md')!

  // 1. 模拟浏览器双击文件行的完整事件序列（click -> click -> dblclick 打在同一 DOM 节点上）
  container.dispatch('click', { target: appLabelEl })
  assert.equal(renderTreeCalls, 0, '单击文件行绝不能调用 renderTree() 重建 DOM')
  assert.equal(selectedKey, '/repo/src/app.ts')
  assert.equal(appRowEl.classList.contains('selected'), true)
  assert.equal(readmeRowEl.classList.contains('selected'), false)
  // 第 2 级（depth 1）缩进参考线应被高亮，第 1 级（depth 0）不应高亮
  const appGuides = appRowEl.querySelectorAll('.indent-guide')
  assert.equal(appGuides[0].classList.contains('active'), false)
  assert.equal(appGuides[1].classList.contains('active'), true)
  // DOM 节点引用必须完全原样保留
  assert.equal(container.children[2], appRowEl)

  container.dispatch('click', { target: appLabelEl })
  const dblRes = container.dispatch('dblclick', { target: appLabelEl })
  assert.equal(renderTreeCalls, 0, '双击文件行期间 DOM 节点保持零重建')
  assert.equal(dblRes.defaultPrevented, true)
  assert.deepEqual(openedFiles, ['/repo/src/app.ts'])

  // 2. 点击另一个文件，原地切换 .selected 与 .indent-guide.active
  container.dispatch('click', { target: readmeRowEl })
  assert.equal(renderTreeCalls, 0)
  assert.equal(appRowEl.classList.contains('selected'), false)
  assert.equal(readmeRowEl.classList.contains('selected'), true)
  assert.equal(appRowEl.querySelectorAll('.indent-guide')[0].classList.contains('active'), true)
  assert.equal(appRowEl.querySelectorAll('.indent-guide')[1].classList.contains('active'), false)

  // 3. 点击行尾按钮区 .row-actions 或输入框 .inline-input 时，委托应自动忽略，不重复触发行级事件
  const actionBtn = appRowEl.querySelectorAll('.row-action-btn')[0]
  container.dispatch('click', { target: actionBtn })
  container.dispatch('dblclick', { target: actionBtn })
  assert.deepEqual(openedFiles, ['/repo/src/app.ts'])

  const inlineInput = new MockElement('input', ['inline-input'])
  appRowEl.appendChild(inlineInput)
  container.dispatch('click', { target: inlineInput })
  container.dispatch('dblclick', { target: inlineInput })
  assert.deepEqual(openedFiles, ['/repo/src/app.ts'])

  // 4. 右键菜单同样原地更新选中（零整树重建）
  const ctxRes = container.dispatch('contextmenu', { target: appLabelEl, clientX: 120, clientY: 240 })
  assert.equal(ctxRes.defaultPrevented, true)
  assert.equal(renderTreeCalls, 0)
  assert.equal(appRowEl.classList.contains('selected'), true)
  assert.deepEqual(contextOpened, [{ nodeKey: '/repo/src/app.ts', x: 120, y: 240 }])

  // 5. 单击文件夹才触发结构变化（toggleDirectory）
  const srcDirRowEl = rowEls.get('/repo/src')!
  container.dispatch('click', { target: srcDirRowEl })
  assert.equal(renderTreeCalls, 1)
  assert.deepEqual(toggledDirs, ['/repo/src'])

  // 6. 拖拽行正确写入路径
  const dragStore: Record<string, string> = {}
  container.dispatch('dragstart', {
    target: appLabelEl,
    dataTransfer: {
      effectAllowed: '',
      setData(fmt, val) {
        dragStore[fmt] = val
      }
    }
  })
  assert.equal(dragStore['text/plain'], '/repo/src/app.ts')

  dispose()
})

test('createOpenInOrcaCoordinator: 即时展示提示、防重入去重、成功收起与失败回退面板预览', async () => {
  interface Target {
    hostId: string
    path: string
  }

  const toasts: Array<{ message: string; durationMs?: number }> = []
  const dismissed: string[] = []
  const previews: string[] = []
  let requestCount = 0
  let resolveInFlight: ((value: { opened: boolean; fallbackInline?: boolean; reason?: string }) => void) | null = null

  const coordinator = createOpenInOrcaCoordinator<Target>({
    getKey: (t) => `${t.hostId}::${t.path}`,
    isRemote: (t) => t.hostId.startsWith('ssh:'),
    requestOpen: () => {
      requestCount++
      return new Promise((resolve) => {
        resolveInFlight = resolve
      })
    },
    openInlinePreview: async (t) => {
      previews.push(t.path)
    },
    showToast: (message, durationMs) => {
      toasts.push({ message, durationMs })
    },
    dismissToastIfMatches: (msg) => {
      dismissed.push(msg)
    }
  })

  // 1. 远端文件连点两次 -> 仅发 1 次请求，且立刻弹出“正在打开远端文件…”
  const remoteFile: Target = { hostId: 'ssh:host-1', path: '/data/run01/alice/fig.png' }
  const p1 = coordinator.open(remoteFile, true)
  const p2 = coordinator.open(remoteFile, true)
  assert.equal(requestCount, 1, '防重入锁应阻止同一文件连点发两次 IPC')
  assert.equal(coordinator.isOpening('ssh:host-1::/data/run01/alice/fig.png'), true)
  assert.equal(toasts[0]?.message, OPENING_REMOTE_TOAST())

  // 返回 fallbackInline: true -> 展示原因并立刻打开内嵌预览
  resolveInFlight!({
    opened: false,
    fallbackInline: true,
    reason: '桌面端暂无法自动切至该远端工作区，已切换面板预览（按空格可 Quick Look 看原图）'
  })
  await Promise.all([p1, p2])
  assert.equal(coordinator.isOpening('ssh:host-1::/data/run01/alice/fig.png'), false)
  assert.deepEqual(previews, ['/data/run01/alice/fig.png'])
  assert.ok(toasts[1]?.message.includes('已切换面板预览'))

  // 2. 本地文件打开成功 -> 立刻显示“正在打开…”，成功后立刻自动收起提示
  const localFile: Target = { hostId: LOCAL_HOST_ID, path: '/Users/alice/README.md' }
  const p3 = coordinator.open(localFile, true)
  assert.equal(requestCount, 2)
  assert.equal(toasts[toasts.length - 1]?.message, OPENING_LOCAL_TOAST())
  resolveInFlight!({ opened: true })
  await p3
  assert.deepEqual(dismissed, [OPENING_LOCAL_TOAST()])
  assert.equal(previews.length, 1)

  // 3. IPC 意外抛错 -> 优雅回退内嵌预览并释放防重入锁
  const failingCoordinator = createOpenInOrcaCoordinator<Target>({
    getKey: (t) => `${t.hostId}::${t.path}`,
    isRemote: () => false,
    requestOpen: async () => {
      throw new Error('IPC timeout')
    },
    openInlinePreview: async (t) => {
      previews.push(`err:${t.path}`)
    },
    showToast: (message, durationMs) => {
      toasts.push({ message, durationMs })
    },
    dismissToastIfMatches: () => {}
  })
  await failingCoordinator.open(localFile, true)
  assert.equal(failingCoordinator.isOpening('local::/Users/alice/README.md'), false)
  assert.ok(previews.includes('err:/Users/alice/README.md'))
  assert.ok(toasts[toasts.length - 1]?.message.includes('IPC timeout'))
})

test('侧栏保留页面，只在设置页收到隐藏通知时返回文件树', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url))
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, '..', 'orca-plugin.json'), 'utf8'))
  assert.equal(manifest.contributes.panels.find((p: { id: string }) => p.id === 'explorer')?.whenHidden, 'keep')
  const panel = fs.readFileSync(path.join(dir, 'panel.ts'), 'utf8')
  assert.match(panel, /document\.addEventListener\('visibilitychange', \(\) => \{\s*if \(document\.hidden && !settingsView\.hidden\) leaveSettings\(\)\s*\}\)/)
})

test('panel.ts 静态防回归校验: 采用容器事件委托与原地选中，严禁在行节点绑定单/双击监听器', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url))
  const panelSource = fs.readFileSync(path.join(dir, 'panel.ts'), 'utf8')

  assert.equal(panelSource.includes('bindTreeDelegation'), true, 'panel.ts 必须使用 bindTreeDelegation 事件委托')
  assert.equal(
    panelSource.includes('function updateSelectionInPlace('),
    true,
    'panel.ts 必须实现 updateSelectionInPlace 原地选中'
  )
  assert.equal(
    /rowEl\.addEventListener\(\s*['"](click|dblclick|contextmenu)['"]/.test(panelSource),
    false,
    '严禁在 renderTree 内给单个 rowEl 绑定 click/dblclick/contextmenu'
  )
  // P1/P2 回归防线：空格防连发、Esc 预览加载中必可返回、目录选择器 120s 超时、分页追加与搜索态新建退出搜索
  assert.equal(panelSource.includes('if (e.repeat) return'), true, 'Space 快捷键必须忽略 e.repeat 防止按住狂闪')
  assert.equal(panelSource.includes('!previewViewEl.hidden'), true, 'Esc 必须依据 !previewViewEl.hidden 立即退出加载中/失败预览')
  assert.equal(panelSource.includes('timeoutMs: 120_000'), true, 'explorer.roots.pick 必须对齐 120s 超时')
  assert.equal(panelSource.includes('append: true'), true, '点击加载更多必须走 offset 分页追加合并')
  assert.equal(panelSource.includes('migrateExpandedKeysOnRename'), true, '已展开目录改名后必须迁移子树展开状态')
  assert.equal(panelSource.includes('makeRowSelectionKey'), true, '视觉行选中键必须区分不同挂载根')
})

test('makeRowSelectionKey 与 updateTreeSelectionInPlace: 同时挂载父子目录时仅高亮当前挂载根下的视觉行', () => {
  const rootParent = 'local::/repo'
  const rootChild = 'local::/repo/sub'
  const sharedNode = 'local::/repo/sub/app.ts'
  const rows: TreeRowDescriptor[] = [
    {
      kind: 'root',
      key: `root:${rootParent}`,
      rootKey: rootParent,
      selectionKey: makeRowSelectionKey(rootParent, rootParent),
      nodeKey: rootParent,
      path: '/repo',
      hostId: LOCAL_HOST_ID,
      parentPath: null,
      depth: 0,
      isDir: true
    },
    {
      kind: 'entry',
      key: `entry:${rootParent}:/repo/sub`,
      rootKey: rootParent,
      selectionKey: makeRowSelectionKey(rootParent, 'local::/repo/sub'),
      nodeKey: 'local::/repo/sub',
      path: '/repo/sub',
      hostId: LOCAL_HOST_ID,
      parentPath: '/repo',
      depth: 1,
      isDir: true
    },
    {
      kind: 'entry',
      key: `entry:${rootParent}:/repo/sub/app.ts`,
      rootKey: rootParent,
      selectionKey: makeRowSelectionKey(rootParent, sharedNode),
      nodeKey: sharedNode,
      path: '/repo/sub/app.ts',
      hostId: LOCAL_HOST_ID,
      parentPath: '/repo/sub',
      depth: 2,
      isDir: false
    },
    {
      kind: 'root',
      key: `root:${rootChild}`,
      rootKey: rootChild,
      selectionKey: makeRowSelectionKey(rootChild, rootChild),
      nodeKey: rootChild,
      path: '/repo/sub',
      hostId: LOCAL_HOST_ID,
      parentPath: null,
      depth: 0,
      isDir: true
    },
    {
      kind: 'entry',
      key: `entry:${rootChild}:/repo/sub/app.ts`,
      rootKey: rootChild,
      selectionKey: makeRowSelectionKey(rootChild, sharedNode),
      nodeKey: sharedNode,
      path: '/repo/sub/app.ts',
      hostId: LOCAL_HOST_ID,
      parentPath: '/repo/sub',
      depth: 1,
      isDir: false
    }
  ]

  const expandedKeys = new Set<string>([rootParent, 'local::/repo/sub'])
  const { container } = buildMockTree(rows)
  const parentAppRowEl = container.children[2]
  const childAppRowEl = container.children[4]

  // 选中父挂载根下的 app.ts，绝不能同时把子挂载根下的同名 app.ts 行高亮
  updateTreeSelectionInPlace(container, rows, rows[2].selectionKey!, expandedKeys, false)
  assert.equal(parentAppRowEl.classList.contains('selected'), true)
  assert.equal(childAppRowEl.classList.contains('selected'), false)
  assert.equal(parentAppRowEl.querySelectorAll('.indent-guide')[1].classList.contains('active'), true)
  assert.equal(childAppRowEl.querySelectorAll('.indent-guide')[0].classList.contains('active'), false)

  // 切换到子挂载根下的 app.ts，高亮精确迁移到子挂载根
  updateTreeSelectionInPlace(container, rows, rows[4].selectionKey!, expandedKeys, false)
  assert.equal(parentAppRowEl.classList.contains('selected'), false)
  assert.equal(childAppRowEl.classList.contains('selected'), true)
  assert.equal(parentAppRowEl.querySelectorAll('.indent-guide')[1].classList.contains('active'), false)
  assert.equal(childAppRowEl.querySelectorAll('.indent-guide')[0].classList.contains('active'), true)
})

test('migrateExpandedKeysOnRename: 精准迁移改名目录及其子目录展开状态，不误伤同前缀兄弟目录', () => {
  const expanded = new Set<string>([
    '/repo',
    '/repo/src',
    '/repo/src/components',
    '/repo/src/utils/deep',
    '/repo/src2/keep'
  ])
  const migrated = migrateExpandedKeysOnRename(expanded, LOCAL_HOST_ID, '/repo/src', '/repo/app')
  assert.deepEqual(migrated.sort(), ['/repo/app', '/repo/app/components', '/repo/app/utils/deep'].sort())
  assert.equal(expanded.has('/repo/src'), false)
  assert.equal(expanded.has('/repo/src/components'), false)
  assert.equal(expanded.has('/repo/app'), true)
  assert.equal(expanded.has('/repo/app/components'), true)
  assert.equal(expanded.has('/repo/app/utils/deep'), true)
  assert.equal(expanded.has('/repo/src2/keep'), true, '不应误迁移仅有字符串前缀重叠的兄弟目录 /repo/src2')
})

test('createOpenInOrcaCoordinator: 过期响应 stale: true 静默丢弃，不误弹内嵌预览或错误提示', async () => {
  const toasts: string[] = []
  const dismissed: string[] = []
  const previews: string[] = []
  const coordinator = createOpenInOrcaCoordinator<{ hostId: string; path: string }>({
    getKey: (t) => `${t.hostId}::${t.path}`,
    isRemote: () => true,
    requestOpen: async () => ({ opened: false, stale: true, reason: 'superseded' }),
    openInlinePreview: async (t) => {
      previews.push(t.path)
    },
    showToast: (msg) => toasts.push(msg),
    dismissToastIfMatches: (msg) => dismissed.push(msg)
  })
  await coordinator.open({ hostId: 'ssh:1', path: '/data/a.png' }, true)
  assert.deepEqual(toasts, [OPENING_REMOTE_TOAST()])
  assert.deepEqual(dismissed, [OPENING_REMOTE_TOAST()])
  assert.deepEqual(previews, [])
})
