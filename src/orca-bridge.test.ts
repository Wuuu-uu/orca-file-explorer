// 自动隐藏文件夹工作区桥接与本机 Orca CLI 定位单元测试（含 /、盘符根与 $HOME 安全防呆）。
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test, beforeEach } from 'orca/testing'
import { setLocale } from './i18n.ts'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  REMOTE_DESKTOP_SWITCH_FALLBACK_HINT,
  REMOTE_HOST_NOT_CONNECTED_HINT,
  UNSAFE_REMOTE_BRIDGE_HINT,
  UNSAFE_ROOT_BRIDGE_HINT,
  bridgeLocalFolderWorkspace,
  execOrcaCli,
  fetchSupportedWorkspaces,
  isUnsafeBridgeRoot,
  isUnsafeRemoteBridgeRoot,
  locateOrcaBinary,
  mapDesktopWorkspaces,
  newFolderSetupForRollback,
  mergeWorkspaceLists,
  openOrBridgeLocalFile,
  openOrBridgeRemoteFile,
  resolveDirectWindowsOrcaCommand,
  resolveSafeBridgeDir,
  resolveSafeRemoteBridgeDir
} from './orca-bridge.ts'

const bridgeTempDirs: string[] = []
function makeBridgeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-file-explorer-test-bridge-test-'))
  bridgeTempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (bridgeTempDirs.length > 0) {
    fs.rmSync(bridgeTempDirs.pop()!, { recursive: true, force: true })
  }
})

beforeEach(() => setLocale('zh-CN'))

test('locateOrcaBinary: 依次检查 ORCA_CLI_COMMAND、macOS App 内置路径与跨平台 PATH', () => {
  // 1. 环境变量显式指定命令名
  assert.equal(
    locateOrcaBinary({
      env: { ORCA_CLI_COMMAND: 'orca-custom' },
      platform: 'linux',
      existsSync: () => false
    }),
    'orca-custom'
  )

  // 2. macOS App bundle 内置路径
  assert.equal(
    locateOrcaBinary({
      env: { PATH: '' },
      platform: 'darwin',
      existsSync: (p) => p === '/Applications/Orca.app/Contents/Resources/bin/orca'
    }),
    '/Applications/Orca.app/Contents/Resources/bin/orca'
  )

  // 3. Windows PATH 兼容 orca.cmd / orca.exe
  assert.equal(
    locateOrcaBinary({
      env: { PATH: 'C:\\Tools;C:\\Program Files\\Orca' },
      platform: 'win32',
      existsSync: (p) => p === 'C:\\Program Files\\Orca\\orca.cmd'
    }),
    'C:\\Program Files\\Orca\\orca.cmd'
  )

  // 4. Linux PATH 查找
  assert.equal(
    locateOrcaBinary({
      env: { PATH: '/usr/bin:/usr/local/bin' },
      platform: 'linux',
      existsSync: (p) => p === '/usr/local/bin/orca'
    }),
    '/usr/local/bin/orca'
  )

  // 5. 全未命中返回 null
  assert.equal(
    locateOrcaBinary({
      env: { PATH: '/usr/bin' },
      platform: 'linux',
      existsSync: () => false
    }),
    null
  )
})

test('isUnsafeBridgeRoot 与 resolveSafeBridgeDir: 严格拦截 /、盘符根与 $HOME，安全回退父目录', () => {
  const macHome = '/Users/alice'
  assert.equal(isUnsafeBridgeRoot('/', { homeDir: macHome, platform: 'darwin' }), true)
  assert.equal(isUnsafeBridgeRoot('/Users/alice', { homeDir: macHome, platform: 'darwin' }), true)
  assert.equal(isUnsafeBridgeRoot('/Users/alice/', { homeDir: macHome, platform: 'darwin' }), true)
  assert.equal(isUnsafeBridgeRoot('/Users/alice/Projects/slides', { homeDir: macHome, platform: 'darwin' }), false)

  // Windows 盘符根、UNC 根与主目录保护
  const winHome = 'C:\\Users\\alice'
  assert.equal(isUnsafeBridgeRoot('C:\\', { homeDir: winHome, platform: 'win32' }), true)
  assert.equal(isUnsafeBridgeRoot('D:/', { homeDir: winHome, platform: 'win32' }), true)
  assert.equal(isUnsafeBridgeRoot('\\\\fileserver\\share', { homeDir: winHome, platform: 'win32' }), true)
  assert.equal(isUnsafeBridgeRoot('C:\\Users\\alice', { homeDir: winHome, platform: 'win32' }), true)
  assert.equal(isUnsafeBridgeRoot('C:\\Users\\alice\\Docs', { homeDir: winHome, platform: 'win32' }), false)

  // 挂载了 $HOME 但文件在更深子目录 -> 回退为文件父目录
  const fallbackSub = resolveSafeBridgeDir('/Users/alice/Documents/papers/a.pdf', '/Users/alice', {
    homeDir: macHome,
    platform: 'darwin'
  })
  assert.deepEqual(fallbackSub, { ok: true, dir: '/Users/alice/Documents/papers' })

  // 挂载了 $HOME 且文件直接位于 $HOME 下 -> 拒绝并提示
  const blockedHome = resolveSafeBridgeDir('/Users/alice/notes.md', '/Users/alice', {
    homeDir: macHome,
    platform: 'darwin'
  })
  assert.deepEqual(blockedHome, { ok: false, reason: UNSAFE_ROOT_BRIDGE_HINT() })

  // 挂载了 / 且文件直接位于 / 下 -> 拒绝并提示
  const blockedRoot = resolveSafeBridgeDir('/hosts.txt', '/', {
    homeDir: macHome,
    platform: 'darwin'
  })
  assert.deepEqual(blockedRoot, { ok: false, reason: UNSAFE_ROOT_BRIDGE_HINT() })

  // 正常挂载的子目录 -> 直接桥接该挂载根
  const normalSub = resolveSafeBridgeDir('/Users/alice/Slides/2026/deck.pptx', '/Users/alice/Slides', {
    homeDir: macHome,
    platform: 'darwin'
  })
  assert.deepEqual(normalSub, { ok: true, dir: '/Users/alice/Slides' })
})

test('bridgeLocalFolderWorkspace: 自动注册隐藏工作区并调用 project.setHidden，失败时回退 repo hide', async () => {
  const targetDir = path.resolve('/tmp/orca-bridge-demo/slides')
  const targetFile = path.join(targetDir, 'talk.pdf')

  // 场景 A：project.setHidden 成功
  let workspaceListCalls = 0
  let hidden = false
  let capturedOrcaApi: OrcaWorkerApi | null = null
  const hostA = mockHost({
    results: {
      'workspace.list': () => {
        workspaceListCalls++
        if (workspaceListCalls === 1) {
          return { workspaces: [], truncated: false }
        }
        return {
          workspaces: [
            {
              id: 'ws-folder-bridged',
              kind: 'folder',
              name: 'slides',
              path: targetDir,
              branch: null,
              hostId: 'local'
            }
          ],
          truncated: false
        }
      },
      'project.list': () => ({
        projects: [
          {
            id: 'repo:repo-123',
            hidden,
            name: 'slides',
            kind: 'folder',
            hostId: 'local',
            path: targetDir
          }
        ],
        truncated: false
      }),
      'project.setHidden': () => { hidden = true; return { hostId: 'local', hidden } }
    }
  })

  const workerA = await mountWorker(
    {
      default(orca) {
        capturedOrcaApi = orca
      }
    },
    { host: hostA }
  )

  const cliCallsA: Array<{ bin: string; args: string[] }> = []
  const resA = await bridgeLocalFolderWorkspace(capturedOrcaApi!, targetFile, [targetDir], {
    locateOrcaBin: () => '/usr/local/bin/orca',
    homeDir: '/Users/alice',
    retryDelayMs: 0,
    execOrca: async (bin, args) => {
      cliCallsA.push({ bin, args })
      if (args[1] === 'list') return { stdout: JSON.stringify({ result: { repos: [] } }), stderr: '' }
      return {
        stdout: JSON.stringify({ ok: true, result: { repo: { id: 'repo-123', path: targetDir } } }),
        stderr: ''
      }
    }
  })

  assert.equal(resA.ok, true)
  if (resA.ok) {
    assert.equal(resA.bridged, true)
    assert.equal(resA.workspaceId, 'ws-folder-bridged')
    assert.equal(resA.relativePath, 'talk.pdf')
  }
  assert.deepEqual(cliCallsA.map(c => c.args), [
    ['repo', 'list', '--environment', 'local', '--json'],
    ['repo', 'add', '--environment', 'local', '--path', targetDir, '--kind', 'folder', '--json']
  ])
  const setHiddenCall = hostA.calls.find((c) => c.method === 'project.setHidden')
  assert.ok(setHiddenCall)
  assert.deepEqual(setHiddenCall?.params, {
    projectId: 'repo:repo-123',
    hostId: 'local',
    hidden: true
  })
  await workerA.deactivate()

  // 场景 B：project.setHidden 抛出异常 -> 回退 orca repo hide --repo id:repo-456 --json
  let listCallsB = 0
  let capturedApiB: OrcaWorkerApi | null = null
  const hostB = mockHost({
    results: {
      'workspace.list': () => {
        listCallsB++
        return {
          workspaces:
            listCallsB >= 2
              ? [
                  {
                    id: 'ws-folder-b',
                    kind: 'folder',
                    name: 'slides',
                    path: targetDir,
                    branch: null,
                    hostId: 'local'
                  }
                ]
              : [],
          truncated: false
        }
      },
      'project.list': () => {
        throw new Error('project.list unavailable')
      }
    }
  })

  const workerB = await mountWorker(
    {
      default(orca) {
        capturedApiB = orca
      }
    },
    { host: hostB }
  )

  const cliCallsB: string[][] = []
  const resB = await bridgeLocalFolderWorkspace(capturedApiB!, targetFile, [targetDir], {
    locateOrcaBin: () => '/usr/local/bin/orca',
    homeDir: '/Users/alice',
    retryDelayMs: 0,
    execOrca: async (_bin, args) => {
      cliCallsB.push(args)
      if (args[1] === 'list') return { stdout: JSON.stringify({ result: { repos: [] } }), stderr: '' }
      if (args[1] === 'add') {
        return {
          stdout: JSON.stringify({ ok: true, result: { repo: { id: 'repo-456' } } }),
          stderr: ''
        }
      }
      return { stdout: JSON.stringify({ result: { repo: { id: 'repo-456', hiddenAt: 1 } } }), stderr: '' }
    }
  })

  assert.equal(resB.ok, true)
  assert.equal(cliCallsB.length, 3)
  assert.deepEqual(cliCallsB[2], ['repo', 'hide', '--environment', 'local', '--host', 'local', '--repo', 'id:repo-456', '--json'])
  await workerB.deactivate()
})

test('isUnsafeRemoteBridgeRoot 与 resolveSafeRemoteBridgeDir: 软链接目标根优先追踪并严禁注册共享大目录', () => {
  const remoteHome = '/data/home/alice'

  // 严禁整盘注册的系统根、共享存储池与远端 homeDir 及其祖先
  for (const unsafe of [
    '/',
    '/data',
    '/data/home',
    '/data/run01',
    '/data/run02',
    '/home',
    '/mnt',
    '/mnt/nfs',
    '/opt',
    '/tmp',
    '/var',
    '/usr',
    '/usr/local',
    '/data/home/alice'
  ]) {
    assert.equal(isUnsafeRemoteBridgeRoot(unsafe, remoteHome), true, `${unsafe} 应判定为不安全远端桥接根`)
  }

  // 用户在存储池下的个人数据根 / 项目子目录安全放行
  assert.equal(isUnsafeRemoteBridgeRoot('/data/run01/alice', remoteHome), false)
  assert.equal(isUnsafeRemoteBridgeRoot('/data/run01/alice/proj/ml-eval', remoteHome), false)
  assert.equal(isUnsafeRemoteBridgeRoot('/home/alice/projects/demo', '/home/alice'), false)

  // 场景 1：/data/home/alice/run -> /data/run01/alice，精准桥接软链接目标根 /data/run01/alice
  const symTracked = resolveSafeRemoteBridgeDir({
    realPath: '/data/run01/alice/proj/ml-eval/plots/fig1.png',
    mountedRootRealPath: '/data/home/alice',
    symlinkRootDir: '/data/run01/alice',
    remoteHomeDir: remoteHome
  })
  assert.deepEqual(symTracked, { ok: true, dir: '/data/run01/alice' })

  // 场景 2：若软链接指向共享大目录 /data/run01，拦截之并安全回退到文件父目录
  const symUnsafeFallback = resolveSafeRemoteBridgeDir({
    realPath: '/data/run01/alice/proj/a.png',
    mountedRootRealPath: '/data/home/alice',
    symlinkRootDir: '/data/run01',
    remoteHomeDir: remoteHome
  })
  assert.deepEqual(symUnsafeFallback, { ok: true, dir: '/data/run01/alice/proj' })

  // 场景 3：文件直接位于共享大目录 /data/run01 下 -> 拒绝自动桥接
  const blockedShared = resolveSafeRemoteBridgeDir({
    realPath: '/data/run01/orphan.txt',
    mountedRootRealPath: '/data/run01',
    remoteHomeDir: remoteHome
  })
  assert.deepEqual(blockedShared, { ok: false, reason: UNSAFE_REMOTE_BRIDGE_HINT() })
})

test('fetchSupportedWorkspaces 与 mapDesktopWorkspaces: 保留 runtime: 工作区并按 sshHost.runtimeHostId 建立映射', async () => {
  const sshHostId = 'ssh:ssh-gpu-cluster'
  const runtimeHostId = 'runtime:22222222-3333-4444-5555-666666666666'
  const sshHosts = [
    {
      id: 'ssh-gpu-cluster',
      hostId: sshHostId,
      name: 'gpu-cluster',
      selector: `--host ${sshHostId}`,
      connected: true,
      envId: '22222222-3333-4444-5555-666666666666',
      envName: 'gpu-cluster',
      runtimeHostId
    }
  ]

  let capturedApi: OrcaWorkerApi | null = null
  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-local-1',
            kind: 'folder',
            name: 'local-demo',
            path: '/tmp/local-demo',
            branch: null,
            hostId: 'local'
          },
          {
            id: 'ws-local-null',
            kind: 'folder',
            name: 'null-host-demo',
            path: '/tmp/null-host-demo',
            branch: null,
            hostId: null
          },
          {
            id: 'ws-ssh-direct',
            kind: 'worktree',
            name: 'dev',
            path: '/home/alice/dev',
            branch: 'main',
            hostId: 'ssh:direct-1'
          },
          {
            id: 'ws-desktop-rt-home',
            kind: 'folder',
            name: 'alice',
            path: '/data/home/alice',
            branch: null,
            hostId: runtimeHostId
          },
          {
            id: 'ws-desktop-rt-unmapped',
            kind: 'worktree',
            name: 'paired-other',
            path: '/paired/other',
            branch: 'main',
            hostId: 'runtime:other-env'
          }
        ],
        truncated: false
      }
    }
  })

  const worker = await mountWorker(
    {
      default(orca) {
        capturedApi = orca
      }
    },
    { host }
  )

  const mapped = await fetchSupportedWorkspaces(capturedApi!, sshHosts)
  assert.equal(mapped.length, 5)

  const rtMapped = mapped.find((w) => w.desktopWorkspaceId === 'ws-desktop-rt-home')
  assert.ok(rtMapped, '应保留 runtime: 工作区并记录 desktopWorkspaceId')
  assert.equal(rtMapped?.hostId, sshHostId, '应通过 sshHost.runtimeHostId 映射到对应 ssh: hostId')
  assert.equal(rtMapped?.rawHostId, runtimeHostId, '应保留原始 runtime:<envId> hostId')
  assert.equal(rtMapped?.envName, 'gpu-cluster')

  const rtUnmapped = mapped.find((w) => w.desktopWorkspaceId === 'ws-desktop-rt-unmapped')
  assert.ok(rtUnmapped, '未绑定 SSH 主机的 runtime: 工作区也应保留')
  assert.equal(rtUnmapped?.hostId, 'runtime:other-env')
  assert.equal(rtUnmapped?.rawHostId, 'runtime:other-env')

  // 与远端 orcad worktree list 合并时，双方 ID（desktopWorkspaceId 与 remoteWorktreeId）均完整保留
  const merged = mergeWorkspaceLists(mapped, [
    {
      id: '11111111::/data/home/alice',
      remoteWorktreeId: '11111111::/data/home/alice',
      path: '/data/home/alice',
      hostId: sshHostId,
      envName: 'gpu-cluster'
    }
  ])
  const combined = merged.find((w) => w.hostId === sshHostId && w.path === '/data/home/alice')
  assert.equal(combined?.desktopWorkspaceId, 'ws-desktop-rt-home')
  assert.equal(combined?.rawHostId, runtimeHostId)
  assert.equal(combined?.remoteWorktreeId, '11111111::/data/home/alice')

  // 纯函数直接校验无 sshHosts 参数时保留全部 4 类 hostId
  const rawOnly = mapDesktopWorkspaces([
    { id: 'r1', path: '/data/run01/alice', hostId: runtimeHostId }
  ])
  assert.equal(rawOnly.length, 1)
  assert.equal(rawOnly[0].desktopWorkspaceId, 'r1')
  assert.equal(rawOnly[0].rawHostId, runtimeHostId)

  await worker.deactivate()
})

test('openOrBridgeLocalFile: workspace.open / editor.open 抛错时优雅回退内嵌预览并给清晰提示', async () => {
  const targetDir = path.resolve('/tmp/orca-local-fallback')
  const targetFile = path.join(targetDir, 'report.md')
  let capturedApi: OrcaWorkerApi | null = null

  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-local-fail',
            kind: 'folder',
            name: 'orca-local-fallback',
            path: targetDir,
            branch: null,
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'workspace.open': () => ({ opened: true }),
      'editor.open': () => {
        throw new Error('editor unavailable')
      }
    }
  })

  const worker = await mountWorker(
    {
      default(orca) {
        capturedApi = orca
      }
    },
    { host }
  )

  const res = await openOrBridgeLocalFile(capturedApi!, {
    targetPath: targetFile,
    mountedLocalRoots: [targetDir],
    workspaces: [{ id: 'ws-local-fail', desktopWorkspaceId: 'ws-local-fail', path: targetDir, hostId: 'local' }],
    autoBridgeEnabled: true
  })

  assert.equal(res.opened, false)
  assert.equal(res.fallbackInline, true)
  assert.ok(res.reason?.includes('editor unavailable'))
  assert.ok(res.reason?.includes('面板预览'))

  await worker.deactivate()
})

test('openOrBridgeRemoteFile: 桌面存在 runtime: 工作区时驱动本机 workspace.open + editor.open（含软链接桥接后短重试）', async () => {
  const sshHostId = 'ssh:ssh-gpu-cluster'
  const runtimeHostId = 'runtime:22222222-3333-4444-5555-666666666666'
  const envName = 'gpu-cluster'
  const connectedHost = {
    id: 'ssh-gpu-cluster',
    hostId: sshHostId,
    name: envName,
    selector: `--host ${sshHostId}`,
    connected: true,
    envId: '22222222-3333-4444-5555-666666666666',
    envName,
    runtimeHostId
  }
  const existingWorkspaces = [
    {
      id: '11111111-2222-3333-4444-555555555555::/data/home/alice',
      remoteWorktreeId: '11111111-2222-3333-4444-555555555555::/data/home/alice',
      path: '/data/home/alice',
      hostId: sshHostId,
      envName
    }
  ]

  // 1. 远端主机未连接 / 未关联 environment -> 清晰提示并优雅降级内嵌预览
  const offlineRes = await openOrBridgeRemoteFile({
    targetPath: '/data/home/alice/.bashrc',
    sshHostId,
    sshAlias: envName,
    sshHost: { ...connectedHost, connected: false },
    workspaces: existingWorkspaces,
    autoBridgeEnabled: true
  })
  assert.equal(offlineRes.opened, false)
  assert.equal(offlineRes.fallbackInline, true)
  assert.equal(offlineRes.reason, REMOTE_HOST_NOT_CONNECTED_HINT())

  // 2. 桌面 workspace.list 包含 runtime:<envId> 工作区 -> 直接通过本机 workspace.open + editor.open 驱动桌面窗口
  let run01Synced = false
  let bridgeListAttempts = 0
  let capturedApi: OrcaWorkerApi | null = null
  const host = mockHost({
    results: {
      'workspace.list': () => {
        const list = [
          {
            id: 'desk-rt-home-1',
            kind: 'folder' as const,
            name: 'alice',
            path: '/data/home/alice',
            branch: null,
            hostId: runtimeHostId
          }
        ]
        if (run01Synced) {
          bridgeListAttempts++
          // 模拟桥接后桌面端第 2 次短重试时同步出 /data/run01/alice
          if (bridgeListAttempts >= 2) {
            list.push({
              id: 'desk-rt-run01-1',
              kind: 'folder' as const,
              name: 'alice',
              path: '/data/run01/alice',
              branch: null,
              hostId: runtimeHostId
            })
          }
        }
        return { workspaces: list, truncated: false }
      },
      'workspace.open': () => ({ opened: true }),
      'editor.open': () => ({ opened: true })
    }
  })

  const worker = await mountWorker(
    {
      default(orca) {
        capturedApi = orca
      }
    },
    { host }
  )

  const directCliCalls: string[][] = []
  const directRes = await openOrBridgeRemoteFile(
    {
      targetPath: '/data/home/alice/.bashrc',
      sshHostId,
      sshAlias: envName,
      sshHost: connectedHost,
      mountedRootPath: '/data/home/alice',
      workspaces: existingWorkspaces,
      autoBridgeEnabled: true
    },
    {
      orca: capturedApi!,
      locateOrcaBin: () => '/usr/local/bin/orca',
      resolveRemotePath: async () => ({
        ok: true,
        path: '/data/home/alice/.bashrc',
        realPath: '/data/home/alice/.bashrc',
        homeDir: '/data/home/alice',
        mountedRootRealPath: '/data/home/alice',
        isDir: false
      }),
      execOrca: async (_bin, args) => {
        directCliCalls.push(args)
        return { stdout: JSON.stringify({ ok: true, result: { opened: true } }), stderr: '' }
      }
    }
  )
  assert.equal(directRes.opened, true)
  assert.equal(directRes.bridged, false)
  assert.equal(directCliCalls.length, 0, '本机桌面端已直接切换并打开，无需重复调 headless CLI')
  assert.ok(
    host.calls.some(
      (c) =>
        c.method === 'workspace.open' &&
        (c.params as { workspaceId: string }).workspaceId === 'desk-rt-home-1'
    )
  )
  assert.ok(
    host.calls.some(
      (c) =>
        c.method === 'editor.open' &&
        (c.params as { workspaceId: string; path: string }).workspaceId === 'desk-rt-home-1' &&
        (c.params as { workspaceId: string; path: string }).path === '.bashrc'
    )
  )

  // 3. 软链接文件（run/proj/ml-eval/fig.png -> /data/run01/alice/...）
  //    自动 repo add + repo hide，随后短重试本机 workspace.list 等待桌面端同步出 runtime: 工作区并驱动 workspace.open + editor.open
  const bridgeCliCalls: string[][] = []
  const bridgeRes = await openOrBridgeRemoteFile(
    {
      targetPath: '/data/home/alice/run/proj/ml-eval/fig.png',
      sshHostId,
      sshAlias: envName,
      sshHost: connectedHost,
      mountedRootPath: '/data/home/alice',
      workspaces: existingWorkspaces,
      autoBridgeEnabled: true
    },
    {
      orca: capturedApi!,
      desktopRetryCount: 3,
      desktopRetryDelayMs: 0,
      locateOrcaBin: () => '/usr/local/bin/orca',
      resolveRemotePath: async () => ({
        ok: true,
        path: '/data/home/alice/run/proj/ml-eval/fig.png',
        realPath: '/data/run01/alice/proj/ml-eval/fig.png',
        homeDir: '/data/home/alice',
        mountedRootRealPath: '/data/home/alice',
        symlinkRootDir: '/data/run01/alice',
        isDir: false
      }),
      execOrca: async (_bin, args) => {
        bridgeCliCalls.push(args)
        if (args[0] === 'repo' && args[1] === 'add') {
          run01Synced = true
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { repo: { id: 'repo-run01-alice', path: '/data/run01/alice' } }
            }),
            stderr: ''
          }
        }
        return { stdout: JSON.stringify({ ok: true, result: { opened: true } }), stderr: '' }
      }
    }
  )

  assert.equal(bridgeRes.opened, true)
  assert.equal(bridgeRes.bridged, true)
  assert.equal(bridgeRes.bridgeDir, '/data/run01/alice')
  assert.equal(bridgeListAttempts, 2, '应在短重试后发现刚同步的桌面 runtime: 工作区')
  assert.deepEqual(bridgeCliCalls, [
    ['repo', 'add', '--environment', envName, '--path', '/data/run01/alice', '--kind', 'folder', '--json'],
    ['repo', 'hide', '--environment', envName, '--repo', 'id:repo-run01-alice', '--json']
  ])
  assert.ok(
    host.calls.some(
      (c) =>
        c.method === 'workspace.open' &&
        (c.params as { workspaceId: string }).workspaceId === 'desk-rt-run01-1'
    )
  )
  assert.ok(
    host.calls.some(
      (c) =>
        c.method === 'editor.open' &&
        (c.params as { workspaceId: string; path: string }).workspaceId === 'desk-rt-run01-1' &&
        (c.params as { workspaceId: string; path: string }).path === 'proj/ml-eval/fig.png'
    )
  )

  // 4. 随后打开 run/ 下另一个文件：复用 bridgeRes.workspaces 零重复 repo add，直接驱动本机桌面窗口
  const secondCliCalls: string[][] = []
  const secondRes = await openOrBridgeRemoteFile(
    {
      targetPath: '/data/home/alice/run/datasets/train.csv',
      sshHostId,
      sshAlias: envName,
      sshHost: connectedHost,
      mountedRootPath: '/data/home/alice',
      workspaces: bridgeRes.workspaces,
      autoBridgeEnabled: true
    },
    {
      orca: capturedApi!,
      locateOrcaBin: () => '/usr/local/bin/orca',
      resolveRemotePath: async () => ({
        ok: true,
        path: '/data/home/alice/run/datasets/train.csv',
        realPath: '/data/run01/alice/datasets/train.csv',
        homeDir: '/data/home/alice',
        mountedRootRealPath: '/data/home/alice',
        symlinkRootDir: '/data/run01/alice',
        isDir: false
      }),
      execOrca: async (_bin, args) => {
        secondCliCalls.push(args)
        return { stdout: JSON.stringify({ ok: true, result: { opened: true } }), stderr: '' }
      }
    }
  )
  assert.equal(secondRes.opened, true)
  assert.equal(secondRes.bridged, false)
  assert.equal(secondCliCalls.length, 0)
  assert.ok(
    host.calls.some(
      (c) =>
        c.method === 'editor.open' &&
        (c.params as { workspaceId: string; path: string }).workspaceId === 'desk-rt-run01-1' &&
        (c.params as { workspaceId: string; path: string }).path === 'datasets/train.csv'
    )
  )

  await worker.deactivate()
})

test('openOrBridgeRemoteFile: 桌面端未同步或切换失败时严禁静默假成功，必须诚实回退面板内嵌预览', async () => {
  const sshHostId = 'ssh:ssh-gpu-cluster'
  const runtimeHostId = 'runtime:22222222-3333-4444-5555-666666666666'
  const envName = 'gpu-cluster'
  const connectedHost = {
    id: 'ssh-gpu-cluster',
    hostId: sshHostId,
    name: envName,
    selector: `--host ${sshHostId}`,
    connected: true,
    envId: '22222222-3333-4444-5555-666666666666',
    envName,
    runtimeHostId
  }
  const existingWorkspaces = [
    {
      id: 'repo-run01-alice::/data/run01/alice',
      remoteWorktreeId: 'repo-run01-alice::/data/run01/alice',
      path: '/data/run01/alice',
      hostId: sshHostId,
      envName
    }
  ]

  // 场景 A：桌面端 workspace.list 始终未同步出该远端工作区，即使远端 CLI 返回 opened: true 也绝不假装成功
  let apiA: OrcaWorkerApi | null = null
  const hostA = mockHost({
    results: {
      'workspace.list': { workspaces: [], truncated: false }
    }
  })
  const workerA = await mountWorker(
    {
      default(orca) {
        apiA = orca
      }
    },
    { host: hostA }
  )

  const cliCallsA: string[][] = []
  const resA = await openOrBridgeRemoteFile(
    {
      targetPath: '/data/home/alice/run/proj/fig.png',
      sshHostId,
      sshAlias: envName,
      sshHost: connectedHost,
      mountedRootPath: '/data/home/alice',
      workspaces: existingWorkspaces,
      autoBridgeEnabled: true
    },
    {
      orca: apiA!,
      desktopRetryCount: 2,
      desktopRetryDelayMs: 0,
      locateOrcaBin: () => '/usr/local/bin/orca',
      resolveRemotePath: async () => ({
        ok: true,
        path: '/data/home/alice/run/proj/fig.png',
        realPath: '/data/run01/alice/proj/fig.png',
        homeDir: '/data/home/alice',
        mountedRootRealPath: '/data/home/alice',
        symlinkRootDir: '/data/run01/alice',
        isDir: false
      }),
      execOrca: async (_bin, args) => {
        cliCallsA.push(args)
        return { stdout: JSON.stringify({ ok: true, result: { opened: true } }), stderr: '' }
      }
    }
  )

  assert.equal(resA.opened, false, '桌面端未同步该工作区时严禁静音返回 opened: true')
  assert.equal(resA.fallbackInline, true)
  assert.equal(resA.reason, REMOTE_DESKTOP_SWITCH_FALLBACK_HINT())
  assert.equal(cliCallsA.length, 0)
  await workerA.deactivate()

  // 场景 B：桌面端找到 runtime: 工作区但 workspace.open 抛错 -> 仍严禁假装成功，立即回退面板预览
  let apiB: OrcaWorkerApi | null = null
  const hostB = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'desk-rt-hidden-run01',
            kind: 'folder',
            name: 'alice',
            path: '/data/run01/alice',
            branch: null,
            hostId: runtimeHostId
          }
        ],
        truncated: false
      },
      'workspace.open': () => {
        throw new Error('hidden remote folder workspace cannot be activated')
      }
    }
  })
  const workerB = await mountWorker(
    {
      default(orca) {
        apiB = orca
      }
    },
    { host: hostB }
  )

  const cliCallsB: string[][] = []
  const resB = await openOrBridgeRemoteFile(
    {
      targetPath: '/data/home/alice/run/proj/fig.png',
      sshHostId,
      sshAlias: envName,
      sshHost: connectedHost,
      mountedRootPath: '/data/home/alice',
      workspaces: existingWorkspaces,
      autoBridgeEnabled: true
    },
    {
      orca: apiB!,
      locateOrcaBin: () => '/usr/local/bin/orca',
      resolveRemotePath: async () => ({
        ok: true,
        path: '/data/home/alice/run/proj/fig.png',
        realPath: '/data/run01/alice/proj/fig.png',
        homeDir: '/data/home/alice',
        mountedRootRealPath: '/data/home/alice',
        symlinkRootDir: '/data/run01/alice',
        isDir: false
      }),
      execOrca: async (_bin, args) => {
        cliCallsB.push(args)
        return { stdout: JSON.stringify({ ok: true, result: { opened: true } }), stderr: '' }
      }
    }
  )

  assert.equal(resB.opened, false, '桌面端 workspace.open 失败时严禁假装成功')
  assert.equal(resB.fallbackInline, true)
  assert.equal(resB.reason, 'hidden remote folder workspace cannot be activated')
  assert.equal(cliCallsB.length, 0)
  await workerB.deactivate()
})

test('locateOrcaBinary 与 execOrcaCli: Linux 优先 orca-ide，Windows 严禁经 cmd.exe /c 执行 .cmd 包装器', async () => {
  // 1. Linux 优先定位 orca-ide，避免误命中 GNOME 屏幕阅读器 /usr/bin/orca
  assert.equal(
    locateOrcaBinary({
      env: { PATH: '/usr/bin:/usr/local/bin' },
      platform: 'linux',
      existsSync: (p) => p === '/usr/bin/orca' || p === '/usr/local/bin/orca-ide'
    }),
    '/usr/local/bin/orca-ide'
  )

  // 2. Windows 优先定位原生 orca.exe，即使 orca.cmd 出现在更靠前的 PATH 目录
  assert.equal(
    locateOrcaBinary({
      env: { PATH: 'C:\\Shim;C:\\Program Files\\Orca' },
      platform: 'win32',
      existsSync: (p) => p === 'C:\\Shim\\orca.cmd' || p === 'C:\\Program Files\\Orca\\orca.exe'
    }),
    'C:\\Program Files\\Orca\\orca.exe'
  )

  // 3. Windows .cmd 指向同级 orca.exe 时直接解析为原生 .exe
  const cmdWithExe = 'C:\\OrcaApp\\bin\\orca.cmd'
  const siblingExe = 'C:\\OrcaApp\\bin\\orca.exe'
  const directExe = resolveDirectWindowsOrcaCommand(cmdWithExe, {
    existsSync: (p) => p === siblingExe,
    readFileSync: () => '@echo off\r\n"%~dp0\\orca.exe" %*\r\n'
  })
  assert.deepEqual(directExe, { file: siblingExe, prefixArgs: [] })

  // 4. Windows .cmd 包装 Node CLI 时，直接以 node <entry.mjs> 执行，绝不经过 cmd.exe（防止 & | 参数注入）
  const npmCmd = 'C:\\NpmShim\\orca.cmd'
  const entryJs = 'C:\\NpmShim\\node_modules\\orca-cli\\bin\\orca.mjs'
  const npmCmdBody = '@echo off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\orca-cli\\bin\\orca.mjs" %*\r\n'

  const execCalls: Array<{ file: string; args: string[] }> = []
  const evilUserPath = 'C:\\Users\\demo\\a & calc.exe | whoami'
  await execOrcaCli(npmCmd, ['repo', 'add', '--path', evilUserPath, '--json'], {
    platform: 'win32',
    nodeExecPath: 'C:\\Program Files\\nodejs\\node.exe',
    existsSync: (p) => p === entryJs,
    readFileSync: () => npmCmdBody,
    execFileImpl: async (file, args) => {
      execCalls.push({ file, args })
      return { stdout: '{"ok":true}', stderr: '' }
    }
  })
  assert.equal(execCalls.length, 1)
  assert.equal(execCalls[0].file, 'C:\\Program Files\\nodejs\\node.exe')
  assert.equal(execCalls[0].file.toLowerCase().includes('cmd.exe'), false)
  assert.deepEqual(execCalls[0].args, [entryJs, 'repo', 'add', '--path', evilUserPath, '--json'])

  // 5. 无法解析原生入口的未知 .cmd 包装器：直接拒绝报错，绝不回退 cmd.exe /c
  let cmdCalled = false
  await assert.rejects(
    () =>
      execOrcaCli('C:\\Unknown\\mystery.cmd', ['repo', 'add', '--path', evilUserPath], {
        platform: 'win32',
        existsSync: () => false,
        readFileSync: () => '@echo off\r\necho unsafe %*\r\n',
        execFileImpl: async () => {
          cmdCalled = true
          return { stdout: '', stderr: '' }
        }
      }),
    /禁止经 cmd\.exe/
  )
  assert.equal(cmdCalled, false)
})

test('isUnsafeBridgeRoot 与 isUnsafeRemoteBridgeRoot: 按 realpath + dev/ino 身份防绕过，并保护共享父目录与 remoteHomeRealPath', () => {
  // 1. 本机真实符号链接指向 fakeHome（不同路径但相同 dev+ino / realpath）-> 必须拦截
  const base = makeBridgeTempDir()
  const fakeHome = path.join(base, 'real-home')
  const homeAlias = path.join(base, 'SystemVolumesDataHome')
  fs.mkdirSync(fakeHome, { recursive: true })
  fs.symlinkSync(fakeHome, homeAlias)

  assert.equal(
    isUnsafeBridgeRoot(homeAlias, { homeDir: fakeHome, platform: 'darwin' }),
    true,
    '通过符号链接/firmlink 指向 $HOME 必须被 realpath + dev/ino 拦截'
  )

  // 2. 本机 POSIX 共享存储池目录拦截
  for (const shared of ['/data', '/data/home', '/data/run01', '/home', '/mnt/nfs']) {
    assert.equal(
      isUnsafeBridgeRoot(shared, { homeDir: '/Users/alice', platform: 'linux' }),
      true,
      `本机共享父目录 ${shared} 必须拦截`
    )
  }

  // 3. 远端 homeRealPath（与 homeDir 字符串不同，如 /home/u -> /data/home/u）及其祖先一并拦截
  assert.equal(isUnsafeRemoteBridgeRoot('/data/home/alice', '/home/alice', '/data/home/alice'), true)
  const blockedRealHome = resolveSafeRemoteBridgeDir({
    realPath: '/data/home/alice/notes.md',
    mountedRootRealPath: '/data/home/alice',
    remoteHomeDir: '/home/alice',
    remoteHomeRealPath: '/data/home/alice'
  })
  assert.deepEqual(blockedRealHome, { ok: false, reason: UNSAFE_REMOTE_BRIDGE_HINT() })
})

test('openOrBridgeLocalFile 与 openOrBridgeRemoteFile: 并发操作过期 isStale() 时直接中止，绝不切换桌面窗口', async () => {
  const targetDir = path.resolve('/tmp/orca-stale-local')
  const targetFile = path.join(targetDir, 'a.md')
  let capturedApi: OrcaWorkerApi | null = null
  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'ws-local-stale', kind: 'folder', name: 'stale', path: targetDir, branch: null, hostId: 'local' },
          {
            id: 'desk-rt-stale',
            kind: 'folder',
            name: 'alice',
            path: '/data/home/alice',
            branch: null,
            hostId: 'runtime:env-stale'
          }
        ],
        truncated: false
      },
      'workspace.open': () => ({ opened: true }),
      'editor.open': () => ({ opened: true })
    }
  })

  const worker = await mountWorker(
    {
      default(orca) {
        capturedApi = orca
      }
    },
    { host }
  )

  // 本地打开在启动前即已过期
  const localStale = await openOrBridgeLocalFile(capturedApi!, {
    targetPath: targetFile,
    mountedLocalRoots: [targetDir],
    workspaces: [{ id: 'ws-local-stale', desktopWorkspaceId: 'ws-local-stale', path: targetDir, hostId: 'local' }],
    autoBridgeEnabled: true,
    isStale: () => true
  })
  assert.equal(localStale.opened, false)
  assert.equal(localStale.stale, true)
  assert.equal(Boolean(localStale.fallbackInline), false)

  // 远端打开在慢 resolveRemotePath 返回后已过期 -> 绝不调用本机 workspace.open / editor.open
  let remoteNowStale = false
  const remoteStale = await openOrBridgeRemoteFile(
    {
      targetPath: '/data/home/alice/a.md',
      sshHostId: 'ssh:stale-1',
      sshAlias: 'stale-host',
      sshHost: {
        id: 'stale-1',
        hostId: 'ssh:stale-1',
        name: 'stale-host',
        selector: '--host ssh:stale-1',
        connected: true,
        envId: 'env-stale',
        envName: 'stale-host',
        runtimeHostId: 'runtime:env-stale'
      },
      workspaces: [],
      autoBridgeEnabled: true,
      isStale: () => remoteNowStale
    },
    {
      orca: capturedApi!,
      locateOrcaBin: () => '/usr/local/bin/orca',
      resolveRemotePath: async () => {
        remoteNowStale = true
        return {
          ok: true,
          path: '/data/home/alice/a.md',
          realPath: '/data/home/alice/a.md',
          homeDir: '/data/home/alice',
          homeRealPath: '/data/home/alice',
          isDir: false
        }
      }
    }
  )
  assert.equal(remoteStale.opened, false)
  assert.equal(remoteStale.stale, true)
  assert.equal(Boolean(remoteStale.fallbackInline), false)
  assert.equal(
    host.calls.some((c) => c.method === 'workspace.open' || c.method === 'editor.open'),
    false,
    '过期操作绝不能触发桌面 workspace.open 或 editor.open'
  )

  await worker.deactivate()
})

test('敏感配置目录、子目录及指向其文件或目录的链接均拒绝自动桥接', () => {
  const home = makeBridgeTempDir()
  const publicDir = path.join(home, 'public')
  fs.mkdirSync(publicDir)
  for (const name of ['.ssh', '.gnupg', '.aws', '.kube', '.orca', '.config']) {
    const dir = path.join(home, name, 'nested')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'item')
    fs.writeFileSync(file, 'example')
    const fileLink = path.join(publicDir, name + '-file')
    const dirLink = path.join(publicDir, name + '-dir')
    fs.symlinkSync(file, fileLink)
    fs.symlinkSync(dir, dirLink, 'dir')
    for (const target of [file, fileLink, path.join(dirLink, 'item')]) {
      assert.equal(resolveSafeBridgeDir(target, publicDir, { homeDir: home }).ok, false, target)
    }
  }
  assert.ok(resolveSafeBridgeDir(path.join(publicDir, 'notes'), publicDir, { homeDir: home }).ok)
})

test('隐藏失败后只选择这次新增并与本机目录匹配的文件夹注册', () => {
  const dir = makeBridgeTempDir()
  const setup = { id: 'folder-setup', repoId: 'registered-folder', path: dir, kind: 'folder', hostId: 'local' }
  assert.equal(newFolderSetupForRollback(setup.repoId, dir, new Set(), [setup]), setup.id)
  assert.equal(newFolderSetupForRollback(setup.repoId, dir, new Set([setup.repoId]), [setup]), undefined)
  for (const change of [{ path: path.dirname(dir) }, { hostId: 'ssh:other' }, { kind: 'git' }, { repoId: 'existing' }]) {
    assert.equal(newFolderSetupForRollback(setup.repoId, dir, new Set(), [{ ...setup, ...change }]), undefined)
  }
})
