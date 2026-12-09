// 跨平台系统交互模块测试：macOS Quick Look 单实例开关状态机 + macOS/Windows/Linux 目录选择、系统打开与文件管理器定位。
import { EventEmitter } from 'node:events'
import { resolveExistingDirectory } from './fs-ops.ts'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import {
  QuickLookManager,
  RemoteQuickLookCache,
  windowsFolderDialogCommand,
  folderPickerPath,
  openWithSystem,
  pickLocalFolder,
  revealInFileManager,
  sanitizeRemoteQuickLookFileName,
  type SpawnLikeProcess
} from './quicklook.ts'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

class FakeProcess extends EventEmitter implements SpawnLikeProcess {
  killed = false
  killedSignals: Array<NodeJS.Signals | number | undefined> = []

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true
    this.killedSignals.push(signal)
    return true
  }
}

test('QuickLookManager: 同文件二次空格关闭、切换文件先关旧再开新、退出后同步清理', () => {
  const spawned: Array<{ cmd: string; args: string[]; proc: FakeProcess }> = []
  const transitions: Array<string | null> = []

  const ql = new QuickLookManager({
    platform: 'darwin',
    onStateChange: (p) => transitions.push(p),
    spawnImpl: (cmd, args) => {
      const proc = new FakeProcess()
      spawned.push({ cmd, args, proc })
      return proc
    }
  })

  // 1. 打开文件 A
  const r1 = ql.toggle('/tmp/a.pdf')
  assert.equal(r1.action, 'opened')
  assert.equal(r1.activePath, '/tmp/a.pdf')
  assert.equal(spawned.length, 1)
  assert.deepEqual(spawned[0].args, ['-p', '/tmp/a.pdf'])

  // 2. 再次空格同一文件 A -> 关闭
  const r2 = ql.toggle('/tmp/a.pdf')
  assert.equal(r2.action, 'closed')
  assert.equal(r2.activePath, null)
  assert.equal(spawned[0].proc.killed, true)

  // 3. 打开文件 A 后直接切到文件 B -> 先关 A 再开 B
  const r3 = ql.toggle('/tmp/a.pdf')
  assert.equal(r3.action, 'opened')
  const r4 = ql.toggle('/tmp/b.png')
  assert.equal(r4.action, 'switched')
  assert.equal(r4.activePath, '/tmp/b.png')
  assert.equal(spawned[1].proc.killed, true)
  assert.equal(spawned[2].proc.killed, false)

  // 4. 用户手动关掉 Quick Look 窗口触发 exit -> 自动清空状态
  spawned[2].proc.emit('exit', 0)
  assert.equal(ql.getActivePath(), null)
  assert.equal(transitions[transitions.length - 1], null)

  // 5. dispose 清理活跃子进程
  ql.toggle('/tmp/c.txt')
  assert.equal(ql.getActivePath(), '/tmp/c.txt')
  ql.dispose()
  assert.equal(spawned[3].proc.killed, true)
  assert.equal(ql.getActivePath(), null)
})

test('QuickLookManager: 非 macOS 平台返回 action: unsupported 供前端自动切换面板内嵌预览', () => {
  const qlLinux = new QuickLookManager({ platform: 'linux' })
  const resLinux = qlLinux.toggle('/tmp/a.txt')
  assert.equal(resLinux.action, 'unsupported')
  assert.equal(resLinux.activePath, null)

  const qlWin = new QuickLookManager({ platform: 'win32' })
  const resWin = qlWin.toggle('C:\\demo\\a.txt')
  assert.equal(resWin.action, 'unsupported')
  assert.equal(resWin.activePath, null)
})

test('pickLocalFolder / openWithSystem / revealInFileManager: 覆盖 macOS / Windows / Linux 跨平台命令', async () => {
  const { file, args, env } = windowsFolderDialogCommand()
  assert.equal(file, 'powershell.exe')
  assert.deepEqual(args.slice(0, -1), ['-NoProfile', '-STA', '-Command'])
  const script = args.at(-1)!
  assert.match(script, /\$dialog\.Description = \$env:ORCA_FILE_EXPLORER_PICKER_PROMPT/)
  assert.match(script, /Write-Output \$dialog\.SelectedPath/)
  assert.ok(!script.includes(env.ORCA_FILE_EXPLORER_PICKER_PROMPT))

  // Linux 文件夹选择器：zenity 缺失时自动回退 kdialog
  const linuxCalls: string[] = []
  const linuxPick = await pickLocalFolder({
    platform: 'linux',
    homeDir: '/home/alice',
    execFileImpl: async (file) => {
      linuxCalls.push(file)
      if (file === 'zenity') {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      }
      return { stdout: '/home/alice/work/\n', stderr: '' }
    }
  })
  assert.deepEqual(linuxCalls, ['zenity', 'kdialog'])
  assert.deepEqual(linuxPick, { cancelled: false, path: '/home/alice/work' })

  // openWithSystem: darwin / win32 / linux
  const openCalls: Array<{ file: string; args: string[] }> = []
  const mockExec = async (file: string, args: string[]) => {
    openCalls.push({ file, args })
    return { stdout: '', stderr: '' }
  }
  assert.equal((await openWithSystem('/tmp/a.pdf', { platform: 'darwin', execFileImpl: mockExec })).ok, true)
  assert.equal((await openWithSystem('C:\\a.pdf', { platform: 'win32', execFileImpl: mockExec })).ok, true)
  assert.equal((await openWithSystem('/tmp/a.pdf', { platform: 'linux', execFileImpl: mockExec })).ok, true)
  assert.deepEqual(openCalls, [
    { file: 'open', args: ['/tmp/a.pdf'] },
    { file: 'explorer.exe', args: ['C:\\a.pdf'] },
    { file: 'xdg-open', args: ['/tmp/a.pdf'] }
  ])

  // revealInFileManager: darwin / win32 / linux (dbus-send 失败回退 xdg-open 父目录)
  const revCalls: Array<{ file: string; args: string[] }> = []
  assert.equal(
    (
      await revealInFileManager('/tmp/a.pdf', {
        platform: 'darwin',
        execFileImpl: async (file, args) => {
          revCalls.push({ file, args })
          return { stdout: '', stderr: '' }
        }
      })
    ).ok,
    true
  )
  assert.equal(
    (
      await revealInFileManager('C:\\Docs\\a.pdf', {
        platform: 'win32',
        execFileImpl: async (file, args) => {
          revCalls.push({ file, args })
          return { stdout: '', stderr: '' }
        }
      })
    ).ok,
    true
  )
  assert.equal(
    (
      await revealInFileManager('/tmp/folder/a.pdf', {
        platform: 'linux',
        execFileImpl: async (file, args) => {
          revCalls.push({ file, args })
          if (file === 'dbus-send') throw new Error('no dbus')
          return { stdout: '', stderr: '' }
        }
      })
    ).ok,
    true
  )
  assert.deepEqual(revCalls[0], { file: 'open', args: ['-R', '/tmp/a.pdf'] })
  assert.deepEqual(revCalls[1], { file: 'explorer.exe', args: ['/select,C:\\Docs\\a.pdf'] })
  assert.equal(revCalls[2].file, 'dbus-send')
  assert.equal(revCalls[2].args.includes('--print-reply'), true, 'Linux dbus-send 必须传 --print-reply 以便检测失败回退 xdg-open')
  assert.deepEqual(revCalls[3], { file: 'xdg-open', args: ['/tmp/folder'] })
})

test('pickLocalFolder: 监听 AbortSignal 在预取消或中途取消时主动中止并返回 cancelled', async () => {
  // 1. 已处于 aborted 状态时，根本不启动外部选择器进程
  const preAborted = new AbortController()
  preAborted.abort()
  let invoked = false
  const resPre = await pickLocalFolder({
    platform: 'darwin',
    signal: preAborted.signal,
    execFileImpl: async () => {
      invoked = true
      return { stdout: '/tmp/should-not-run', stderr: '' }
    }
  })
  assert.equal(invoked, false)
  assert.deepEqual(resPre, { cancelled: true })

  // 2. 执行过程中 abort：signal 正确透传到 execFileImpl，抛出 AbortError 后返回 cancelled
  const midController = new AbortController()
  let receivedSignal: AbortSignal | undefined
  const resMidPromise = pickLocalFolder({
    platform: 'darwin',
    signal: midController.signal,
    execFileImpl: (_file, _args, options) => {
      receivedSignal = options?.signal
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }))
        })
      })
    }
  })
  midController.abort()
  const resMid = await resMidPromise
  assert.equal(receivedSignal, midController.signal)
  assert.deepEqual(resMid, { cancelled: true })
})

test('QuickLookManager + RemoteQuickLookCache: 支持远端逻辑 key 秒关、缓存键复用、保留扩展名与清理', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-file-explorer-test-rql-test-'))
  tempDirs.push(cacheDir)

  assert.equal(sanitizeRemoteQuickLookFileName('../../evil/报告 01.pdf'), '报告 01.pdf')
  assert.equal(sanitizeRemoteQuickLookFileName('a:b*c?.png'), 'a_b_c_.png')

  const cache = new RemoteQuickLookCache({ baseDir: cacheDir, maxEntries: 10 })
  const alias = 'gpu-cluster'
  const remotePath = '/data/run01/alice/proj/figure 1.png'
  const content = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const mtimeMs = 1796812800000

  assert.equal(cache.getCachedFile(alias, remotePath, content.length, mtimeMs), null)
  fs.chmodSync(cacheDir, 0o755)
  const written = await cache.writeCachedFile(alias, remotePath, content.length, mtimeMs, content)
  assert.equal(path.extname(written), '.png')
  assert.equal(path.basename(written), 'figure 1.png')
  assert.equal(cache.getCachedFile(alias, remotePath, content.length, mtimeMs), written)
  assert.equal(fs.statSync(path.dirname(written)).mode & 0o777, 0o700)
  assert.equal(fs.statSync(cacheDir).mode & 0o777, 0o700)
  assert.equal(fs.statSync(written).mode & 0o777, 0o600)
  // mtime 变化后缓存键失效，不会错读旧文件
  assert.equal(cache.getCachedFile(alias, remotePath, content.length, mtimeMs + 1000), null)

  // QuickLookManager 使用远端逻辑 key 打开，同逻辑 key 二次 toggle 无需真实路径即可关闭
  const spawned: Array<{ args: string[]; proc: FakeProcess }> = []
  const ql = new QuickLookManager({
    platform: 'darwin',
    spawnImpl: (_cmd, args) => {
      const proc = new FakeProcess()
      spawned.push({ args, proc })
      return proc
    }
  })
  const logicalKey = `ssh:ssh-gpu-cluster::${remotePath}`
  const rOpen = ql.toggle(written, logicalKey)
  assert.equal(rOpen.action, 'opened')
  assert.equal(rOpen.activePath, logicalKey)
  assert.deepEqual(spawned[0].args, ['-p', written])

  const rClose = ql.toggle('', logicalKey)
  assert.equal(rClose.action, 'closed')
  assert.equal(rClose.activePath, null)
  assert.equal(spawned[0].proc.killed, true)

  // cleanup 彻底删除临时缓存目录
  cache.cleanup()
  assert.equal(fs.existsSync(cacheDir), false)
})

test('目录选择器路径保留末尾空格并只删除命令输出的换行', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-file-explorer-test-picker-'))
  tempDirs.push(root)
  const folder = path.join(root, '项目 ')
  fs.mkdirSync(folder)
  for (const ending of ['\r\n', '\n', '']) {
    const result = await resolveExistingDirectory(folderPickerPath(folder + ending), 'picker')
    assert.deepEqual(result, { ok: true, path: folder })
  }
})
