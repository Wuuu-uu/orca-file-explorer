import * as fs from 'node:fs'
import type { OrcaWorkerApi } from 'orca/worker'
import { execOrcaCli, locateOrcaBinary, type BridgeLocalDeps } from './orca-bridge.ts'
import { DEFAULT_GRACE_MINUTES } from './protocol.ts'

export const BRIDGE_GRACE_MS = DEFAULT_GRACE_MINUTES * 60_000
const RETRY_MS = 60_000
const STORAGE_KEY = 'ephemeralBridges'

export type BridgeRegistration = {
  repoId: string
  setupId: string
  workspaceId: string
  rootId: string
  canonicalPath: string
  initialDisplayName: string
  kind: 'remote-shadow' | 'local-bridge'
}
export type EphemeralBridge = BridgeRegistration & { createdAt: number; lastLeftAt: number | null }
type Focus = { workspaceId?: string; displayName: string; terminals: readonly unknown[] } | null
type Decision = 'eligible' | 'claimed' | 'removed'

function matches(bridge: BridgeRegistration, id?: string) {
  return id === bridge.workspaceId || id === bridge.rootId
}

type Worktree = {
  id: string; repoId: string; projectHostSetupId?: string; path: string; displayName: string
  isPinned: boolean; comment: string | null
}

export function unchangedRoot(bridge: BridgeRegistration, list: { totalCount: number; worktrees: Worktree[] }) {
  const root = list.worktrees[0]
  return list.totalCount === 1 && list.worktrees.length === 1 && root.id === bridge.rootId &&
    root.repoId === bridge.repoId && (!root.projectHostSetupId || root.projectHostSetupId === bridge.setupId) &&
    root.isPinned === false && (root.comment === '' || root.comment === null) &&
    root.displayName === bridge.initialDisplayName && fs.realpathSync(root.path) === bridge.canonicalPath
}

export function hasNoSessions(terminalCount: number, agents: { agents: unknown[]; truncated: boolean }) {
  return terminalCount === 0 && Array.isArray(agents.agents) && agents.agents.length === 0 && agents.truncated === false
}

export class LocalBridgeProjects {
  constructor(private readonly deps: BridgeLocalDeps = {}) {}

  private async query(args: string[], signal?: AbortSignal) {
    const bin = this.deps.locateOrcaBin ? this.deps.locateOrcaBin() : locateOrcaBinary()
    if (!bin) throw new Error('Orca CLI unavailable')
    const run = this.deps.execOrca ?? execOrcaCli
    const { stdout } = await run(bin, [...args, '--environment', 'local', '--json'], { signal })
    return JSON.parse(stdout).result
  }

  async inspect(bridge: BridgeRegistration, signal: AbortSignal): Promise<Decision> {
    const { repos } = await this.query(['repo', 'list'], signal)
    signal.throwIfAborted()
    const repo = repos.find((r: { id: string }) => r.id === bridge.repoId)
    if (!repo) return 'removed'
    if (!repo.hiddenAt || repo.kind !== 'folder' || repo.sshConnectionId ||
      fs.realpathSync(repo.path) !== bridge.canonicalPath) return 'claimed'
    const root = await this.query(['worktree', 'list', '--repo', 'id:' + bridge.repoId], signal)
    if (!unchangedRoot(bridge, root)) return 'claimed'
    signal.throwIfAborted()
    if (!root.worktrees[0].projectHostSetupId) {
      const { setups } = await this.query(['project', 'setups', '--host', 'local'], signal)
      if (!setups.some((s: { id: string; repoId: string; hostId: string; kind: string; path: string }) =>
        s.id === bridge.setupId && s.repoId === bridge.repoId && s.hostId === 'local' && s.kind === 'folder' &&
        fs.realpathSync(s.path) === bridge.canonicalPath)) return 'claimed'
      signal.throwIfAborted()
    }
    const selector = ['--worktree', 'id:' + bridge.rootId]
    // agent list 包括聊天、终端智能体和仍登记的已结束会话，无需新增插件权限。
    const [terminals, agents] = await Promise.all([
      this.query(['terminal', 'list', ...selector], signal), this.query(['agent', 'list', ...selector], signal)
    ])
    return hasNoSessions(terminals.totalCount, agents) ? 'eligible' : 'claimed'
  }

  async remove(bridge: BridgeRegistration) {
    await this.query(['project', 'setup-delete', '--host', 'local', '--setup', bridge.setupId, '--force'])
  }
}

// 每个目录单独排队。新打开可以中断同一目录的只读检查，已经发出的删除必须等待返回。
export class BridgeLocks {
  private tails = new Map<string, Promise<unknown>>()
  private inspecting = new Map<string, AbortController>()
  private readers = new Map<string, number>()

  reserveOpen(key: string) {
    this.inspecting.get(key)?.abort()
    this.readers.set(key, (this.readers.get(key) ?? 0) + 1)
    return () => {
      const count = this.readers.get(key)! - 1
      if (count) this.readers.set(key, count)
      else this.readers.delete(key)
    }
  }

  open<T>(key: string, task: () => Promise<T>) {
    this.inspecting.get(key)?.abort()
    return this.run(key, task)
  }

  async cleanup(key: string, check: (signal: AbortSignal) => Promise<boolean>, remove: () => Promise<void>) {
    if (this.tails.has(key) || this.readers.has(key)) return
    const controller = new AbortController()
    this.inspecting.set(key, controller)
    await this.run(key, async () => {
      try {
        if (controller.signal.aborted) return
        const cancelled = new Promise<false>(resolve =>
          controller.signal.addEventListener('abort', () => resolve(false), { once: true }))
        if (await Promise.race([check(controller.signal), cancelled]) && !controller.signal.aborted) {
          this.inspecting.delete(key)
          await remove()
        }
      } finally {
        this.inspecting.delete(key)
      }
    })
  }

  private run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const next = (this.tails.get(key) ?? Promise.resolve()).then(task, task)
    this.tails.set(key, next)
    return next.finally(() => { if (this.tails.get(key) === next) this.tails.delete(key) })
  }
}

type Services = {
  storage: Pick<OrcaWorkerApi['storage'], 'get' | 'set'>
  context: () => Promise<Focus>
  projects: LocalBridgeProjects
  hasDraft: () => Promise<boolean>
  removed: (record: EphemeralBridge) => void
}

export class EphemeralBridges {
  readonly locks = new BridgeLocks()
  private records = new Map<string, EphemeralBridge>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private writes: Promise<void> = Promise.resolve()
  private ready: Promise<void>
  private focusRevision = 0
  private stopped = false
  private inspections = new Set<string>()
  private jobs = new Set<Promise<void>>()

  constructor(private services: Services, private graceMs: number | null = BRIDGE_GRACE_MS) {
    this.ready = services.storage.get(STORAGE_KEY).then(value => {
      if (Array.isArray(value)) {
        for (const entry of value as EphemeralBridge[]) {
          this.records.set(entry.repoId, entry)
          this.schedule(entry)
        }
      }
    })
  }

  setGraceMs(graceMs: number | null) {
    if (this.graceMs === graceMs || this.stopped) return
    this.graceMs = graceMs
    for (const record of this.records.values()) this.schedule(record)
    void this.sweep()
  }

  private persist() {
    const snapshot = [...this.records.values()].map(r => ({ ...r }))
    const write = () => this.services.storage.set(STORAGE_KEY, snapshot)
    this.writes = this.writes.then(write, write)
    return this.writes
  }

  async register(registration: BridgeRegistration) {
    await this.ready
    const now = Date.now()
    const record = { ...registration, createdAt: now, lastLeftAt: now }
    this.records.set(record.repoId, record)
    this.schedule(record)
    await this.persist()
  }

  private forget(record: EphemeralBridge, removed: boolean) {
    this.records.delete(record.repoId)
    clearTimeout(this.timers.get(record.repoId))
    this.timers.delete(record.repoId)
    if (removed) this.services.removed(record)
  }

  async workspaceRemoved(id: string, listId?: string) {
    await this.ready
    for (const record of this.records.values()) {
      if (matches(record, id) || matches(record, listId)) {
        this.forget(record, true)
        await this.persist()
      }
    }
  }

  async focusChanged(focus: Focus) {
    this.focusRevision++
    await this.ready
    await this.applyFocus(focus)
    await this.sweep()
  }

  private async applyFocus(focus: Focus) {
    if (focus && !focus.workspaceId) return
    let changed = false
    const now = Date.now()
    for (const record of this.records.values()) {
      const active = matches(record, focus?.workspaceId)
      if (active && focus && (focus.terminals.length || focus.displayName !== record.initialDisplayName)) {
        this.forget(record, false)
        changed = true
        continue
      }
      const left = active ? null : (record.lastLeftAt ?? now)
      if (left === record.lastLeftAt) continue
      record.lastLeftAt = left
      this.schedule(record)
      changed = true
    }
    if (changed) await this.persist()
  }

  async wake() {
    await this.ready
    if (!this.records.size || this.stopped) return
    const revision = this.focusRevision
    const focus = await this.services.context()
    if (revision === this.focusRevision) await this.applyFocus(focus)
    await this.sweep()
  }

  private schedule(record: EphemeralBridge, minDelay = 0) {
    clearTimeout(this.timers.get(record.repoId))
    this.timers.delete(record.repoId)
    if (this.graceMs === null || record.lastLeftAt === null || this.stopped || !this.records.has(record.repoId)) return
    const delay = Math.max(minDelay, record.lastLeftAt + this.graceMs - Date.now(), 0)
    const timer = setTimeout(() => {
      this.timers.delete(record.repoId)
      void this.sweep()
    }, delay)
    timer.unref?.()
    this.timers.set(record.repoId, timer)
  }

  private due(record: EphemeralBridge) {
    return this.graceMs !== null && !this.stopped && this.records.get(record.repoId) === record &&
      record.lastLeftAt !== null && Date.now() - record.lastLeftAt >= this.graceMs
  }

  private sweep() {
    for (const record of this.records.values()) {
      if (this.stopped || this.inspections.has(record.repoId)) continue
      if (this.graceMs !== null && !this.due(record)) {
        if (!this.timers.has(record.repoId)) this.schedule(record)
        continue
      }
      this.inspections.add(record.repoId)
      const previousGrace = this.graceMs
      const job = this.cleanup(record).catch(error => console.warn('File Explorer cleanup:', error))
        .finally(() => {
          this.inspections.delete(record.repoId)
          this.jobs.delete(job)
          this.schedule(record, previousGrace === this.graceMs && this.due(record) ? RETRY_MS : 0)
        })
      this.jobs.add(job)
    }
    return Promise.all(this.jobs)
  }

  private cleanup(record: EphemeralBridge) {
    return this.locks.cleanup(record.canonicalPath, async signal => {
      const decision = await this.services.projects.inspect(record, signal)
      if (signal.aborted || this.stopped || this.records.get(record.repoId) !== record) return false
      if (decision !== 'eligible') {
        this.forget(record, decision === 'removed')
        await this.persist()
        return false
      }
      if (!this.due(record) || (record.kind === 'remote-shadow' && await this.services.hasDraft())) return false
      const revision = this.focusRevision
      const focus = await this.services.context()
      if (signal.aborted || revision !== this.focusRevision || !this.due(record)) return false
      if (focus && !focus.workspaceId) return false
      if (matches(record, focus?.workspaceId)) {
        await this.applyFocus(focus)
        return false
      }
      return true
    }, async () => {
      if (!this.due(record)) return
      await this.services.projects.remove(record)
      this.forget(record, true)
      await this.persist()
    })
  }

  async stop() {
    this.stopped = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    await Promise.allSettled(this.jobs)
    await this.writes
  }
}
