// SSH 远端主机发现、stdin 安全只读脚本构造、防命令注入、POSIX 工作区匹配与错误处理测试。
import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, test, beforeEach } from 'orca/testing'
import { setLocale } from './i18n.ts'
import { IconThemeResolver } from './icon-theme.ts'
import {
  MAX_REMOTE_IMAGE_BYTES,
  MAX_REMOTE_QUICKLOOK_BYTES,
  REMOTE_PYTHON_SCRIPT,
  SSH_ALIAS_MISMATCH_HINT,
  SshHostRegistry,
  PersistentSshSessionPool,
  buildSshExecArgs,
  checkRemoteDirectory,
  discoverSshHosts,
  fetchRemoteEnvironmentWorkspaces,
  formatRemoteFsError,
  formatSshError,
  listRemoteDirectory,
  mergeSshHostsWithEnvironments,
  parseOrcaEnvironmentListJson,
  parseOrcaHostListJson,
  parseRemoteWorktreeListJson,
  parseSshConfigHostAliases,
  readRemoteFileBuffer,
  readRemotePreviewPayload,
  resolveRemoteRealPath,
  statRemoteFile,
  validateSshAlias
} from './remote-ssh.ts'
import { assertStrictJsonValue } from './test-helpers.ts'

const tempDirs: string[] = []

function makeTempDir(prefix = 'orca-file-explorer-test-ssh-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const pools: PersistentSshSessionPool[] = []

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.disposeAll()))
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function localPool(options: ConstructorParameters<typeof PersistentSshSessionPool>[0] = {}) {
  const pool = new PersistentSshSessionPool({
    start: () => spawn('python3', ['-u', '-c', REMOTE_PYTHON_SCRIPT]),
    ...options
  })
  pools.push(pool)
  return pool
}

beforeEach(() => setLocale('zh-CN'))

test('parseOrcaHostListJson 与 SshHostRegistry: 正确映射 ssh:<id> -> 主机别名并支持缓存刷新', async () => {
  const sampleJson = JSON.stringify({
    id: 'local',
    ok: true,
    result: {
      hosts: [
        { kind: 'local', name: 'this machine', id: 'local', selector: '--host local' },
        {
          kind: 'ssh',
          name: 'dev-box',
          id: 'ssh-dev-box',
          selector: '--host ssh:ssh-dev-box',
          connected: true
        },
        {
          kind: 'ssh',
          name: 'backup-box',
          id: 'ssh-backup',
          selector: '--host ssh:ssh-backup',
          connected: false
        },
        {
          kind: 'runtime',
          name: 'paired-mac',
          id: 'rt-1',
          selector: '--host runtime:rt-1'
        }
      ]
    }
  })

  const parsed = parseOrcaHostListJson(sampleJson)
  assertStrictJsonValue(parsed, 'parsedSshHosts')
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].hostId, 'ssh:ssh-dev-box')
  assert.equal(parsed[0].name, 'dev-box')
  assert.equal(parsed[0].connected, true)
  assert.equal(parsed[1].hostId, 'ssh:ssh-backup')

  let loads = 0
  const registry = new SshHostRegistry({
    ttlMs: 15_000,
    loader: async () => {
      loads++
      return parsed
    }
  })
  const first = await registry.getHosts()
  const second = await registry.getHosts()
  assert.equal(loads, 1)
  assert.equal(first.length, 2)
  assert.equal(second.length, 2)
  await registry.getHosts(true)
  assert.equal(loads, 2)
  const found = await registry.findByHostId('ssh:ssh-dev-box')
  assert.equal(found?.name, 'dev-box')
})

test('validateSshAlias 与 buildSshExecArgs: 严防选项注入与命令拼接，用户路径绝不出现在 argv', async () => {
  assert.equal(validateSshAlias('dev-box').ok, true)
  assert.equal(validateSshAlias('root@10.0.0.1').ok, true)
  assert.equal(validateSshAlias('-oProxyCommand=id').ok, false)
  assert.equal(validateSshAlias('Server; rm -rf /').ok, false)
  assert.equal(validateSshAlias('Server$(whoami)').ok, false)
  assert.equal(validateSshAlias('Server`id`').ok, false)
  assert.equal(validateSshAlias('').ok, false)

  const dir = makeTempDir()
  const unusualPath = path.join(dir, "中文 目录 $(echo hello); 'quoted'")
  fs.mkdirSync(unusualPath)
  const args = buildSshExecArgs('dev-box')
  assert.deepEqual(args.slice(0, -1), [
    '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=25', '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3', '-o', 'StrictHostKeyChecking=accept-new', '--', 'dev-box'
  ])
  assert.equal(args.join(' ').includes(unusualPath), false)
  const res = await checkRemoteDirectory('dev-box', unusualPath, { pool: localPool() })
  assert.deepEqual(res, { ok: true, path: unusualPath })
})

for (const shell of ['sh', 'bash', 'zsh']) {
  test(`${shell} 启动明文 SSH 脚本，复用同一进程查询、列出、读取并写回文件`, async () => {
    const dir = fs.realpathSync(makeTempDir())
    const name = "O'Brien 记录.txt"
    const target = path.join(dir, name)
    fs.writeFileSync(target, '开始\n')
    let starts = 0
    const pool = localPool({
      start: alias => {
        const command = buildSshExecArgs(alias).at(-1)!
        assert.ok(command.startsWith("exec python3 -u -c '"))
        assert.ok(command.includes('def handle(req):'))
        starts++
        return spawn(shell, ['-c', command])
      }
    })

    const alias = 'shell-test'
    const stat = await pool.request(alias, { action: 'stat', path: target })
    assert.equal(stat.isFile, true)
    const listing = await pool.request(alias, { action: 'list', path: dir })
    assert.deepEqual((listing.entries as { name: string }[]).map(entry => entry.name), [name])
    const original = await pool.request(alias, { action: 'read_shadow', path: target })
    assert.equal(Buffer.from(String(original.dataBase64), 'base64').toString(), '开始\n')
    const text = "更新 '内容'\n"
    const written = await pool.request(alias, {
      action: 'write_atomic', path: target, expectedSha256: original.sha256,
      dataBase64: Buffer.from(text).toString('base64')
    })
    assert.equal(written.ok, true)
    assert.equal(fs.readFileSync(target, 'utf8'), text)
    const read = await pool.request(alias, { action: 'read_raw', path: target })
    assert.equal(Buffer.from(String(read.dataBase64), 'base64').toString(), text)
    assert.equal(starts, 1)
  })
}

test('SSH 只读脚本真实执行测试: 支持空格、中文、特殊字符、隐藏文件与工作区匹配', async () => {
  const baseDir = makeTempDir('orca-file-explorer-test-ssh-py-')
  const weirdDir = path.join(baseDir, "中文 目录 'test' $(safe)")
  fs.mkdirSync(weirdDir)
  fs.mkdirSync(path.join(weirdDir, 'src'))
  fs.mkdirSync(path.join(weirdDir, 'node_modules'))
  fs.writeFileSync(path.join(weirdDir, 'README.md'), '# 远端文档\n内容', 'utf8')
  fs.writeFileSync(path.join(weirdDir, '.env'), 'KEY=1', 'utf8')
  fs.writeFileSync(path.join(weirdDir, 'logo.svg'), '<svg><script>x()</script><circle r="3"/></svg>', 'utf8')
  fs.writeFileSync(path.join(weirdDir, 'big.txt'), 'x'.repeat(300 * 1024), 'utf8')

  const pool = localPool()
  const resolver = new IconThemeResolver({ pluginsDir: makeTempDir() })
  const hostId = 'ssh:ssh-dev-box'
  const rootKey = `${hostId}::${weirdDir}`
  const workspaces = [{ id: 'ws-ssh-dev', path: weirdDir, hostId }]

  // 1. checkRemoteDirectory
  const checked = await checkRemoteDirectory('dev-box', weirdDir, { pool })
  assertStrictJsonValue(checked, 'checkRemoteDirectory')
  assert.equal(checked.ok, true)

  // 2. listRemoteDirectory（隐藏 .env 与排除 node_modules）
  const listing = await listRemoteDirectory('dev-box', hostId, rootKey, weirdDir, {
    variant: 'dark',
    showHidden: false,
    excludePatterns: ['node_modules'],
    iconResolver: resolver,
    workspaces,
    pool
  })
  assertStrictJsonValue(listing, 'listRemoteDirectory')
  assert.equal(listing.hostId, hostId)
  assert.equal(listing.rootKey, rootKey)
  assert.deepEqual(
    listing.entries.map((e) => e.name),
    ['src', 'big.txt', 'logo.svg', 'README.md']
  )
  const readmeEntry = listing.entries.find((e) => e.name === 'README.md')!
  assert.equal(readmeEntry.workspaceId, 'ws-ssh-dev')
  assert.equal(readmeEntry.relativeToWorkspace, 'README.md')
  assert.equal('expandedIconKey' in readmeEntry, false)

  // 3. readRemotePreviewPayload（Markdown、SVG 净化、大文本 256 KB 截断）
  const mdPreview = await readRemotePreviewPayload('dev-box', hostId, path.join(weirdDir, 'README.md'), {
    hostLabel: 'dev-box',
    variant: 'dark',
    iconResolver: resolver,
    workspaces,
    pool
  })
  assertStrictJsonValue(mdPreview, 'remotePreview:md')
  assert.equal(mdPreview.kind, 'markdown')
  assert.equal(mdPreview.text, '# 远端文档\n内容')
  assert.equal(mdPreview.workspaceId, 'ws-ssh-dev')

  const svgPreview = await readRemotePreviewPayload('dev-box', hostId, path.join(weirdDir, 'logo.svg'), {
    hostLabel: 'dev-box',
    variant: 'dark',
    iconResolver: resolver,
    workspaces,
    pool
  })
  assertStrictJsonValue(svgPreview, 'remotePreview:svg')
  assert.equal(svgPreview.kind, 'image')
  assert.ok(svgPreview.dataUri?.startsWith('data:image/svg+xml;base64,'))
  const decodedSvg = Buffer.from(svgPreview.dataUri!.split(',')[1], 'base64').toString('utf8')
  assert.ok(!decodedSvg.includes('<script'))

  const bigTextPreview = await readRemotePreviewPayload('dev-box', hostId, path.join(weirdDir, 'big.txt'), {
    hostLabel: 'dev-box',
    variant: 'dark',
    iconResolver: resolver,
    workspaces,
    pool
  })
  assertStrictJsonValue(bigTextPreview, 'remotePreview:bigText')
  assert.equal(bigTextPreview.kind, 'code')
  assert.equal(bigTextPreview.truncated, true)
  assert.equal(bigTextPreview.text?.length, 256 * 1024)
})

test('formatSshError 与 SSH 断网/认证失败优雅降级提示', async () => {
  assert.ok(formatSshError('dev-box', { stderr: 'Permission denied (publickey).' }).includes('认证失败'))
  assert.ok(formatSshError('dev-box', { killed: true, message: 'timed out' }).includes('超时'))
  assert.ok(formatSshError('dev-box', { stderr: 'ssh: Could not resolve hostname' }).includes('无法连接'))

  const resolver = new IconThemeResolver({ pluginsDir: makeTempDir() })
  const offlineListing = await listRemoteDirectory('dev-box', 'ssh:id1', 'ssh:id1::/home/u', '/home/u', {
    variant: 'dark',
    showHidden: false,
    excludePatterns: [],
    iconResolver: resolver,
    workspaces: [],
    pool: localPool({ start: () => spawn('ssh', ['-F', os.devNull, '-p', '0', 'localhost']) })
  })
  assertStrictJsonValue(offlineListing, 'offlineListing')
  assert.ok(offlineListing.error?.includes('dev-box'))
  assert.deepEqual(offlineListing.entries, [])
})

test('parseOrcaEnvironmentListJson / discoverSshHosts / fetchRemoteEnvironmentWorkspaces: 精确打通 sshTargetId <-> environment 关联并容错单台失败', async () => {
  const hostListJson = JSON.stringify({
    id: 'local',
    ok: true,
    result: {
      hosts: [
        {
          kind: 'ssh',
          name: 'gpu-cluster',
          id: 'ssh-gpu-cluster',
          selector: '--host ssh:ssh-gpu-cluster',
          connected: true
        },
        {
          kind: 'ssh',
          name: 'offline-host',
          id: 'ssh-offline',
          selector: '--host ssh:ssh-offline',
          connected: false
        },
        {
          kind: 'ssh',
          name: 'broken-host',
          id: 'ssh-broken',
          selector: '--host ssh:ssh-broken',
          connected: true
        }
      ]
    }
  })

  const envListJson = JSON.stringify({
    id: 'local',
    ok: true,
    result: {
      environments: [
        {
          id: '22222222-3333-4444-5555-666666666666',
          name: 'gpu-cluster',
          updatedAt: 1796812829345,
          connectionDependency: 'ssh-tunnel',
          orcadDeployment: {
            sshTargetId: 'ssh-gpu-cluster',
            localPort: 49562,
            remotePort: 6768
          }
        },
        {
          id: 'env-offline-1',
          name: 'offline-host',
          orcadDeployment: { sshTargetId: 'ssh-offline' }
        },
        {
          id: 'env-broken-1',
          name: 'broken-host',
          orcadDeployment: { sshTargetId: 'ssh-broken' }
        },
        {
          id: 'env-non-ssh',
          name: 'Plain_Paired_Mac'
        }
      ]
    }
  })

  const bindings = parseOrcaEnvironmentListJson(envListJson)
  assert.equal(bindings.length, 3)
  assert.equal(bindings[0].sshHostId, 'ssh:ssh-gpu-cluster')
  assert.equal(bindings[0].envName, 'gpu-cluster')
  assert.equal(bindings[0].runtimeHostId, 'runtime:22222222-3333-4444-5555-666666666666')

  const merged = mergeSshHostsWithEnvironments(parseOrcaHostListJson(hostListJson), bindings)
  assertStrictJsonValue(merged, 'mergedSshHosts')
  assert.equal(merged[0].envId, '22222222-3333-4444-5555-666666666666')
  assert.equal(merged[0].envName, 'gpu-cluster')
  assert.equal(merged[0].runtimeHostId, 'runtime:22222222-3333-4444-5555-666666666666')

  const discovered = await discoverSshHosts({
    locateOrcaBin: () => '/usr/local/bin/orca',
    execOrca: async (_bin, args) => {
      if (args[0] === 'host') return { stdout: hostListJson, stderr: '' }
      if (args[0] === 'environment') return { stdout: envListJson, stderr: '' }
      return { stdout: '{}', stderr: '' }
    }
  })
  assertStrictJsonValue(discovered, 'discoveredSshHosts')
  assert.equal(discovered.length, 3)
  assert.equal(discovered[0].envName, 'gpu-cluster')

  const worktreeCliCalls: string[][] = []
  const remoteWorkspaces = await fetchRemoteEnvironmentWorkspaces(discovered, {
    locateOrcaBin: () => '/usr/local/bin/orca',
    timeoutMs: 4_000,
    execOrca: async (_bin, args) => {
      worktreeCliCalls.push(args)
      if (args.includes('broken-host')) {
        throw new Error('tunnel timeout')
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            worktrees: [
              {
                id: '11111111-2222-3333-4444-555555555555::/data/home/alice',
                path: '/data/home/alice',
                hostId: 'local',
                displayName: 'alice',
                branch: '',
                isArchived: false
              }
            ]
          }
        }),
        stderr: ''
      }
    }
  })

  // 离线主机 offline-host 不应发起 CLI 请求；broken-host 失败不影响 gpu-cluster
  assert.equal(worktreeCliCalls.length, 2)
  assert.equal(worktreeCliCalls.some((a) => a.includes('offline-host')), false)
  assert.equal(remoteWorkspaces.length, 1)
  assert.equal(remoteWorkspaces[0].hostId, 'ssh:ssh-gpu-cluster')
  assert.equal(remoteWorkspaces[0].envName, 'gpu-cluster')
  assert.equal(remoteWorkspaces[0].path, '/data/home/alice')
  assert.equal(remoteWorkspaces[0].id, '11111111-2222-3333-4444-555555555555::/data/home/alice')

  // 直接校验 parseRemoteWorktreeListJson 跳过 isArchived 项
  const parsedWt = parseRemoteWorktreeListJson(
    JSON.stringify({
      result: {
        worktrees: [
          { id: 'wt-1', path: '/data/a', isArchived: true },
          { id: 'wt-2', path: '/data/b/', displayName: 'proj-b', branch: 'main' }
        ]
      }
    }),
    'ssh:id1',
    'env1'
  )
  assert.equal(parsedWt.length, 1)
  assert.equal(parsedWt[0].path, '/data/b')
  assert.equal(parsedWt[0].branch, 'main')
})

test('resolveRemoteRealPath / readRemoteFileBuffer / formatRemoteFsError: 实测软链接目标根追踪、原文件拉取与权限错误中文提示', async () => {
  const baseDir = makeTempDir('orca-file-explorer-test-ssh-sym-')
  const realBase = fs.realpathSync(baseDir)
  const fakeHome = path.join(realBase, 'data', 'home', 'alice')
  const fakeRunTarget = path.join(realBase, 'data', 'run01', 'alice')
  const projDir = path.join(fakeRunTarget, 'proj', 'ml-eval')
  fs.mkdirSync(fakeHome, { recursive: true })
  fs.mkdirSync(projDir, { recursive: true })
  fs.symlinkSync(fakeRunTarget, path.join(fakeHome, 'run'))

  const targetImg = path.join(projDir, 'fig.png')
  const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
  fs.writeFileSync(targetImg, imgBytes)

  const pool = localPool()
  const viaSymlinkPath = path.join(fakeHome, 'run', 'proj', 'ml-eval', 'fig.png')

  // 1. resolveRemoteRealPath 精准解析 realPath 与软链接目标根目录 fakeRunTarget
  const rp = await resolveRemoteRealPath('gpu-cluster', viaSymlinkPath, {
    mountedRoot: fakeHome,
    pool
  })
  assertStrictJsonValue(rp, 'resolveRemoteRealPath')
  assert.equal(rp.ok, true)
  if (rp.ok) {
    assert.equal(rp.realPath, targetImg)
    assert.equal(rp.symlinkRootDir, fakeRunTarget)
    assert.equal(rp.mountedRootRealPath, fakeHome)
    assert.equal(rp.isDir, false)
    assert.ok(rp.homeDir.startsWith('/'))
  }

  // 2. readRemoteFileBuffer 完整拉取原文件，并校验超限提示
  assert.equal(MAX_REMOTE_IMAGE_BYTES, 12 * 1024 * 1024)
  assert.equal(MAX_REMOTE_QUICKLOOK_BYTES, 25 * 1024 * 1024)
  const fetched = await readRemoteFileBuffer('gpu-cluster', viaSymlinkPath, {
    pool
  })
  assert.equal(fetched.ok, true)
  if (fetched.ok) {
    assert.deepEqual(fetched.data, imgBytes)
    assert.equal(fetched.size, imgBytes.length)
  }

  const tooBig = await readRemoteFileBuffer('gpu-cluster', viaSymlinkPath, {
    maxBytes: 4,
    pool
  })
  assert.equal(tooBig.ok, false)
  if (!tooBig.ok) {
    assert.equal(tooBig.tooLarge, true)
    assert.ok(tooBig.error.includes('超出 Quick Look 拉取上限'))
  }

  // 3. Permission denied 中文提示清晰准确
  assert.equal(
    formatRemoteFsError("[Errno 13] Permission denied: '/root'", 'dir'),
    '当前 SSH 账号没有读取该目录的权限。'
  )
  assert.equal(
    formatRemoteFsError("Permission denied: '/etc/shadow'", 'file'),
    '当前 SSH 账号没有读取该文件的权限。'
  )
})

test('validateSshAlias 与 parseSshConfigHostAliases: 校验空白/中文主机别名并给出 ~/.ssh/config 不匹配中文提示', () => {
  const aliases = parseSshConfigHostAliases(`
    # 注释行
    Host dev-box compute-node
      HostName 10.0.0.1
    Host *.internal *
      User root
    Host "Quoted_Alias"
      HostName 10.0.0.2
  `)
  assert.equal(aliases.has('dev-box'), true)
  assert.equal(aliases.has('compute-node'), true)
  assert.equal(aliases.has('Quoted_Alias'), true)
  assert.equal(aliases.has('*'), false)
  assert.equal(aliases.has('*.internal'), false)

  // 含中文或空格的展示名且不在 ~/.ssh/config 中 -> 返回清晰可读的中文提示
  const cnMismatch = validateSshAlias('示例 GPU 集群', { sshConfigAliases: aliases })
  assert.equal(cnMismatch.ok, false)
  if (!cnMismatch.ok) {
    assert.equal(cnMismatch.error, SSH_ALIAS_MISMATCH_HINT())
  }

  const spaceMismatch = validateSshAlias('My Server', { sshConfigAliases: aliases })
  assert.equal(spaceMismatch.ok, false)
  if (!spaceMismatch.ok) {
    assert.equal(spaceMismatch.error, SSH_ALIAS_MISMATCH_HINT())
  }

  // 合法别名直接放行
  assert.equal(validateSshAlias('dev-box', { sshConfigAliases: aliases }).ok, true)
})

test('REMOTE_PYTHON_SCRIPT 实测: offset 字节预算分页、POSIX 反斜杠与尾空格保留、homeRealPath、statRemoteFile 与 FIFO 拦截', async () => {
  if (process.platform === 'win32') return
  const baseDir = makeTempDir('orca-file-explorer-test-ssh-p1-')
  const realBase = fs.realpathSync(baseDir)
  // 1. 构造含反斜杠、尾空格及多文件的远端目录
  const weirdBackslash = 'file\\with\\backslash.txt'
  const weirdTrailingSpace = 'trailing space '
  fs.writeFileSync(path.join(realBase, weirdBackslash), 'bs-content', 'utf8')
  fs.writeFileSync(path.join(realBase, weirdTrailingSpace), 'ts-content', 'utf8')
  for (let i = 0; i < 30; i++) {
    fs.writeFileSync(path.join(realBase, `f-${String(i).padStart(2, '0')}-${'a'.repeat(40)}.txt`), 'x', 'utf8')
  }

  // 构造 FIFO 命名管道验证 preview/read_file/stat 均不阻塞
  const fifoPath = path.join(realBase, 'remote.fifo')
  execFileSync('mkfifo', [fifoPath])

  const pool = localPool()
  const resolver = new IconThemeResolver({ pluginsDir: makeTempDir() })
  const hostId = 'ssh:ssh-p1-test'
  const rootKey = `${hostId}::${realBase}`

  // A. offset + 字节预算分页遍历全部 33 项，并确认特殊文件名未遭篡改
  const allNames: string[] = []
  let offset = 0
  let pages = 0
  while (true) {
    const page = await listRemoteDirectory('dev-box', hostId, rootKey, realBase, {
      variant: 'dark',
      showHidden: false,
      excludePatterns: [],
      iconResolver: resolver,
      workspaces: [],
      offset,
      limit: 400,
      maxResponseBytes: 3072,
      pool
    })
    assertStrictJsonValue(page, `remoteList:page${pages}`)
    assert.equal(page.totalCount, 33)
    allNames.push(...page.entries.map((e) => e.name))
    pages++
    if (!page.hasMore) break
    assert.ok((page.nextOffset ?? 0) > offset)
    offset = page.nextOffset!
  }
  assert.ok(pages >= 2, `远端列表应按字节预算分成多页，实际 ${pages} 页`)
  assert.equal(new Set(allNames).size, 33)
  assert.equal(allNames.includes(weirdBackslash), true, '远端文件名反斜杠不得被改写成 /')
  assert.equal(allNames.includes(weirdTrailingSpace), true, '远端文件名尾部空格不得被 trim 丢弃')

  // B. 实际读取含尾空格与反斜杠的远端文件预览
  const bsPreview = await readRemotePreviewPayload('dev-box', hostId, `${realBase}/${weirdBackslash}`, {
    hostLabel: 'dev-box',
    variant: 'dark',
    iconResolver: resolver,
    workspaces: [],
    pool
  })
  assert.equal(bsPreview.text, 'bs-content')
  const tsPreview = await readRemotePreviewPayload('dev-box', hostId, `${realBase}/${weirdTrailingSpace}`, {
    hostLabel: 'dev-box',
    variant: 'dark',
    iconResolver: resolver,
    workspaces: [],
    pool
  })
  assert.equal(tsPreview.text, 'ts-content')

  // C. resolveRemoteRealPath 返回 homeRealPath
  const rp = await resolveRemoteRealPath('dev-box', `${realBase}/${weirdBackslash}`, {
    pool
  })
  assert.equal(rp.ok, true)
  if (rp.ok) {
    assert.ok(rp.homeRealPath && rp.homeRealPath.startsWith('/'))
  }

  // D. statRemoteFile 对普通文件与 FIFO 准确返回 isFile/size/mtimeMs
  const stRegular = await statRemoteFile('dev-box', `${realBase}/${weirdBackslash}`, {
    pool
  })
  assertStrictJsonValue(stRegular, 'statRemoteFile:regular')
  assert.equal(stRegular.ok, true)
  if (stRegular.ok) {
    assert.equal(stRegular.isFile, true)
    assert.equal(stRegular.size, 10)
    assert.ok(stRegular.mtimeMs > 0)
  }

  const stFifo = await statRemoteFile('dev-box', fifoPath, { pool })
  assert.equal(stFifo.ok, true)
  if (stFifo.ok) {
    assert.equal(stFifo.isFile, false)
  }

  // E. 远端 FIFO 预览与读取必须瞬间拦截，绝不阻塞
  const t0 = Date.now()
  const fifoPreview = await readRemotePreviewPayload('dev-box', hostId, fifoPath, {
    hostLabel: 'dev-box',
    variant: 'dark',
    iconResolver: resolver,
    workspaces: [],
    pool
  })
  assert.ok(Date.now() - t0 < 2000)
  assert.ok(fifoPreview.error?.includes('特殊文件'))

  const fifoRead = await readRemoteFileBuffer('dev-box', fifoPath, { pool })
  assert.equal(fifoRead.ok, false)
  if (!fifoRead.ok) {
    assert.ok(fifoRead.error.includes('特殊文件'))
  }
})

test('常驻 SSH 并发请求复用一个进程，按顺序读取真实文件并过滤登录提示', async () => {
  const dir = makeTempDir()
  const paths = Array.from({ length: 24 }, (_, i) => path.join(dir, `正文${i}.txt`))
  for (const target of paths) fs.writeFileSync(target, target)
  let processes = 0
  const pool = localPool({
    start: () => {
      processes++
      return spawn('python3', ['-u', '-c', 'print(\'{"message":"登录成功"}\', end="", flush=True)\n' + REMOTE_PYTHON_SCRIPT])
    }
  })
  pool.warmup('shared')
  const replies = await Promise.all(paths.map((target) => pool.request('shared', { action: 'preview', path: target })))
  for (const [i, reply] of replies.entries()) {
    assertStrictJsonValue(reply)
    assert.equal(reply.ok, true)
    assert.equal(reply.path, paths[i])
    assert.equal(reply.id, i + 2)
    assert.equal(Buffer.from(String(reply.dataBase64), 'base64').toString(), paths[i])
  }
  assert.equal(processes, 1)
})

test('冷启动和前序目录的等待时间不占用后续请求的执行时间', async () => {
  const dir = makeTempDir()
  const paths = ['first', 'second', 'third'].map((name) => path.join(dir, name))
  for (const target of paths) fs.mkdirSync(target)
  const child = spawn('python3', ['-u', '-c', REMOTE_PYTHON_SCRIPT])
  const pool = localPool({ start: () => child, startupMs: 1500, requestMs: 1500 })

  // 延迟实际管道的首次写入，再延迟第二次读取，使总等待超过一次执行时限。
  child.stdin.cork()
  const releaseWrite = setTimeout(() => child.stdin.uncork(), 1100)
  let releaseRead: ReturnType<typeof setTimeout> | undefined
  try {
    const replies = await Promise.all(paths.map((target, index) =>
      pool.request('slow-start', { action: 'list', path: target }).then((reply) => {
        if (index === 0) {
          child.stdout.pause()
          releaseRead = setTimeout(() => child.stdout.resume(), 750)
        }
        return reply
      })
    ))
    assert.deepEqual(replies.map((reply) => [reply.id, reply.ok, reply.path]), [
      [1, true, paths[0]], [2, true, paths[1]], [3, true, paths[2]]
    ])
  } finally {
    clearTimeout(releaseWrite)
    clearTimeout(releaseRead)
    child.stdout.resume()
  }
})

test('已建立的管道断开后为当前请求重连一次，随后继续处理队列', async () => {
  const children: ChildProcessWithoutNullStreams[] = []
  const pool = localPool({ start: () => {
    const child = spawn('python3', ['-u', '-c', REMOTE_PYTHON_SCRIPT])
    children.push(child)
    return child
  } })
  const stat = { action: 'stat', path: makeTempDir() }
  await pool.request('reconnect', stat)
  children[0].stdin.cork()
  const first = pool.request('reconnect', stat)
  const second = pool.request('reconnect', stat)
  children[0].kill('SIGKILL')
  assert.deepEqual((await Promise.all([first, second])).map((r) => [r.id, r.ok]), [[2, true], [3, true]])
  assert.equal(children.length, 2)
})

test('重连时再次断开直接报告错误，单个请求不会触发第三次建连', async () => {
  const children: ChildProcessWithoutNullStreams[] = []
  const pool = localPool({ start: () => {
    const child = spawn('python3', ['-u', '-c', REMOTE_PYTHON_SCRIPT])
    children.push(child)
    if (children.length === 2) {
      child.stdin.cork()
      child.once('spawn', () => child.kill('SIGKILL'))
    }
    return child
  } })
  const stat = { action: 'stat', path: makeTempDir() }
  await pool.request('broken', stat)
  children[0].stdin.cork()
  const pending = pool.request('broken', stat)
  children[0].kill('SIGKILL')
  await assert.rejects(pending, /连接已断开/)
  assert.equal(children.length, 2)
})

test('空闲回收后再次建立连接，disposeAll 等待每个真实子进程退出并结束待处理请求', async () => {
  const children: ChildProcessWithoutNullStreams[] = []
  const pool = localPool({ idleMs: 80, start: () => {
    const child = spawn('python3', ['-u', '-c', REMOTE_PYTHON_SCRIPT])
    children.push(child)
    return child
  } })
  const stat = { action: 'stat', path: makeTempDir() }
  await pool.request('idle', stat)
  await once(children[0], 'close')
  await Promise.all([pool.request('idle', stat), pool.request('second-host', stat)])
  assert.equal(children.length, 3)
  children[1].stdin.cork()
  const inFlight = assert.rejects(pool.request('idle', stat), /会话已关闭/)
  const queued = assert.rejects(pool.request('idle', stat), /会话已关闭/)
  await Promise.all([pool.disposeAll(), inFlight, queued])
  for (const child of children) assert.ok(child.exitCode !== null || child.signalCode !== null)
  await assert.rejects(pool.request('idle', stat), /会话已关闭/)
})

test('真实文件超过协议单行上限时终止管道并释放缓冲，后续仍能查询目录', async () => {
  const dir = makeTempDir()
  const file = path.join(dir, 'large.txt')
  fs.writeFileSync(file, Buffer.alloc(256 * 1024, 65))
  const pool = localPool({ maxLineBytes: 1024 })
  await assert.rejects(pool.request('bounded', { action: 'preview', path: file }), /单行超过/)
  const reply = await pool.request('bounded', { action: 'stat', path: file })
  assert.equal(reply.size, 256 * 1024)
})

test('取消排队或执行中的请求以及请求超时均不触发重试', async () => {
  const children: ChildProcessWithoutNullStreams[] = []
  const pool = localPool({ requestMs: 150, start: () => {
    const child = spawn('python3', ['-u', '-c', REMOTE_PYTHON_SCRIPT])
    children.push(child)
    return child
  } })
  const stat = { action: 'stat', path: makeTempDir() }
  await pool.request('cancel', stat)
  children[0].stdin.cork()
  const running = new AbortController()
  const queued = new AbortController()
  const first = assert.rejects(pool.request('cancel', stat, running.signal), /已取消/)
  const second = assert.rejects(pool.request('cancel', stat, queued.signal), /已取消/)
  queued.abort()
  running.abort()
  await Promise.all([first, second])
  assert.equal(children.length, 1)
  children[0].stdin.uncork()
  assert.equal((await pool.request('cancel', stat)).ok, true)
  assert.equal(children.length, 1)
  await pool.request('timeout', stat)
  children[1].stdin.cork()
  await assert.rejects(pool.request('timeout', stat), /超时/)
  assert.equal(children.length, 2)
})

test('远端找不到 python3 时立即报告中文原因', async () => {
  if (process.platform === 'win32') return
  const pool = localPool({
    start: () => spawn('/bin/sh', ['-c', buildSshExecArgs('missing').at(-1)!], { env: { PATH: '/nonexistent' } })
  })
  await assert.rejects(pool.request('missing', { action: 'stat', path: '/' }), /未安装 python3/)
})

test('复用软链接前缀时仍然识别嵌套软链接及重新指向的目录', async () => {
  if (process.platform === 'win32') return
  const root = fs.realpathSync(makeTempDir())
  const pool = localPool()
  const first = path.join(root, 'first')
  const second = path.join(root, 'second')
  for (const dir of [first, second]) {
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'data'), 'content')
  }
  const link = path.join(root, 'run')
  fs.symlinkSync(first, link)
  fs.symlinkSync(second, path.join(first, 'nested'))
  const options = { pool, mountedRoot: root }
  const original = await resolveRemoteRealPath('links', path.join(link, 'data'), options)
  assert.ok(original.ok && original.symlinkPrefix)
  if (!original.ok || !original.symlinkPrefix) return
  const cached = { ...options, symlinkPrefix: original.symlinkPrefix }
  const nested = await resolveRemoteRealPath('links', path.join(link, 'nested', 'data'), cached)
  assert.ok(nested.ok && nested.realPath === path.join(second, 'data') && nested.symlinkRootDir === second)
  fs.unlinkSync(link)
  fs.symlinkSync(second, link)
  const moved = await resolveRemoteRealPath('links', path.join(link, 'data'), cached)
  assert.ok(moved.ok && moved.realPath === path.join(second, 'data') && moved.symlinkRootDir === second)
})
