import { execFile, spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { assert, test } from 'orca/testing'
import { BRIDGE_GRACE_MS, BridgeLocks, EphemeralBridges, LocalBridgeProjects, hasNoSessions,
  unchangedRoot, type BridgeRegistration } from './ephemeral-bridges.ts'
import { addMissingLocalFolder, locateOrcaBinary } from './orca-bridge.ts'
import { RemoteShadows } from './remote-shadow.ts'
import { PersistentSshSessionPool, REMOTE_PYTHON_SCRIPT } from './remote-ssh.ts'

const exec = promisify(execFile)

test('同一目录的打开可以中断检查；已开始的删除与重新创建按顺序完成，其他目录独立', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-explorer-lock-'))
  const file = path.join(dir, 'registration')
  const locks = new BridgeLocks()
  try {
    await fs.writeFile(file, 'old')
    const events = new EventEmitter()
    const started = once(events, 'inspecting')
    const inspected = locks.cleanup(file, async signal => {
      events.emit('inspecting')
      await once(signal, 'abort')
      return true
    }, () => fs.unlink(file))
    await started
    assert.equal(await locks.open(file, () => fs.readFile(file, 'utf8')), 'old')
    await inspected
    const deleting = once(events, 'deleting')
    const deletion = locks.cleanup(file, async () => true, async () => {
      events.emit('deleting')
      await once(events, 'finish')
      await fs.unlink(file)
    })
    await deleting
    const reopened = locks.open(file, () => fs.writeFile(file, 'new', { flag: 'wx' }))
    await locks.open(dir, () => fs.writeFile(path.join(dir, 'other'), 'independent'))
    events.emit('finish')
    await Promise.all([deletion, reopened])
    assert.equal(await fs.readFile(file, 'utf8'), 'new')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('独立 Orca 配置中的真实项目到期、认领、切回与跨休眠恢复', async () => {
  assert.equal(BRIDGE_GRACE_MS, 900_000)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-explorer-lifecycle-'))
  const bin = locateOrcaBinary()!
  const env = { ...process.env, ORCA_USER_DATA_PATH: path.join(dir, 'profile'), ORCA_SERVE_RUNTIME: 'orcad' }
  const server = spawn(bin, ['serve', '--bind', '127.0.0.1', '--no-pairing', '--json'], {
    env, stdio: ['ignore', 'pipe', 'ignore']
  })
  const exited = once(server, 'exit')
  const run = (file: string, args: string[], options?: { signal?: AbortSignal }) => exec(file, args, { env, ...options })
  const services = new LocalBridgeProjects({ locateOrcaBin: () => bin, execOrca: run })
  const cli = async (...args: string[]) => JSON.parse((await exec(bin, [...args, '--environment', 'local', '--json'], { env })).stdout).result
  const stored = path.join(dir, 'registry.json')
  const storage = {
    get: async () => JSON.parse(await fs.readFile(stored, 'utf8')),
    set: async (_key: string, value: unknown) => { await fs.writeFile(stored, JSON.stringify(value)) }
  }
  const shadows = new RemoteShadows(path.join(dir, 'remote-shadow'))
  const pool = new PersistentSshSessionPool({ start: () => spawn('python3', ['-u', '-c', REMOTE_PYTHON_SCRIPT]) })
  const context = async () => {
    try {
      const { worktree } = await cli('worktree', 'show', '--worktree', 'active')
      const { terminals } = await cli('terminal', 'list', '--worktree', 'id:' + worktree.id)
      return { workspaceId: worktree.id, displayName: worktree.displayName, terminals }
    } catch (error) {
      const reply = JSON.parse((error as { stdout: string }).stdout)
      if (reply.error?.code === 'selector_not_found') return null
      throw error
    }
  }
  const removed = new Set<string>()
  const grace = 150
  const start = (graceMs: number | null = grace) => new EphemeralBridges({ storage, projects: services, context,
    hasDraft: () => shadows.hasUnsyncedDraft(), removed: record => { removed.add(record.repoId) }
  }, graceMs)
  const create = async (name: string): Promise<BridgeRegistration> => {
    const folder = path.join(dir, name)
    await fs.mkdir(folder)
    const repo = await addMissingLocalFolder(folder, bin, run)
    assert.ok(repo)
    await cli('repo', 'hide', '--repo', 'id:' + repo.id, '--host', 'local')
    const { worktrees } = await cli('worktree', 'list', '--repo', 'id:' + repo.id)
    return { repoId: repo.id, setupId: repo.id, rootId: worktrees[0].id, workspaceId: worktrees[0].id,
      canonicalPath: await fs.realpath(folder), kind: 'local-bridge', initialDisplayName: worktrees[0].displayName }
  }
  const inspect = (record: BridgeRegistration) => services.inspect(record, new AbortController().signal)
  const waitFor = async (condition: () => boolean) => {
    const deadline = Date.now() + 15_000
    while (!condition() && Date.now() < deadline) await delay(25)
    assert.ok(condition(), '等待 Orca 完成后台清理超时')
  }
  let manager: EphemeralBridges | undefined
  try {
    const lines = createInterface({ input: server.stdout })
    const read = async () => {
      for await (const line of lines) {
        if (line.startsWith('{') && JSON.parse(line).type === 'orca_server_ready') return
      }
      throw new Error('Orca test server exited before startup')
    }
    const timeout = AbortSignal.timeout(45_000)
    await Promise.race([read(), once(timeout, 'abort').then(() => { throw new Error('Orca test server startup timed out') })])
    assert.equal((await cli('repo', 'list')).repos.length, 0)
    await fs.writeFile(stored, 'null')
    const owned = await create('owned')
    const temporary = await create('preview')
    assert.equal(await inspect(temporary), 'eligible')
    const rows = await cli('worktree', 'list', '--repo', 'id:' + temporary.repoId)
    const root = rows.worktrees[0]
    assert.equal(unchangedRoot(temporary, rows), true)
    for (const change of [{ isPinned: true }, { displayName: 'renamed' }, { comment: 'keep' },
      { path: dir }, { repoId: owned.repoId }, { projectHostSetupId: owned.setupId }]) {
      assert.equal(unchangedRoot(temporary, { totalCount: 1, worktrees: [{ ...root, ...change }] }), false)
    }
    assert.equal(unchangedRoot(temporary, { ...rows, totalCount: 2 }), false)
    assert.equal(hasNoSessions(0, { agents: [{ state: 'done' }], truncated: false }), false)
    assert.equal(hasNoSessions(1, { agents: [], truncated: false }), false)
    await cli('worktree', 'set', '--worktree', 'id:' + owned.rootId, '--comment', 'keep')
    assert.equal(await inspect(owned), 'claimed')
    await cli('worktree', 'set', '--worktree', 'id:' + owned.rootId, '--comment=', '--display-name', 'renamed')
    assert.equal(await inspect(owned), 'claimed')
    await cli('worktree', 'set', '--worktree', 'id:' + owned.rootId, '--display-name=')
    await cli('terminal', 'create', '--worktree', 'id:' + owned.rootId)
    assert.equal(await inspect(owned), 'claimed')
    await cli('terminal', 'close', '--worktree', 'id:' + owned.rootId, '--all')
    await cli('repo', 'unhide', '--host', 'local', '--repo', 'id:' + owned.repoId)
    assert.equal(await inspect(owned), 'claimed')
    assert.equal(await addMissingLocalFolder(owned.canonicalPath, bin, run), null)
    assert.equal(await addMissingLocalFolder(temporary.canonicalPath, bin, run), null)
    manager = start()
    await manager.register(owned)
    await manager.register(temporary)
    const focus = { workspaceId: root.id, displayName: root.displayName, terminals: [] }
    await manager.focusChanged(focus)
    await manager.focusChanged(null)
    await manager.focusChanged(focus)
    await delay(grace + 50)
    assert.equal(removed.has(temporary.repoId), false)
    assert.equal((await storage.get()).find((r: BridgeRegistration) => r.repoId === temporary.repoId).lastLeftAt, null)
    await manager.focusChanged(null)
    await manager.stop()
    await delay(grace + 50)
    assert.equal(removed.has(temporary.repoId), false)
    manager = start()
    await manager.wake()
    await waitFor(() => removed.has(temporary.repoId))
    await manager.stop()
    assert.deepEqual((await cli('repo', 'list')).repos.map((r: { id: string }) => r.id), [owned.repoId])
    assert.deepEqual(await storage.get(), [])
    // 同一次激活内由后台定时器回收，无需后续事件。
    const timed = await create('timer')
    manager = start()
    await manager.register(timed)
    manager.setGraceMs(grace * 1000)
    await delay(grace + 50)
    assert.equal(removed.has(timed.repoId), false)
    manager.setGraceMs(grace)
    manager.setGraceMs(null)
    await manager.wake()
    assert.equal(removed.has(timed.repoId), false)
    assert.equal((await storage.get())[0].repoId, timed.repoId)
    await manager.stop()
    manager = start(null)
    await manager.wake()
    assert.equal(removed.has(timed.repoId), false)
    manager.setGraceMs(grace)
    await waitFor(() => removed.has(timed.repoId))
    assert.equal((await fs.stat(timed.canonicalPath)).isDirectory(), true)
    const shadow = { ...await create('remote-shadow'), kind: 'remote-shadow' as const }
    const source = path.join(dir, 'source.txt')
    await fs.writeFile(source, 'base')
    const local = await shadows.pull(pool, 'test-host', 'test-host', source)
    await fs.writeFile(local, 'edit')
    await manager.register(shadow)
    await delay(grace + 50)
    await manager.wake()
    await manager.stop()
    assert.equal((await storage.get())[0].repoId, shadow.repoId)
    assert.equal(await fs.readFile(local, 'utf8'), 'edit')
    await fs.writeFile(local, 'base')
    manager = start()
    await manager.wake()
    await waitFor(() => removed.has(shadow.repoId))
    assert.equal(await fs.readFile(local, 'utf8'), 'base')
  } finally {
    await manager?.stop()
    await pool.disposeAll()
    server.kill('SIGTERM')
    await exited
    await fs.rm(dir, { recursive: true, force: true })
  }
})
