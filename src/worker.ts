import { languageSetting, resolveLocale, setLocale, t, withDetail } from './i18n.ts'
// Orca 插件后台 Worker 入口：处理本地与 SSH 文件浏览、自动隐藏工作区桥接、图标主题解析、跨平台系统交互与返回导航。
import * as fs from 'node:fs'
import * as path from 'node:path'
import type {
  PluginPanelEvents,
  PluginRequestInput,
  PluginRequestOutput,
  PluginRequests
} from 'orca'
import type { Disposable, OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import {
  DEFAULT_EXCLUDE_PATTERNS,
  createFsEntry,
  isMountedParent,
  listDirectory,
  matchLocalWorkspace,
  matchWorkspaceForHost,
  moveToTrashSafe,
  normalizePosixPath,
  normalizeUserPosixInput,
  parseExcludePatterns,
  readPreviewPayload,
  renameFsEntry,
  resolveExistingDirectory,
  searchInRoots,
  type WorkspaceInfo
} from './fs-ops.ts'
import { IconThemeResolver } from './icon-theme.ts'
import {
  bridgeLocalFolderWorkspace,
  fetchSupportedWorkspaces,
  findDeepestContainingRoot,
  mapDesktopWorkspaces,
  mergeWorkspaceLists,
  openOrBridgeLocalFile,
  resolveSafeBridgeDir,
  type BridgeLocalDeps,
  type BridgeLocalResult
} from './orca-bridge.ts'
import {
  DEFAULT_GRACE_MINUTES,
  LOCAL_HOST_ID,
  validGraceMinutes,
  isRemoteHostId,
  isRuntimeHostId,
  makeNodeKey,
  makeRootKey,
  normalizeHostId,
  stripUndefinedDeep,
  type ExplorerSettings,
  type MountedRoot,
  type PreviewPayload,
  type QuickLookResult,
  type OrcaProjectOption,
  type SshHostInfo,
  type ThemeVariant
} from './protocol.ts'
import {
  QuickLookManager,
  RemoteQuickLookCache,
  openWithSystem,
  pickLocalFolder,
  revealInFileManager
} from './quicklook.ts'
import {
  MAX_REMOTE_QUICKLOOK_BYTES,
  SshHostRegistry,
  checkRemoteDirectory,
  fetchRemoteEnvironmentWorkspaces,
  listRemoteDirectory,
  readRemoteFileBuffer,
  readRemotePreviewPayload,
  statRemoteFile,
  validateSshAlias,
  PersistentSshSessionPool,
  forgetPreview
} from './remote-ssh.ts'

import { RemoteShadows, type ShadowPool } from './remote-shadow.ts'
import { EphemeralBridges, LocalBridgeProjects } from './ephemeral-bridges.ts'

const STORAGE_ROOTS_KEY = 'mountedRoots'
const STORAGE_EXPANDED_KEY = 'expandedPaths'

interface StoredRootRecord {
  rootKey: string
  hostId: string
  hostLabel?: string
  sshTarget?: string
  path: string
  pinned?: boolean
}

let activeShadows: RemoteShadows | null = null
let activePool: ShadowPool | null = null
let activeShutdown: (() => Promise<unknown>) | null = null

let activeQuickLook: QuickLookManager | null = null
let activeRemoteQlCache: RemoteQuickLookCache | null = null
let activeDisposables: Disposable[] = []

async function loadSettings(orca: OrcaWorkerApi, panelLocale?: string): Promise<ExplorerSettings> {
  const {
    language: preference, showHiddenFiles: showHidden, excludePatterns, iconThemePlugin,
    autoBridgeLocalFolders: autoBridge, tempProjectGraceMinutes: minutes
  } = await orca.settings.get()

  const language = languageSetting(preference)
  return {
    language,
    tempProjectGraceMinutes: validGraceMinutes(minutes) ? minutes : DEFAULT_GRACE_MINUTES,
    locale: resolveLocale(language, panelLocale, process.env.LC_ALL, process.env.LANG, Intl.DateTimeFormat().resolvedOptions().locale),
    showHiddenFiles: typeof showHidden === 'boolean' ? showHidden : false,
    excludePatterns:
      typeof excludePatterns === 'string' && excludePatterns.trim()
        ? excludePatterns
        : DEFAULT_EXCLUDE_PATTERNS,
    iconThemePlugin:
      typeof iconThemePlugin === 'string' && iconThemePlugin.trim()
        ? iconThemePlugin.trim()
        : 'auto',
    autoBridgeLocalFolders: typeof autoBridge === 'boolean' ? autoBridge : true
  }
}

async function loadStoredRoots(orca: OrcaWorkerApi): Promise<StoredRootRecord[]> {
  const raw = await orca.storage.get(STORAGE_ROOTS_KEY).catch(() => null)
  if (!Array.isArray(raw)) return []
  const result: StoredRootRecord[] = []
  const seen = new Set<string>()

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as {
      path?: unknown
      pinned?: unknown
      hostId?: unknown
      hostLabel?: unknown
      sshTarget?: unknown
    }
    if (typeof rec.path !== 'string' || !rec.path.trim()) continue

    const hostId = normalizeHostId(typeof rec.hostId === 'string' ? rec.hostId : null)
    const isRemote = isRemoteHostId(hostId)
    const normalizedPath = isRemote ? normalizePosixPath(rec.path) : path.resolve(rec.path)
    if (!normalizedPath) continue
    const rootKey = makeRootKey(hostId, normalizedPath)
    if (seen.has(rootKey)) continue
    seen.add(rootKey)

    const record: StoredRootRecord = {
      rootKey,
      hostId,
      path: normalizedPath,
      pinned: rec.pinned === true
    }
    if (isRemote) {
      if (typeof rec.hostLabel === 'string' && rec.hostLabel.trim()) {
        record.hostLabel = rec.hostLabel.trim()
      }
      if (typeof rec.sshTarget === 'string' && rec.sshTarget.trim()) {
        record.sshTarget = rec.sshTarget.trim()
      }
    }
    result.push(record)
  }

  return result
}

async function saveStoredRoots(orca: OrcaWorkerApi, roots: StoredRootRecord[]): Promise<void> {
  const payload = roots.map((r) => {
    const item: Record<string, string | boolean> = {
      rootKey: r.rootKey,
      hostId: r.hostId,
      path: r.path,
      pinned: Boolean(r.pinned)
    }
    if (isRemoteHostId(r.hostId)) {
      if (r.hostLabel) item.hostLabel = r.hostLabel
      if (r.sshTarget) item.sshTarget = r.sshTarget
    }
    return item
  })
  await orca.storage.set(STORAGE_ROOTS_KEY, payload)
}

async function loadExpandedPaths(orca: OrcaWorkerApi): Promise<string[]> {
  const raw = await orca.storage.get(STORAGE_EXPANDED_KEY).catch(() => null)
  if (!Array.isArray(raw)) return []
  return raw.filter((v): v is string => typeof v === 'string' && v.length > 0)
}

export interface WorkerDeps {
  iconResolver: IconThemeResolver
  createQuickLook: (onStateChange: (activePath: string | null) => void) => QuickLookManager
  pickLocalFolder: (signal?: AbortSignal) => Promise<{ cancelled: boolean; path?: string; error?: string }>
  openSystem: (absPath: string) => Promise<{ ok: boolean; error?: string }>
  revealFinder: (absPath: string) => Promise<{ ok: boolean; error?: string }>
  moveToTrash: (targetPath: string) => Promise<{ ok: boolean; error?: string }>
  bridgeDeps: BridgeLocalDeps
  bridgeLocalFolder: (
    orca: OrcaWorkerApi,
    absPath: string,
    mountedLocalRoots: readonly string[]
  ) => Promise<BridgeLocalResult>
  shadowRoot: string
  fetchRemoteWorkspaces: (hosts: readonly SshHostInfo[]) => Promise<WorkspaceInfo[]>
  remoteQlCache: RemoteQuickLookCache
  sshRegistry: SshHostRegistry
  sshPool: ShadowPool
  platform: NodeJS.Platform
}

function hydrateRoots(
  records: readonly StoredRootRecord[],
  workspaces: readonly WorkspaceInfo[],
  sshHosts: readonly SshHostInfo[],
  iconResolver: IconThemeResolver,
  variant: ThemeVariant
): MountedRoot[] {
  const sshMap = new Map(sshHosts.map((h) => [h.hostId, h]))

  return records.map((rec) => {
    const isRemote = isRemoteHostId(rec.hostId)
    const exists = isRemote ? true : fs.existsSync(rec.path)
    const matched = matchWorkspaceForHost(rec.path, rec.hostId, workspaces)
    const name = isRemote
      ? path.posix.basename(rec.path) || rec.path
      : path.basename(rec.path) || rec.path

    const root: MountedRoot = {
      rootKey: rec.rootKey,
      hostId: rec.hostId,
      path: rec.path,
      name,
      pinned: Boolean(rec.pinned),
      exists,
      workspaceId: matched?.workspaceId ?? null,
      iconKey: iconResolver.resolveFolderIconKey(name, false, variant),
      expandedIconKey: iconResolver.resolveFolderIconKey(name, true, variant)
    }

    if (isRemote) {
      const hostInfo = sshMap.get(rec.hostId)
      const label = hostInfo?.name || rec.hostLabel || rec.hostId.replace(/^ssh:/, '')
      const target = hostInfo?.name
      if (label) root.hostLabel = label
      if (target) root.sshTarget = target
    }

    return root
  })
}

function sortRootsWithPins(records: StoredRootRecord[]): StoredRootRecord[] {
  const pinned = records.filter((r) => r.pinned)
  const regular = records.filter((r) => !r.pinned)
  return [...pinned, ...regular]
}

export function activateWithDeps(orca: OrcaWorkerApi, deps: Partial<WorkerDeps> = {}): void {
  activeDisposables = []
  const pool = deps.sshPool ?? new PersistentSshSessionPool()
  activePool = pool
  let desktopWorkspaces: WorkspaceInfo[] = []
  let workspaceRemovalRevision = 0
  let cachedWorkspaces: WorkspaceInfo[] = []
  let cachedSshHosts: SshHostInfo[] = []
  const shadows = new RemoteShadows(deps.shadowRoot)
  activeShadows = shadows
  const lifetime = new AbortController()
  let disposed = false
  let panelMounted = false
  const pending = new Set<Promise<unknown>>()
  function track<T>(work: Promise<T>): Promise<T> {
    pending.add(work)
    return work.finally(() => pending.delete(work))
  }
  activeShutdown = () => {
    disposed = true
    lifetime.abort()
    return Promise.allSettled([bridges.stop(), ...pending])
  }
  let lastVariant: ThemeVariant = 'dark'
  let panelLocale: string | undefined
  let cachedSettings: ExplorerSettings = {
    language: 'auto',
    tempProjectGraceMinutes: DEFAULT_GRACE_MINUTES,
    locale: resolveLocale('auto', process.env.LC_ALL, process.env.LANG, Intl.DateTimeFormat().resolvedOptions().locale),
    showHiddenFiles: false,
    excludePatterns: DEFAULT_EXCLUDE_PATTERNS,
    iconThemePlugin: 'auto',
    autoBridgeLocalFolders: true
  }

  const platform = deps.platform ?? process.platform

  function handlePanel<K extends keyof PluginRequests>(
    name: K,
    handler: (
      input: PluginRequestInput<K>,
      context: PanelRequestContext
    ) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>
  ): void {
    activeDisposables.push(
      orca.panels.handle(name, (input, context) => track(settingsReady.catch(() => refreshSettings()).then(async () => {
        lifetime.signal.throwIfAborted()
        const signal = AbortSignal.any([context.signal, lifetime.signal])
        return stripUndefinedDeep(await handler(input, { ...context, signal }))
      })))
    )
  }

  function postPanel<K extends keyof PluginPanelEvents>(
    event: K,
    payload: PluginPanelEvents[K],
    options?: { panel?: string }
  ): void {
    if (!disposed) orca.panels.post(event, stripUndefinedDeep(payload), options)
  }

  const iconResolver = deps.iconResolver ?? new IconThemeResolver()
  const pickFolderImpl = deps.pickLocalFolder ?? ((signal?: AbortSignal) => pickLocalFolder({ platform, signal }))
  const openSystem = deps.openSystem ?? ((target: string) => openWithSystem(target, { platform }))
  const revealFinder = deps.revealFinder ?? ((target: string) => revealInFileManager(target, { platform }))
  const moveToTrash = deps.moveToTrash ?? ((targetPath: string) => moveToTrashSafe(targetPath, { platform }))
  const sshRegistry = deps.sshRegistry ?? new SshHostRegistry()
  const remoteQlCache = deps.remoteQlCache ?? new RemoteQuickLookCache()
  activeRemoteQlCache = remoteQlCache
  let openOpSeq = 0
  let qlOpSeq = 0
  let rootsWriteQueue: Promise<unknown> = Promise.resolve()

  /** 串行化 mountedRoots 的读-改-写，防止快速连续导入/移除/排序互相覆盖。 */
  function serializeRootsWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = rootsWriteQueue.then(task, task)
    rootsWriteQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }
  const bridgeLocal =
    deps.bridgeLocalFolder ??
    ((api: OrcaWorkerApi, absPath: string, localRoots: readonly string[]) =>
      bridgeLocalFolderWorkspace(api, absPath, localRoots, bridgeDeps))
  const fetchRemoteWorkspacesImpl =
    deps.fetchRemoteWorkspaces ??
    ((hosts: readonly SshHostInfo[]) =>
      fetchRemoteEnvironmentWorkspaces(hosts, {
        locateOrcaBin: deps.bridgeDeps?.locateOrcaBin,
        execOrca: deps.bridgeDeps?.execOrca
      }))
  let shadowWorkspace: string | undefined
  const bridges = new EphemeralBridges({
    storage: orca.storage,
    context: () => orca.host.call('workspace.readContext', {}),
    projects: new LocalBridgeProjects(deps.bridgeDeps),
    hasDraft: () => shadows.hasUnsyncedDraft(),
    removed: record => {
      workspaceRemovalRevision++
      desktopWorkspaces = desktopWorkspaces.filter(w => w.projectId !== record.repoId && w.id !== record.workspaceId)
      mergeCachedWorkspaces()
      if (record.kind === 'remote-shadow') shadowWorkspace = undefined
    }
  }, null)
  const bridgeDeps: BridgeLocalDeps = { ...deps.bridgeDeps, onCreated: record => bridges.register(record) }
  function maintain(work: Promise<void>) {
    void track(work).catch(error => console.warn('File Explorer cleanup:', error))
  }
  const unavailableUntil = new Map<string, number>()
  let settingsReady: Promise<ExplorerSettings>
  maintain(refreshSettings().then(() => bridges.wake()))

  function notify(title: string, body: string): void {
    if (!disposed) void orca.host.call('notifications.show', { title: `File Explorer · ${title}`, body }).catch(() => {})
  }

  activeDisposables.push(orca.hooks.on('editor.save.before', (event) => {
    const file = shadows.resolveEvent(event)
    if (!file) return
    return track(settingsReady.then(() => shadows.save(file, event.text, pool, (record) => {
      notify(t('syncSuccess'), record.hostLabel + ':' + record.remoteDisplayPath)
      try {
        forgetPreview(pool, record.sshAlias, record.remoteDisplayPath)
        remoteQlCache.invalidate(record.sshAlias, record.remoteDisplayPath, record.baseSize, record.baseMtimeMs)
        postPanel('explorer.remote.saved', { alias: record.sshAlias, path: record.remoteDisplayPath, realPath: record.remoteRealPath })
      } catch (error) {
        console.warn(t('previewCacheFailed'), error)
      }
    }, async record => {
      const hosts = await refreshSshHosts(true)
      const ids = record.hostId ? [record.hostId] : (await loadStoredRoots(orca))
        .filter(root => root.sshTarget === record.sshAlias).map(root => root.hostId)
      const matches = hosts.filter(host => host.name === record.sshAlias && ids.includes(host.hostId))
      return !disposed && matches.length === 1 && validateSshAlias(matches[0].name).ok
    })).then((decision) => {
      if (decision) notify(t('syncNotice'), decision.deny)
      return decision
    }).catch(error => {
      const deny = t('syncUnknown', String(error))
      notify(t('syncNotice'), deny)
      return { deny }
    }))
  }))

  const quickLook = deps.createQuickLook
    ? deps.createQuickLook((activePath) => {
        postPanel('explorer.quicklook.changed', { activePath })
      })
    : new QuickLookManager({
        platform,
        onStateChange: (activePath) => {
          postPanel('explorer.quicklook.changed', { activePath })
        }
      })
  activeQuickLook = quickLook

  async function refreshSshHosts(force = false): Promise<SshHostInfo[]> {
    cachedSshHosts = await track(sshRegistry.getHosts(force))
    return cachedSshHosts
  }

  // 每个 environment 单独计时；初始化和导入同时查询时共用同一个 Promise。
  const environments = new Map<string, {
    workspaces: WorkspaceInfo[]
    expires: number
    pending?: Promise<void>
  }>()

  function mergeCachedWorkspaces(): WorkspaceInfo[] {
    const remote = Array.from(environments.values()).flatMap((entry) => entry.workspaces)
    cachedWorkspaces = mergeWorkspaceLists(desktopWorkspaces, remote)
    return cachedWorkspaces
  }

  async function refreshEnvironments(hosts: readonly SshHostInfo[]): Promise<WorkspaceInfo[]> {
    const online = hosts.filter((host) => host.connected && host.envName)
    const keys = new Set(online.map((host) => JSON.stringify([host.hostId, host.envName])))
    let changed = false
    for (const key of environments.keys()) {
      if (!keys.has(key)) {
        environments.delete(key)
        changed = true
      }
    }
    await Promise.all(online.map((host) => {
      const key = JSON.stringify([host.hostId, host.envName])
      const entry = environments.get(key) ?? { workspaces: [], expires: 0, pending: undefined }
      environments.set(key, entry)
      if (entry.expires > Date.now()) return
      entry.pending ??= fetchRemoteWorkspacesImpl([host]).then((workspaces) => {
        if (JSON.stringify(entry.workspaces) !== JSON.stringify(workspaces)) changed = true
        entry.workspaces = workspaces
      }).catch(() => {}).finally(() => {
        entry.expires = Date.now() + 60_000
        entry.pending = undefined
      })
      return entry.pending
    }))
    mergeCachedWorkspaces()
    if (changed && activePool === pool) postPanel('explorer.workspaces.updated', { changed: true })
    return Array.from(environments.values()).flatMap((entry) => entry.workspaces)
  }

  async function refreshWorkspaces(hosts = cachedSshHosts): Promise<WorkspaceInfo[]> {
    const revision = workspaceRemovalRevision
    const workspaces = await fetchSupportedWorkspaces(orca, hosts)
    if (revision !== workspaceRemovalRevision) return refreshWorkspaces(hosts)
    desktopWorkspaces = workspaces
    return mergeCachedWorkspaces()
  }

  async function discoverInBackground(): Promise<void> {
    const previous = cachedSshHosts
    const hosts = await refreshSshHosts()
    if (activePool !== pool) return
    if (JSON.stringify(previous) !== JSON.stringify(hosts)) {
      postPanel('explorer.workspaces.updated', { changed: true })
    }
    await refreshEnvironments(hosts)
  }

  function refreshSettings(): Promise<ExplorerSettings> {
    const read: Promise<ExplorerSettings> = loadSettings(orca, panelLocale).then(settings => {
      if (settingsReady !== read) return settingsReady
      cachedSettings = settings
      bridges.setGraceMs(settings.tempProjectGraceMinutes === 0 ? null : settings.tempProjectGraceMinutes * 60_000)
      setLocale(settings.locale)
      if (!deps.iconResolver) iconResolver.reload(settings.iconThemePlugin)
      return settings
    })
    settingsReady = read
    return read
  }

  async function broadcastRootsUpdate(): Promise<void> {
    const sshHosts = await refreshSshHosts(false)
    await refreshWorkspaces(sshHosts)
    postPanel('explorer.workspaces.updated', { changed: true })
  }

  async function resolveSshTarget(hostId: string, refresh = true): Promise<
    { ok: true; sshTarget: string; hostLabel: string } | { ok: false; error: string }
  > {
    const cached = refresh ? undefined : cachedSshHosts.find(item => item.hostId === hostId)
    if (cached && !sshRegistry.isFresh()) void track(refreshSshHosts()).catch(() => {})
    const host = cached ?? (await refreshSshHosts(refresh)).find(item => item.hostId === hostId)
    if (disposed || !host) return { ok: false, error: t('sshHostMissing') }
    const validated = validateSshAlias(host.name)
    if (!validated.ok) return validated
    return { ok: true, sshTarget: validated.alias, hostLabel: host.name }
  }

  async function mountRootRecord(
    record: StoredRootRecord,
    variant: ThemeVariant
  ): Promise<{ added: MountedRoot; roots: MountedRoot[] }> {
    return serializeRootsWrite(async () => {
      const stored = await loadStoredRoots(orca)
      const workspaces = cachedWorkspaces.length ? cachedWorkspaces : await refreshWorkspaces()
      const sshHosts = cachedSshHosts.length ? cachedSshHosts : await refreshSshHosts(false)
      const existingIdx = stored.findIndex((r) => r.rootKey === record.rootKey)
      if (existingIdx === -1) {
        stored.push(record)
        await saveStoredRoots(orca, sortRootsWithPins(stored))
      }
      const finalStored = sortRootsWithPins(stored)
      const hydrated = hydrateRoots(finalStored, workspaces, sshHosts, iconResolver, variant)
      const added =
        hydrated.find((r) => r.rootKey === record.rootKey) ??
        hydrateRoots([record], workspaces, sshHosts, iconResolver, variant)[0]
      return { added, roots: hydrated }
    })
  }

  // 订阅工作区变更事件，动态同步“在 Orca 原生打开”的工作区归属信息
  activeDisposables.push(orca.events.on('workspace.changed', event => {
    maintain(bridges.focusChanged(event.context))
    void track(broadcastRootsUpdate()).catch(() => {})
  }))
  for (const eventName of ['workspace.created', 'workspace.removed'] as const) {
    activeDisposables.push(
      orca.events.on(eventName, event => {
        if (eventName === 'workspace.removed') {
          if (shadowWorkspace === event.workspaceListId || shadowWorkspace === event.workspaceId) shadowWorkspace = undefined
          maintain(bridges.workspaceRemoved(event.workspaceId, event.workspaceListId).then(() => bridges.wake()))
        } else maintain(bridges.wake())
        void track(broadcastRootsUpdate()).catch(() => {})
      })
    )
  }

  // 监听用户在 Orca Settings 修改插件设置
  if (orca.settings.onDidChange) {
    activeDisposables.push(orca.settings.onDidChange(() => {
      maintain(refreshSettings().then(settings => postPanel('explorer.settings.changed', { settings })))
    }))
  }

  // 1. 初始化状态
  async function bootstrap({ variant, systemLocale }: PluginRequestInput<'explorer.bootstrap'>) {
    maintain(bridges.wake())
    if (systemLocale) panelLocale = systemLocale
    void track(discoverInBackground()).catch(() => {})
    lastVariant = variant
    const [, storedRoots, expandedPaths] = await Promise.all([
      refreshSettings(),
      loadStoredRoots(orca),
      loadExpandedPaths(orca)
    ])

    if (!panelMounted) {
      panelMounted = true
      const mountedHosts = new Set(storedRoots.filter(root => isRemoteHostId(root.hostId)).map(root => root.hostId))
      if (mountedHosts.size) {
        void track(refreshSshHosts(true).then(hosts => {
          if (disposed) return
          for (const host of hosts) {
            if (mountedHosts.has(host.hostId) && validateSshAlias(host.name).ok) pool.warmup?.(host.name)
          }
        })).catch(() => {})
      }
    }
    const workspaces = await refreshWorkspaces()
    const sshHosts = cachedSshHosts
    return {
      roots: hydrateRoots(storedRoots, workspaces, sshHosts, iconResolver, variant),
      expandedPaths,
      settings: cachedSettings,
      iconTheme: iconResolver.getMeta(),
      quickLookPath: quickLook.getActivePath(),
      platform,
      sshHosts
    }
  }
  handlePanel('explorer.init', bootstrap)
  handlePanel('explorer.bootstrap', bootstrap)

  // 2. 一键返回上一页（返回刚才的聊天/工作区）
  handlePanel('explorer.nav.back', async () => {
    try {
      await orca.host.call('commands.run', { action: 'worktree.history.back' })
      return { ok: true }
    } catch (err) {
      return {
        ok: false,
        error: withDetail('backFailed', err)
      }
    }
  })

  // 3. 跨平台系统文件夹选择器（监听请求 signal，超时/关闭面板时主动中止子进程且绝不写入挂载）
  handlePanel('explorer.roots.pick', async ({ variant }, context) => {
    lastVariant = variant
    const signal = context?.signal
    const picked = await pickFolderImpl(signal)
    if (picked.cancelled || signal?.aborted) {
      const stored = await loadStoredRoots(orca)
      return {
        cancelled: true,
        roots: hydrateRoots(stored, cachedWorkspaces, cachedSshHosts, iconResolver, variant)
      }
    }
    if (!picked.path) {
      const stored = await loadStoredRoots(orca)
      return {
        cancelled: false,
        roots: hydrateRoots(stored, cachedWorkspaces, cachedSshHosts, iconResolver, variant),
        error: picked.error ?? t('selectionMissing')
      }
    }
    const checked = await resolveExistingDirectory(picked.path, 'picker')
    if (signal?.aborted) {
      const stored = await loadStoredRoots(orca)
      return {
        cancelled: true,
        roots: hydrateRoots(stored, cachedWorkspaces, cachedSshHosts, iconResolver, variant)
      }
    }
    if (!checked.ok) {
      const stored = await loadStoredRoots(orca)
      return {
        cancelled: false,
        roots: hydrateRoots(stored, cachedWorkspaces, cachedSshHosts, iconResolver, variant),
        error: checked.error
      }
    }
    const mounted = await mountRootRecord(
      {
        rootKey: makeRootKey(LOCAL_HOST_ID, checked.path),
        hostId: LOCAL_HOST_ID,
        path: checked.path,
        pinned: false
      },
      variant
    )
    return { cancelled: false, added: mounted.added, roots: mounted.roots }
  })

  // 4. 手动添加本地或 SSH 远端目录路径
  handlePanel('explorer.roots.addPath', async ({ rawPath, variant, hostId }, context) => {
    lastVariant = variant
    const effectiveHostId = normalizeHostId(hostId)

    if (isRemoteHostId(effectiveHostId)) {
      const resolvedHost = await resolveSshTarget(effectiveHostId)
      if (!resolvedHost.ok) {
        const stored = await loadStoredRoots(orca)
        return {
          ok: false,
          roots: hydrateRoots(stored, cachedWorkspaces, cachedSshHosts, iconResolver, variant),
          error: resolvedHost.error
        }
      }

      const normalizedInput = normalizeUserPosixInput(rawPath)
      const workspaces = cachedWorkspaces.length ? cachedWorkspaces : await refreshWorkspaces()
      // 若该路径已是 Orca 中已注册的 SSH 工作区，直接允许挂载（即使远端此刻离线，展开时可重试）
      const knownRemoteWs =
        normalizedInput.startsWith('/') &&
        workspaces.some(
          (w) =>
            w.hostId === effectiveHostId &&
            normalizePosixPath(w.path) === normalizedInput
        )

      let finalRemotePath: string
      if (knownRemoteWs) {
        finalRemotePath = normalizedInput
      } else {
        const checked = await checkRemoteDirectory(resolvedHost.sshTarget, normalizedInput, {
          pool, signal: context.signal
        })
        if (!checked.ok) {
          const stored = await loadStoredRoots(orca)
          return {
            ok: false,
            roots: hydrateRoots(stored, cachedWorkspaces, cachedSshHosts, iconResolver, variant),
            error: checked.error
          }
        }
        finalRemotePath = checked.path
      }

      context.signal.throwIfAborted()
      pool.warmup?.(resolvedHost.sshTarget)
      const mounted = await mountRootRecord(
        {
          rootKey: makeRootKey(effectiveHostId, finalRemotePath),
          hostId: effectiveHostId,
          hostLabel: resolvedHost.hostLabel,
          sshTarget: resolvedHost.sshTarget,
          path: finalRemotePath,
          pinned: false
        },
        variant
      )
      return { ok: true, added: mounted.added, roots: mounted.roots }
    }

    const checked = await resolveExistingDirectory(rawPath)
    if (!checked.ok) {
      const stored = await loadStoredRoots(orca)
      return {
        ok: false,
        roots: hydrateRoots(stored, cachedWorkspaces, cachedSshHosts, iconResolver, variant),
        error: checked.error
      }
    }
    const mounted = await mountRootRecord(
      {
        rootKey: makeRootKey(LOCAL_HOST_ID, checked.path),
        hostId: LOCAL_HOST_ID,
        path: checked.path,
        pinned: false
      },
      variant
    )
    return { ok: true, added: mounted.added, roots: mounted.roots }
  })

  // 5. 移除挂载（仅移出列表，绝不删除本地或远端磁盘文件）
  handlePanel('explorer.roots.remove', async ({ path: rootPath, rootKey }) => {
    const targetKey = rootKey || (rootPath ? path.resolve(rootPath) : '')
    return serializeRootsWrite(async () => {
      const stored = (await loadStoredRoots(orca)).filter((r) => r.rootKey !== targetKey)
      await saveStoredRoots(orca, stored)
      return {
        roots: hydrateRoots(stored, cachedWorkspaces, cachedSshHosts, iconResolver, lastVariant)
      }
    })
  })

  // 6. 排序与置顶
  handlePanel('explorer.roots.reorder', async ({ path: rootPath, rootKey, action }) => {
    const targetKey = rootKey || (rootPath ? path.resolve(rootPath) : '')
    return serializeRootsWrite(async () => {
      let stored = await loadStoredRoots(orca)
      const idx = stored.findIndex((r) => r.rootKey === targetKey)
      if (idx !== -1) {
        if (action === 'pin') {
          stored[idx] = { ...stored[idx], pinned: true }
          stored = sortRootsWithPins(stored)
        } else if (action === 'unpin') {
          stored[idx] = { ...stored[idx], pinned: false }
          stored = sortRootsWithPins(stored)
        } else if (action === 'up' && idx > 0) {
          if (Boolean(stored[idx].pinned) === Boolean(stored[idx - 1].pinned)) {
            ;[stored[idx - 1], stored[idx]] = [stored[idx], stored[idx - 1]]
          }
        } else if (action === 'down' && idx < stored.length - 1) {
          if (Boolean(stored[idx].pinned) === Boolean(stored[idx + 1].pinned)) {
            ;[stored[idx], stored[idx + 1]] = [stored[idx + 1], stored[idx]]
          }
        }
        await saveStoredRoots(orca, stored)
      }
      return {
        roots: hydrateRoots(stored, cachedWorkspaces, cachedSshHosts, iconResolver, lastVariant)
      }
    })
  })

  // 7. 列出可导入的本地与 SSH Orca 工作区和项目（已映射到 SSH 的 runtime: 工作区一并纳入导入列表，按 rootKey 去重）
  handlePanel('explorer.roots.listOrcaProjects', async () => {
    const [stored, sshHosts] = await Promise.all([loadStoredRoots(orca), refreshSshHosts()])
    const sshMap = new Map(sshHosts.map((h) => [h.hostId, h]))
    const runtimeToSshMap = new Map<string, SshHostInfo>()
    for (const h of sshHosts) {
      if (h.runtimeHostId) {
        runtimeToSshMap.set(h.runtimeHostId, h)
      }
    }
    const mountedKeys = new Set(stored.map((r) => r.rootKey))
    const seenKeys = new Set<string>()
    const items: OrcaProjectOption[] = []

    // 读取 project.list，用于识别已隐藏项目与补充项目选项
    const hiddenKeys = new Set<string>()
    let rawProjects: Array<{
      id: string
      name: string
      path: string
      hostId: string | null
      kind: 'git' | 'folder'
      hidden?: boolean
    }> = []
    if (orca.host.has('project.list')) {
      try {
        const projRes = await orca.host.call('project.list', {})
        rawProjects = projRes.projects
        for (const proj of rawProjects) {
          if (proj.hidden !== true || !proj.path) continue
          const isLocal = proj.hostId === null || proj.hostId === LOCAL_HOST_ID
          const mappedSsh = proj.hostId && isRuntimeHostId(proj.hostId) ? runtimeToSshMap.get(proj.hostId) : undefined
          const effectiveHost = isLocal ? LOCAL_HOST_ID : mappedSsh ? mappedSsh.hostId : proj.hostId
          if (effectiveHost !== LOCAL_HOST_ID && !isRemoteHostId(effectiveHost)) continue
          const normP = effectiveHost === LOCAL_HOST_ID ? path.resolve(proj.path) : normalizePosixPath(proj.path)
          if (normP) hiddenKeys.add(makeRootKey(effectiveHost, normP))
        }
      } catch {
        // 忽略 project.list 不可用情况
      }
    }

    const pushOption = (raw: {
      id: string
      name: string
      path: string
      hostId: string | null
      kind: 'workspace' | 'project'
      subKind: string
      branch: string | null
    }) => {
      if (!raw.path) return
      const isLocal = raw.hostId === null || raw.hostId === LOCAL_HOST_ID
      const isSsh = isRemoteHostId(raw.hostId)
      if (!isLocal && !isSsh) return // 跳过未绑定 SSH 主机的 runtime: 配对环境

      const effectiveHostId = isLocal ? LOCAL_HOST_ID : raw.hostId!
      const normPath = isLocal ? path.resolve(raw.path) : normalizePosixPath(raw.path)
      if (!normPath) return
      const rootKey = makeRootKey(effectiveHostId, normPath)
      if ((isLocal && normPath === shadows.root) || hiddenKeys.has(rootKey)) return
      if (seenKeys.has(rootKey)) return
      seenKeys.add(rootKey)

      const fallbackName = isLocal
        ? path.basename(normPath) || normPath
        : path.posix.basename(normPath) || normPath

      const opt: OrcaProjectOption = {
        id: raw.id,
        name: raw.name || fallbackName,
        path: normPath,
        rootKey,
        hostId: effectiveHostId,
        kind: raw.kind,
        subKind: raw.subKind,
        branch: raw.branch,
        mounted: mountedKeys.has(rootKey),
        exists: isLocal ? fs.existsSync(normPath) : true
      }

      if (isSsh) {
        const sshInfo = sshMap.get(effectiveHostId)
        const label = sshInfo?.name || effectiveHostId.replace(/^ssh:/, '')
        opt.hostLabel = label
        if (sshInfo?.name) {
          const valid = validateSshAlias(sshInfo.name)
          if (valid.ok) {
            opt.sshTarget = valid.alias
          }
        }
      }

      items.push(opt)
    }

    let localWsList: WorkspaceInfo[] = []
    try {
      const wsRes = await orca.host.call('workspace.list', {})
      localWsList = mapDesktopWorkspaces(wsRes.workspaces, sshHosts)

      // 使用映射后的 localWsList：将已绑定 SSH 主机的 runtime: 工作区一并纳入导入列表
      for (const ws of localWsList) {
        const fallbackName =
          ws.hostId === null || ws.hostId === LOCAL_HOST_ID
            ? path.basename(ws.path) || ws.path
            : path.posix.basename(ws.path) || ws.path
        pushOption({
          id: ws.id,
          name: ws.name || fallbackName,
          path: ws.path,
          hostId: ws.hostId,
          kind: 'workspace',
          subKind: ws.kind || 'folder',
          branch: ws.branch ?? null
        })
      }
    } catch {
      // workspace.list 失败时继续尝试远端与 project.list
    }

    // 并行拉取已关联且在线的 SSH environment 远端工作区，纳入导入列表与 cachedWorkspaces
    desktopWorkspaces = localWsList
    const remoteEnvWorkspaces = await refreshEnvironments(sshHosts)
    for (const rws of remoteEnvWorkspaces) {
      if (!rws.hostId) continue
      pushOption({
        id: rws.id,
        name: rws.name || path.posix.basename(rws.path) || rws.path,
        path: rws.path,
        hostId: rws.hostId,
        kind: 'workspace',
        subKind: rws.kind || 'folder',
        branch: rws.branch ?? null
      })
    }

    for (const proj of rawProjects) {
      if (proj.hidden === true) continue
      const mappedSsh = proj.hostId && isRuntimeHostId(proj.hostId) ? runtimeToSshMap.get(proj.hostId) : undefined
      pushOption({
        id: proj.id,
        name: proj.name,
        path: proj.path,
        hostId: mappedSsh ? mappedSsh.hostId : proj.hostId,
        kind: 'project',
        subKind: proj.kind,
        branch: null
      })
    }

    return { items, sshHosts }
  })

  // 8. 持久化展开状态（兼容本地路径与 SSH nodeKey）
  handlePanel('explorer.expanded.save', async ({ expandedPaths }) => {
    const clean = Array.from(new Set(expandedPaths.filter((p) => typeof p === 'string' && p.length > 0))).slice(0, 1000)
    await orca.storage.set(STORAGE_EXPANDED_KEY, clean)
    return { ok: true as const }
  })

  // 9. 面板内切换设置
  handlePanel('explorer.settings.get', async () => ({ settings: await refreshSettings() }))
  handlePanel('explorer.settings.update', async ({ language, showHiddenFiles, autoBridgeLocalFolders, tempProjectGraceMinutes }) => {
    if (tempProjectGraceMinutes !== undefined) {
      if (!validGraceMinutes(tempProjectGraceMinutes)) throw new RangeError(t('invalidGraceMinutes'))
      await orca.settings.set('tempProjectGraceMinutes', tempProjectGraceMinutes)
    }
    if (language !== undefined) await orca.settings.set('language', language)
    if (typeof showHiddenFiles === 'boolean') {
      await orca.settings.set('showHiddenFiles', showHiddenFiles)
    }
    if (typeof autoBridgeLocalFolders === 'boolean') {
      await orca.settings.set('autoBridgeLocalFolders', autoBridgeLocalFolders)
    }
    const settings = await refreshSettings()
    return { settings }
  })

  // 10. 一级目录懒加载（本地 + SSH 远端只读，支持真实 offset + 字节预算分页）
  handlePanel('explorer.dir.list', async ({ path: dirPath, variant, showHidden, limit, offset, hostId, rootKey }, context) => {
    lastVariant = variant
    const effectiveHostId = normalizeHostId(hostId)
    const excludePatterns = parseExcludePatterns(cachedSettings.excludePatterns)

    if (isRemoteHostId(effectiveHostId)) {
      const effectiveRootKey = rootKey || makeRootKey(effectiveHostId, normalizePosixPath(dirPath))
      const resolvedHost = await resolveSshTarget(effectiveHostId)
      if (!resolvedHost.ok) {
        const safeOffset = Math.max(0, Math.floor(offset ?? 0))
        return {
          path: normalizePosixPath(dirPath),
          hostId: effectiveHostId,
          rootKey: effectiveRootKey,
          entries: [],
          truncated: false,
          totalCount: 0,
          offset: safeOffset,
          nextOffset: safeOffset,
          hasMore: false,
          error: resolvedHost.error
        }
      }
      return listRemoteDirectory(resolvedHost.sshTarget, effectiveHostId, effectiveRootKey, dirPath, {
        variant,
        showHidden: showHidden ?? cachedSettings.showHiddenFiles,
        excludePatterns,
        limit,
        offset,
        iconResolver,
        workspaces: cachedWorkspaces,
        pool, signal: context.signal
      })
    }

    return listDirectory(dirPath, {
      variant,
      showHidden: showHidden ?? cachedSettings.showHiddenFiles,
      excludePatterns,
      limit,
      offset,
      rootKey: rootKey || path.resolve(dirPath),
      iconResolver,
      workspaces: cachedWorkspaces
    })
  })

  // 11. 搜索已挂载本地根目录
  handlePanel('explorer.search', async ({ query, variant, showHidden, limit }) => {
    lastVariant = variant
    const stored = await loadStoredRoots(orca)
    const localRoots = stored.filter((r) => !isRemoteHostId(r.hostId)).map((r) => r.path)
    const excludePatterns = parseExcludePatterns(cachedSettings.excludePatterns)
    return searchInRoots(localRoots, query, {
      variant,
      showHidden: showHidden ?? cachedSettings.showHiddenFiles,
      excludePatterns,
      limit,
      iconResolver,
      workspaces: cachedWorkspaces
    })
  })

  // 12. 图标按需批量加载
  handlePanel('explorer.icons.batch', async ({ keys, variant }) => {
    lastVariant = variant
    return { icons: iconResolver.loadIconsBatch(keys, variant) }
  })

  // 13. 面板内嵌预览（支持本地文件与 SSH 远端只读拉取）
  handlePanel('explorer.preview', async ({ path: targetPath, variant, hostId, hostLabel }, context): Promise<PreviewPayload> => {
    lastVariant = variant
    const effectiveHostId = normalizeHostId(hostId)

    if (isRemoteHostId(effectiveHostId)) {
      const resolvedHost = await resolveSshTarget(effectiveHostId)
      if (!resolvedHost.ok) {
        const norm = normalizePosixPath(targetPath)
        const name = path.posix.basename(norm) || norm
        return {
          kind: 'binary',
          path: norm,
          hostId: effectiveHostId,
          hostLabel: hostLabel || effectiveHostId.replace(/^ssh:/, ''),
          name,
          size: 0,
          mtimeMs: 0,
          iconKey: iconResolver.resolveFileIconKey(name, variant),
          workspaceId: null,
          relativeToWorkspace: null,
          error: resolvedHost.error
        }
      }
      return readRemotePreviewPayload(resolvedHost.sshTarget, effectiveHostId, targetPath, {
        hostLabel: resolvedHost.hostLabel,
        variant,
        iconResolver,
        workspaces: cachedWorkspaces,
        pool, signal: context.signal
      })
    }

    return readPreviewPayload(targetPath, {
      signal: context.signal,
      variant,
      iconResolver,
      workspaces: cachedWorkspaces
    })
  })

  // 14. macOS Quick Look 开关（带最新操作序号防乱序、远端 stat 缓存一致性校验；非 macOS 返回 action: 'unsupported'）
  handlePanel('explorer.quicklook.toggle', async ({ path: targetPath, hostId, size }, context): Promise<QuickLookResult> => {
    const opSeq = ++qlOpSeq
    const effectiveHostId = normalizeHostId(hostId)
    if (!isRemoteHostId(effectiveHostId)) {
      return quickLook.toggle(path.resolve(targetPath))
    }

    if (platform !== 'darwin') {
      return { activePath: null, action: 'unsupported' }
    }

    const normPath = normalizePosixPath(targetPath)
    if (!normPath || !normPath.startsWith('/')) {
      return { activePath: quickLook.getActivePath(), action: 'error', error: t('remoteFileInvalid') }
    }

    const logicalKey = makeNodeKey(effectiveHostId, normPath)
    // 同一个远端文件再次按空格：直接秒关，无需重新连接 SSH
    if (quickLook.getActivePath() === logicalKey) {
      return quickLook.toggle('', logicalKey)
    }

    const resolvedHost = await resolveSshTarget(effectiveHostId)
    if (disposed || context.signal.aborted || opSeq !== qlOpSeq) {
      return { activePath: quickLook.getActivePath(), action: 'cancelled' }
    }
    if (!resolvedHost.ok) {
      return {
        activePath: quickLook.getActivePath(),
        action: 'error',
        error: resolvedHost.error
      }
    }

    if (typeof size === 'number' && Number.isFinite(size) && size > MAX_REMOTE_QUICKLOOK_BYTES) {
      return {
        activePath: quickLook.getActivePath(),
        action: 'error',
        error: t('quickLookLimit')
      }
    }

    // 复用缓存前先快速 stat 远端最新 size + mtimeMs，防止远端文件更新后误展示旧缓存
    const liveStat = await statRemoteFile(resolvedHost.sshTarget, normPath, {
      pool, signal: context.signal
    })
    if (disposed || context.signal.aborted || opSeq !== qlOpSeq) {
      return { activePath: quickLook.getActivePath(), action: 'cancelled' }
    }
    if (liveStat.ok) {
      if (liveStat.isDir) {
        return { activePath: quickLook.getActivePath(), action: 'error', error: t('remoteFolderQuickLook') }
      }
      if (!liveStat.isFile) {
        return {
          activePath: quickLook.getActivePath(),
          action: 'error',
          error: t('specialFile')
        }
      }
      if (liveStat.size > MAX_REMOTE_QUICKLOOK_BYTES) {
        return {
          activePath: quickLook.getActivePath(),
          action: 'error',
          error: t('quickLookLimit')
        }
      }
      const cachedPath = remoteQlCache.getCachedFile(
        resolvedHost.sshTarget,
        normPath,
        liveStat.size,
        liveStat.mtimeMs
      )
      if (cachedPath) {
        if (disposed || context.signal.aborted || opSeq !== qlOpSeq) {
          return { activePath: quickLook.getActivePath(), action: 'cancelled' }
        }
        return quickLook.toggle(cachedPath, logicalKey)
      }
    }

    const fetched = await readRemoteFileBuffer(resolvedHost.sshTarget, normPath, {
      maxBytes: MAX_REMOTE_QUICKLOOK_BYTES,
      pool, signal: context.signal
    })
    if (disposed || context.signal.aborted || opSeq !== qlOpSeq) {
      return { activePath: quickLook.getActivePath(), action: 'cancelled' }
    }
    if (!fetched.ok) {
      return {
        activePath: quickLook.getActivePath(),
        action: 'error',
        error: fetched.error
      }
    }

    try {
      const cachedFile = await remoteQlCache.writeCachedFile(
        resolvedHost.sshTarget,
        normPath,
        fetched.size,
        fetched.mtimeMs,
        fetched.data, context.signal
      )
      if (disposed || context.signal.aborted || opSeq !== qlOpSeq) {
        return { activePath: quickLook.getActivePath(), action: 'cancelled' }
      }
      return quickLook.toggle(cachedFile, logicalKey)
    } catch (err) {
      return {
        activePath: quickLook.getActivePath(),
        action: 'error',
        error: err instanceof Error ? t('cacheWriteError', err.message) : t('cacheWriteFailed')
      }
    }
  })

  handlePanel('explorer.quicklook.close', async () => {
    qlOpSeq++
    return { closed: quickLook.close() }
  })

  // 15. 在 Orca 原生主标签页打开文件（单调递增 openOpSeq 防并发乱序覆盖）
  handlePanel('explorer.open.orca', async ({ path: targetPath, hostId }, context) => {
    const opSeq = ++openOpSeq
    const isStale = () => opSeq !== openOpSeq || context.signal.aborted
    const effectiveHostId = normalizeHostId(hostId)

    if (isRemoteHostId(effectiveHostId)) {
      const release = bridges.locks.reserveOpen(fs.existsSync(shadows.root) ? fs.realpathSync(shadows.root) : shadows.root)
      try {
        const host = await resolveSshTarget(effectiveHostId, false)
        if (!host.ok) throw new Error(host.error)
        const binding = cachedSshHosts.find(h => h.hostId === effectiveHostId)
        const candidates = new Map(cachedWorkspaces.filter(ws =>
          ws.path.startsWith('/') &&
          (ws.hostId === effectiveHostId || (binding?.runtimeHostId && ws.hostId === binding.runtimeHostId)) &&
          (!ws.envName || ws.envName === binding?.envName) &&
          (unavailableUntil.get(ws.desktopWorkspaceId ?? ws.id) ?? 0) <= Date.now()
        ).map(ws => [ws.path, ws]))
        let keptDraft = false
        const file = await shadows.pull(pool, host.sshTarget, host.hostLabel, targetPath, {
          signal: context.signal, hostId: effectiveHostId, onDraft: () => { keptDraft = true },
          native: {
            roots: [...candidates.keys()],
            open: async (root, relative) => {
              if (isStale()) return true
              const ws = candidates.get(root)!
              const workspaceId = ws.desktopWorkspaceId ?? ws.id
              const signal = AbortSignal.any([context.signal, AbortSignal.timeout(750)])
              try {
                const result = await orca.host.call('workspace.open', { workspaceId }, { signal })
                if (!result.opened) throw new Error(t('desktopSwitchFailed'))
                if (isStale()) return true
                const current = await orca.host.call('workspace.readContext', {}, { signal })
                const id = current?.workspaceId
                if (!id || (id !== workspaceId && id !== ws.remoteWorktreeId && id !== ws.projectId + '::' + ws.path)) {
                  throw new Error(t('desktopSwitchFailed'))
                }
              } catch {
                if (!isStale()) unavailableUntil.set(workspaceId, Date.now() + 60_000)
                return false
              }
              if (isStale()) return true
              try {
                return (await orca.host.call('editor.open', { workspaceId, path: relative }, { signal })).opened
              } catch {
                return false
              }
            }
          }
        })
        if (isStale()) return { opened: false, stale: true }
        if (file === null) return { opened: true, bridged: false }
        return await bridges.locks.open(fs.realpathSync(shadows.root), async () => {
          if (isStale()) return { opened: false, stale: true }
          let bridged = false
          if (!shadowWorkspace) {
            const result = await bridgeLocalFolderWorkspace(orca, file, [shadows.root], {
              ...bridgeDeps, exactRoot: shadows.root
            })
            if (!result.ok) throw new Error(result.reason)
            shadows.bindWorkspace(result.workspaceId)
            shadowWorkspace = result.workspaceId
            bridged = result.bridged
          }
          if (isStale()) return { opened: false, stale: true }
          const workspaceId = shadowWorkspace
          await orca.host.call('workspace.open', { workspaceId })
          if (isStale()) return { opened: false, stale: true }
          await orca.host.call('editor.open', { workspaceId, path: path.relative(shadows.root, file).split(path.sep).join('/') })
          if (keptDraft) notify(t('syncNotice'), t('draftKept', platform === 'darwin' ? 'Cmd+S' : 'Ctrl+S'))
          return { opened: true, bridged }
        })
      } catch (error) {
        if (isStale()) return { opened: false, stale: true }
        shadowWorkspace = undefined
        return { opened: false, fallbackInline: true, reason: t('remoteOpenError', error instanceof Error ? error.message : String(error)) }
      } finally {
        release()
      }
    }

    const [workspaces, settings, stored] = await Promise.all([
      refreshWorkspaces(),
      refreshSettings(),
      loadStoredRoots(orca)
    ])
    if (isStale()) return { opened: false, stale: true }

    const localRootPaths = stored.filter((r) => !isRemoteHostId(r.hostId)).map((r) => r.path)
    const existing = matchLocalWorkspace(targetPath, workspaces)
    const existingRoot = existing && workspaces.find(w => w.id === existing.workspaceId)?.path
    const candidate = existingRoot ? { ok: true as const, dir: existingRoot } : resolveSafeBridgeDir(
      targetPath, findDeepestContainingRoot(targetPath, localRootPaths), deps.bridgeDeps)
    const openLocal = () => openOrBridgeLocalFile(orca, {
      targetPath, mountedLocalRoots: localRootPaths, workspaces: cachedWorkspaces,
      autoBridgeEnabled: settings.autoBridgeLocalFolders, isStale, bridgeLocal
    }, bridgeDeps)
    const localRes = candidate.ok && fs.existsSync(candidate.dir)
      ? await bridges.locks.open(fs.realpathSync(candidate.dir), openLocal)
      : await openLocal()
    if (localRes.bridged) {
      postPanel('explorer.workspaces.updated', { changed: true })
    }
    return {
      opened: localRes.opened,
      bridged: localRes.bridged,
      fallbackInline: localRes.fallbackInline,
      stale: localRes.stale,
      reason: localRes.reason
    }
  })

  // 16. 系统默认程序打开 / 文件管理器显示
  handlePanel('explorer.open.system', async ({ path: targetPath }) => {
    return openSystem(path.resolve(targetPath))
  })

  handlePanel('explorer.reveal.finder', async ({ path: targetPath }) => {
    return revealFinder(path.resolve(targetPath))
  })

  async function mountedLocalPaths() {
    return (await loadStoredRoots(orca)).filter(root => root.hostId === LOCAL_HOST_ID).map(root => root.path)
  }

  // 17. 新建 / 重命名 / 移到废纸篓（仅限本地文件）
  handlePanel('explorer.fs.create', async ({ parentDir, name, isDir, variant, rootKey }) => {
    lastVariant = variant
    return createFsEntry(parentDir, name, isDir, {
      mountedRoots: await mountedLocalPaths(),
      variant,
      iconResolver,
      workspaces: cachedWorkspaces,
      rootKey
    })
  })

  handlePanel('explorer.fs.rename', async ({ targetPath, newName, variant, rootKey }) => {
    lastVariant = variant
    return renameFsEntry(targetPath, newName, {
      mountedRoots: await mountedLocalPaths(),
      variant,
      iconResolver,
      workspaces: cachedWorkspaces,
      rootKey
    })
  })

  handlePanel('explorer.fs.trash', async ({ targetPath }) => {
    const resolved = path.resolve(targetPath)
    if (!isMountedParent(path.dirname(resolved), await mountedLocalPaths())) return { ok: false, error: t('outsideMount') }
    if (quickLook.getActivePath() === resolved) {
      qlOpSeq++
      quickLook.close()
    }
    return moveToTrash(resolved)
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  activateWithDeps(orca)
}

export async function deactivate(): Promise<void> {
  const drained = activeShutdown?.()
  activeShutdown = null
  const closing = activePool?.disposeAll?.()
  const shadows = activeShadows
  activeShadows = null
  activePool = null
  const previewsClosed = activeQuickLook?.dispose()
  activeQuickLook = null
  const cache = activeRemoteQlCache
  activeRemoteQlCache = null
  for (const d of activeDisposables) {
    try {
      d.dispose()
    } catch {
      // ignore
    }
  }
  activeDisposables = []
  await Promise.all([drained, closing, previewsClosed])
  cache?.cleanup()
  await shadows?.prune()
}
