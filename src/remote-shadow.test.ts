import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, mountWorker, test } from 'orca/testing'
import { RemoteShadows, shadowPathFor } from './remote-shadow.ts'
import { MAX_TABLE_READ_BYTES, MAX_TEXT_PREVIEW_BYTES, readPreviewPayload } from './fs-ops.ts'
import { setLocale } from './i18n.ts'
import { IconThemeResolver } from './icon-theme.ts'
import { RemoteQuickLookCache } from './quicklook.ts'
import { previewRows } from './tabular.ts'
import { MAX_SHADOW_BYTES, PersistentSshSessionPool, REMOTE_PYTHON_SCRIPT, SshHostRegistry, readRemotePreviewPayload } from './remote-ssh.ts'
import { activateWithDeps, deactivate } from './worker.ts'

const alias = 'local-python'
const dirs: string[] = []
const pools: PersistentSshSessionPool[] = []
function directory(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-file-explorer-test-shadow-'))
  dirs.push(dir)
  return dir
}
function daemon(prefix = '') {
  let process: ChildProcessWithoutNullStreams
  const pool = new PersistentSshSessionPool({ start: () => {
    process = spawn('python3', ['-u', '-c', prefix + REMOTE_PYTHON_SCRIPT])
    return process
  } })
  pools.push(pool)
  return { pool, process: () => process }
}
afterEach(async () => {
  await Promise.all(pools.splice(0).map(pool => pool.disposeAll()))
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

test('影子路径保留文件名与扩展名，隔离主机并编码特殊路径段', () => {
  const root = directory()
  assert.equal(shadowPathFor(root, 'gpu-cluster', '/data/model.json'),
    path.join(root, 'gpu-cluster/data/model.json'))
  const escaped = shadowPathFor(root, '../a', '/../a:b/CON.csv')
  assert.ok(escaped.startsWith(root + path.sep) && escaped.endsWith('.csv'))
  assert.ok(!path.relative(root, escaped).split(path.sep).includes('..'))
  assert.notEqual(shadowPathFor(root, 'A', '/file.md'), shadowPathFor(root, 'B', '/file.md'))
  assert.notEqual(shadowPathFor(root, 'A', '/x:y.md'), shadowPathFor(root, 'A', '/x%3ay.md'))
  assert.throws(() => shadowPathFor(root, 'A', '../file.md'))
  fs.symlinkSync(directory(), path.join(root, 'link'), 'dir')
  assert.throws(() => shadowPathFor(root, 'link', '/file.md'))
})

test('真实 Python 拉取、缓存复用、冲突版本与本地修改，限制普通文件和 15 MiB', async () => {
  const dir = directory()
  const remote = path.join(dir, 'source.json')
  fs.writeFileSync(remote, '{"a":1}')
  const manager = new RemoteShadows(path.join(dir, 'remote-shadow'))
  const { pool } = daemon()
  const pull = () => manager.pull(pool, alias, alias, remote)
  const file = await pull()
  assert.equal(await manager.hasUnsyncedDraft(), false)
  const inode = fs.statSync(file).ino
  await pull()
  assert.equal(fs.statSync(file).ino, inode)
  fs.writeFileSync(file, 'changed')
  assert.equal(await manager.hasUnsyncedDraft(), true)
  fs.writeFileSync(file, '{"b":1}')
  assert.equal(await new RemoteShadows(manager.root).hasUnsyncedDraft(), true)
  fs.writeFileSync(file, 'changed')
  fs.writeFileSync(remote, '{"new":true}')
  let kept = false
  assert.equal(await manager.pull(pool, alias, alias, remote, { onDraft: () => { kept = true } }), file)
  assert.ok(kept)
  assert.equal(fs.readFileSync(file, 'utf8'), 'changed')
  fs.writeFileSync(file, '{"a":1}')
  await pull()
  assert.equal(fs.readFileSync(file, 'utf8'), '{"new":true}')
  const fifo = path.join(dir, 'pipe')
  execFileSync('mkfifo', [fifo])
  assert.equal((await pool.request(alias, { action: 'read_shadow', path: fifo })).ok, false)
  const large = path.join(dir, 'large')
  fs.closeSync(fs.openSync(large, 'w'))
  fs.truncateSync(large, MAX_SHADOW_BYTES + 1)
  await assert.rejects(() => manager.pull(pool, alias, alias, large), /15 MiB/)
})

test('同一条常驻连接在语言切换后返回当前语言的远端错误', async () => {
  const service = daemon()
  const missing = path.join(directory(), 'missing.md')
  const request = () => service.pool.request(alias, { action: 'read_shadow', path: missing })
  try {
    setLocale('en')
    assert.equal((await request()).error, 'The remote path does not exist.')
    const child = service.process()
    setLocale('zh-CN')
    assert.equal((await request()).error, '远端路径不存在')
    assert.equal(service.process(), child)
  } finally {
    setLocale('en')
  }
})

test('常驻 SSH 在一次请求中匹配最深的真实工作区，越界软链接直接返回文件内容', async () => {
  const dir = directory()
  const project = path.join(dir, 'project')
  const sub = path.join(project, 'nested')
  const aliasRoot = path.join(dir, 'linked-workspace')
  fs.mkdirSync(sub, { recursive: true })
  fs.symlinkSync(sub, aliasRoot)
  fs.writeFileSync(path.join(sub, 'inside.txt'), 'inside')
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'outside')
  fs.symlinkSync(path.join(dir, 'outside.txt'), path.join(sub, 'escape'))
  const { pool } = daemon()
  const request = (name: string) => pool.request(alias, {
    action: 'read_shadow', path: path.join(aliasRoot, name), workspaceRoots: [project, aliasRoot]
  })
  const hit = await request('inside.txt')
  assert.equal(hit.ok, true)
  assert.equal(hit.workspaceRoot, aliasRoot)
  assert.equal(hit.relativePath, 'inside.txt')
  assert.equal(hit.dataBase64, undefined)
  const escaped = await request('escape')
  assert.equal(escaped.workspaceRoot, undefined)
  assert.equal(Buffer.from(String(escaped.dataBase64), 'base64').toString(), 'outside')
  const shadows = new RemoteShadows(path.join(dir, 'remote-shadow'))
  const direct = await shadows.pull(pool, alias, alias, path.join(aliasRoot, 'inside.txt'), {
    native: {
      roots: [project, aliasRoot],
      open: async (root, relative) => {
        const file = await fs.promises.open(path.join(root, relative), 'r')
        try {
          assert.equal(await file.readFile('utf8'), 'inside')
          return true
        } finally {
          await file.close()
        }
      }
    }
  })
  assert.equal(direct, null)
  assert.equal(fs.existsSync(shadows.root), false)
  assert.equal(fs.existsSync(path.join(dir, 'remote-shadow-index.json')), false)
})

test('显式保存经过 Orca 钩子：跨工作区、重启恢复、预热、只读、上限、写回、冲突与超时', async () => {
  const dir = directory()
  const root = path.join(dir, 'remote-shadow')
  const remote = path.join(dir, 'text.md')
  const binary = path.join(dir, 'test.pdf')
  fs.writeFileSync(remote, 'base', { mode: 0o640 })
  fs.writeFileSync(binary, '%PDF-1.7')
  const first = daemon()
  const cache = new RemoteQuickLookCache({ baseDir: path.join(dir, 'quicklook') })
  const opened = new RemoteShadows(root)
  const file = await opened.pull(first.pool, alias, alias, remote, { hostId: 'ssh:local' })
  const pdf = await opened.pull(first.pool, alias, alias, binary)
  const original = await first.pool.request(alias, { action: 'read_shadow', path: remote })
  const cached = await cache.writeCachedFile(alias, remote, Number(original.size), Number(original.mtimeMs), fs.readFileSync(remote))
  assert.equal(fs.statSync(pdf).mode & 0o777, 0o444)
  opened.bindWorkspace('shadow-workspace')
  await first.pool.disposeAll()

  const second = daemon()
  const registered = [{ id: 'local', hostId: 'ssh:local', name: alias, connected: true, selector: 'ssh:local' }]
  const worker = await mountWorker({
    default: api => activateWithDeps(api, { sshPool: second.pool, shadowRoot: root, remoteQlCache: cache,
      sshRegistry: new SshHostRegistry({ loader: async () => registered.map(host => ({ ...host })) })
    }), deactivate
  })
  const save = (p: string, text: string, workspaceId = 'shadow-workspace') =>
    worker.hooks.fire('editor.save.before', { path: p, text, workspaceId })
  const denied = async (p: string, text: string, match: RegExp) => {
    const result = await save(p, text)
    assert.equal(result.kind, 'deny')
    if (result.kind === 'deny') assert.match(result.reason, match)
  }
  try {
    await worker.request('explorer.settings.update', { language: 'zh-CN' })
    const relative = path.relative(root, file)
    assert.equal((await save(remote, 'ok', 'normal')).kind, 'continue')
    assert.equal((await save(relative, 'ok', 'normal')).kind, 'continue')
    assert.equal(second.process(), undefined)
    await denied('unknown.md', 'x', /同步元数据/)
    await denied(pdf, 'x', /只读/)
    await denied(file, '界'.repeat(1400000), /4 MiB/)
    await denied(relative, 'first', /重新连接/)
    const reconnectNotice = worker.host.callsOf('notifications.show').at(-1) as { title: string; body: string }
    assert.equal(reconnectNotice.title, 'File Explorer · 远端保存提示')
    assert.match(reconnectNotice.body, /正在重新连接远端 SSH/)
    assert.ok(second.process().pid)
    await second.pool.request(alias, { action: 'stat', path: remote })
    const oldInode = fs.statSync(remote).ino
    await worker.request('explorer.settings.update', { language: 'en' })
    assert.equal((await save(relative, 'first')).kind, 'continue')
    assert.deepEqual(worker.host.callsOf('notifications.show').at(-1), {
      title: 'File Explorer · Saved to remote host', body: alias + ':' + remote
    })
    assert.equal(fs.readFileSync(remote, 'utf8'), 'first')
    assert.notEqual(fs.statSync(remote).ino, oldInode)
    assert.equal(fs.statSync(remote).mode & 0o777, 0o640)
    assert.equal(fs.existsSync(cached), false)
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'remote-shadow-index.json'), 'utf8')).files[file]
    const confirmed = await second.pool.request(alias, { action: 'read_shadow', path: remote })
    assert.equal(stored.baseSha256, confirmed.sha256)
    assert.equal(stored.baseMtimeMs, confirmed.mtimeMs)
    assert.equal(stored.baseSize, confirmed.size)
    const saved = worker.posts.find(post => post.event === 'explorer.remote.saved')
    assert.deepEqual(saved?.payload, { alias, path: remote, realPath: fs.realpathSync(remote) })
    assert.equal((await save(relative, 'second')).kind, 'continue')
    fs.writeFileSync(remote, 'external')
    await denied(relative, 'discard', /remote file changed/)
    const conflictNotice = worker.host.callsOf('notifications.show').at(-1) as { title: string; body: string }
    assert.equal(conflictNotice.title, 'File Explorer · Remote save')
    assert.match(conflictNotice.body, /remote file changed/)
    await worker.request('explorer.settings.update', { language: 'zh-CN' })
    await denied(relative, 'discard', /外部修改/)
    assert.equal(fs.readFileSync(remote, 'utf8'), 'external')

    fs.writeFileSync(remote, 'second')
    second.process().kill('SIGSTOP')
    const start = performance.now()
    try {
      await denied(file, 'timed out', /1.6 秒/)
      assert.ok(performance.now() - start < 2000)
    } finally {
      second.process().kill('SIGCONT')
    }
    await second.pool.request(alias, { action: 'stat', path: remote })
    assert.equal(fs.readFileSync(remote, 'utf8'), 'second')
    registered[0].name = 'renamed'
    await denied(file, 'new edit', /主机已移除或别名已更改/)
    registered.length = 0
    await denied(file, 'new edit', /主机已移除或别名已更改/)
    assert.equal(fs.readFileSync(remote, 'utf8'), 'second')
  } finally {
    await worker.deactivate()
  }
})

test('超过缓存限额时清理过期副本，保留已修改文件及仍打开的标签页映射', async () => {
  const dir = directory()
  const root = path.join(dir, 'remote-shadow')
  const source = path.join(dir, 'text.md')
  fs.writeFileSync(source, 'base')
  const { pool } = daemon()
  const manager = new RemoteShadows(root)
  const old = await manager.pull(pool, 'Host', 'Host', source)
  const modified = await manager.pull(pool, 'host', 'host', source)
  assert.notEqual(old.toLowerCase(), modified.toLowerCase())
  fs.truncateSync(modified, 101 * 1024 * 1024)
  manager.bindWorkspace('workspace')
  const indexPath = path.join(dir, 'remote-shadow-index.json')
  const disk = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
  disk.files[old].accessed = disk.files[modified].accessed = Date.now() - 8 * 86400000
  fs.writeFileSync(indexPath, JSON.stringify(disk))
  const restarted = new RemoteShadows(root)
  await restarted.prune()
  assert.equal(fs.existsSync(old), false)
  assert.equal(fs.statSync(modified).size, 101 * 1024 * 1024)
  assert.equal(restarted.resolveEvent({ path: path.relative(root, old), workspaceId: 'workspace' }), old)
  assert.equal(await restarted.pull(pool, 'Host', 'Host', source), old)
})

test('真实 Python 写入失败会删除同目录临时文件，保留原文件', async () => {
  const dir = directory()
  const file = path.join(dir, 'keep')
  fs.writeFileSync(file, 'base')
  const { pool } = daemon('import resource, signal\nsignal.signal(signal.SIGXFSZ, signal.SIG_IGN)\nresource.setrlimit(resource.RLIMIT_FSIZE, (8, 8))\n')
  const before = await pool.request(alias, { action: 'read_shadow', path: file })
  assert.ok(before.ok)
  const result = await pool.request(alias, { action: 'write_atomic', path: String(before.realPath),
    expectedSha256: before.sha256, expectedMtimeMs: before.mtimeMs, expectedSize: before.size,
    dataBase64: Buffer.from('longer than eight').toString('base64') })
  assert.equal(result.ok, false)
  assert.equal(fs.readFileSync(file, 'utf8'), 'base')
  assert.deepEqual(fs.readdirSync(dir), ['keep'])
})

test('并发 Python 会话保存同一基线时，只能有一个写入成功', async () => {
  const file = path.join(directory(), 'parallel.md')
  fs.writeFileSync(file, 'original')
  const sessions = [daemon().pool, daemon().pool]
  const replies = await Promise.all(sessions.map(pool => pool.request(alias, { action: 'read_shadow', path: file })))
  const results = await Promise.all(sessions.map((pool, i) => pool.request(alias, {
    action: 'write_atomic', path: replies[i].realPath, expectedSha256: replies[i].sha256,
    expectedMtimeMs: replies[i].mtimeMs, expectedSize: replies[i].size,
    dataBase64: Buffer.from(String(i)).toString('base64')
  })))
  assert.equal(results.filter(result => result.ok).length, 1)
  assert.equal(fs.readFileSync(file, 'utf8'), String(results.findIndex(result => result.ok)))
})

test('本地和远端 CSV 在 2 MiB 内可以计算完整摘要，并限制面板传输大小', async () => {
  const source = path.join(directory(), 'data.csv')
  fs.writeFileSync(source, 'header,value,tokens,rate\n' +
    '"field\nwith newline",1234567890,"1,024",25%\n'.repeat(9999) + 'end,unavailable,"2,048",80%\n')
  const options = { variant: 'dark' as const, iconResolver: new IconThemeResolver(), workspaces: [] }
  const local = await readPreviewPayload(source, options)
  const remote = await readRemotePreviewPayload(alias, 'ssh:local', source, { ...options, pool: daemon().pool })
  for (const preview of [local, remote]) {
    assert.equal(preview.truncated, true)
    assert.deepEqual(preview.tableSummary, { dataRows: 10000, numericColumns: [2, 3] })
    assert.equal(previewRows(preview.text!, preview.language!, true).rows.length, 500)
  }
})

test('显示路径改指或文件有多个硬链接时保留原文件', async () => {
  setLocale('en')
  const dir = fs.realpathSync(directory())
  const first = path.join(dir, 'first')
  const second = path.join(dir, 'second')
  const link = path.join(dir, 'display')
  fs.writeFileSync(first, 'first')
  fs.writeFileSync(second, 'second')
  fs.symlinkSync(first, link)
  const { pool } = daemon()
  const shadows = new RemoteShadows(path.join(dir, 'copies'))
  const file = await shadows.pull(pool, alias, alias, link)
  fs.unlinkSync(link)
  fs.symlinkSync(second, link)
  const save = () => shadows.save(file, 'edited', pool, () => assert.fail('未写入远端时不能通知成功'))
  assert.match((await save())!.deny, /path changed/i)
  assert.equal(fs.readFileSync(first, 'utf8'), 'first')
  assert.equal(fs.readFileSync(second, 'utf8'), 'second')
  fs.unlinkSync(link)
  fs.symlinkSync(first, link)
  const hardLink = path.join(dir, 'also-first')
  fs.linkSync(first, hardLink)
  for (const [locale, message] of [['en', /hard links/i], ['zh-CN', /硬链接/]] as const) {
    setLocale(locale)
    assert.match((await save())!.deny, message)
    assert.equal(fs.statSync(first).ino, fs.statSync(hardLink).ino)
    assert.equal(fs.readFileSync(first, 'utf8'), 'first')
  }
  setLocale('en')
})

test('本地与远端表格共用读取上限，截断后标明行数下界且本地读取可取消', async () => {
  const source = path.join(directory(), 'large.tsv')
  const row = 'a'.repeat(1021) + '\t7\n'
  fs.writeFileSync(source, 'text\tcount\n' + row.repeat(2500) + 'end\tunknown\n')
  const options = { variant: 'dark' as const, iconResolver: new IconThemeResolver(), workspaces: [] }
  const local = await readPreviewPayload(source, options)
  const remote = await readRemotePreviewPayload(alias, 'ssh:local', source, { ...options, pool: daemon().pool })
  const expectedRows = Math.floor((MAX_TABLE_READ_BYTES - 'text\tcount\n'.length) / row.length)
  for (const preview of [local, remote]) {
    assert.equal(preview.truncated, true)
    assert.equal(Buffer.byteLength(preview.text!), MAX_TEXT_PREVIEW_BYTES)
    assert.deepEqual(preview.tableSummary, { dataRows: expectedRows, numericColumns: [1], partial: true })
  }
  const control = new AbortController()
  const reading = readPreviewPayload(source, { ...options, signal: control.signal })
  control.abort()
  await assert.rejects(reading, error => error instanceof Error && error.name === 'AbortError')
})
