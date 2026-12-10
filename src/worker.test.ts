// Worker 端到端单元测试（基于 orca/testing mountWorker），覆盖全部 21 个 handler（含自动隐藏桥接、返回上一页与 SSH 远端）的严格 JsonValue 校验。
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { moveToTrashSafe } from './fs-ops.ts'
import { IconThemeResolver } from './icon-theme.ts'
import { stripUndefinedDeep } from './protocol.ts'
import { QuickLookManager, RemoteQuickLookCache, type SpawnLikeProcess } from './quicklook.ts'
import { SSH_ALIAS_MISMATCH_HINT, SshHostRegistry, PersistentSshSessionPool, REMOTE_PYTHON_SCRIPT } from './remote-ssh.ts'
import { assertStrictJsonValue } from './test-helpers.ts'
import * as workerMain from './worker.ts'
import { PanelSettings, type SettingsPatch } from './panel-settings.ts'

const tempDirs: string[] = []
const daemonPools: PersistentSshSessionPool[] = []
function realDaemon() {
  const pool = new PersistentSshSessionPool({ start: () => spawn('python3', ['-u', '-c', REMOTE_PYTHON_SCRIPT]) })
  daemonPools.push(pool)
  return pool
}

function makeTempDir(prefix = 'orca-file-explorer-test-worker-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(daemonPools.splice(0).map(pool => pool.disposeAll()))
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

/** 构造模拟的 Material Icon Theme 插件目录，用于验证根目录与子项的图标键解析。 */
function createMockMaterialIcons(pluginsRoot: string): IconThemeResolver {
  const hash = 'test-hash'
  const pluginRoot = path.join(pluginsRoot, 'stablyai.orca-material-icons')
  const versionDir = path.join(pluginRoot, hash)
  const iconsDir = path.join(versionDir, 'icons')
  fs.mkdirSync(iconsDir, { recursive: true })
  fs.writeFileSync(path.join(pluginRoot, 'current'), `${hash}\n`, 'utf8')
  fs.writeFileSync(
    path.join(versionDir, 'orca-plugin.json'),
    JSON.stringify({
      manifestVersion: 2,
      id: 'orca-material-icons',
      publisher: 'stablyai',
      name: 'Material Icon Theme',
      version: '1.0.0',
      execution: 'data',
      engines: { orca: '>=1.4.245' },
      contributes: {
        iconThemes: [
          { id: 'material', title: 'Dark', path: 'icons/theme.json' },
          { id: 'material-light', title: 'Light', path: 'icons/theme-light.json' }
        ]
      }
    }),
    'utf8'
  )

  const darkTheme = {
    schemaVersion: 1,
    icons: {
      file: 'icons/file.svg',
      folder: 'icons/folder.svg',
      'folder-open': 'icons/folder-open.svg'
    },
    fileNames: {
      'readme.md': 'icons/readme.svg'
    },
    fileExtensions: {
      md: 'icons/markdown.svg',
      pptx: 'icons/powerpoint.svg',
      py: 'icons/python.svg'
    },
    folderNames: {
      src: 'icons/folder-src.svg'
    },
    folderNamesExpanded: {
      src: 'icons/folder-src-open.svg'
    }
  }
  const lightTheme = {
    ...darkTheme,
    icons: {
      ...darkTheme.icons,
      folder: 'icons/folder-light.svg',
      'folder-open': 'icons/folder-open-light.svg'
    }
  }

  fs.writeFileSync(path.join(iconsDir, 'theme.json'), JSON.stringify(darkTheme), 'utf8')
  fs.writeFileSync(path.join(iconsDir, 'theme-light.json'), JSON.stringify(lightTheme), 'utf8')

  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M1 1h14v14H1z"/></svg>'
  for (const name of [
    'file.svg',
    'folder.svg',
    'folder-open.svg',
    'folder-light.svg',
    'folder-open-light.svg',
    'readme.svg',
    'markdown.svg',
    'powerpoint.svg',
    'python.svg',
    'folder-src.svg',
    'folder-src-open.svg'
  ]) {
    fs.writeFileSync(path.join(iconsDir, name), svg, 'utf8')
  }

  return new IconThemeResolver({ pluginsDir: pluginsRoot, preferredPlugin: 'auto' })
}

type MountedWorker = Awaited<ReturnType<typeof mountWorker>>

/** 模拟 Orca 宿主层对每次请求入参与返回值执行严格 JsonValue 校验。 */
async function strictRequest<K extends keyof PluginRequests>(
  worker: MountedWorker,
  name: K,
  input: PluginRequestInput<K>
): Promise<PluginRequestOutput<K>> {
  if (input !== undefined) {
    assertStrictJsonValue(input, `${String(name)}:input`)
  }
  const output = (await worker.request(name, input as never)) as PluginRequestOutput<K>
  assertStrictJsonValue(output, `${String(name)}:output`)
  return output
}

test('worker: 覆盖全部 21 个 handler（含 nav.back、自动隐藏桥接与 SSH 远端）的严格 JsonValue 校验', async () => {
  const baseDir = makeTempDir()
  const rootSrc = path.join(baseDir, 'src')
  const rootSlides = path.join(baseDir, 'slides')
  const rootPicked = path.join(baseDir, 'picked')
  const trashDir = makeTempDir('orca-file-explorer-test-worker-trash-')
  fs.mkdirSync(rootSrc)
  fs.mkdirSync(rootSlides)
  fs.mkdirSync(rootPicked)

  const insideFile = path.join(rootSrc, 'README.md')
  const deckFile = path.join(rootSlides, 'talk.pptx')
  const subDir = path.join(rootSlides, 'assets')
  fs.mkdirSync(subDir)
  fs.writeFileSync(insideFile, '# Hello Orca', 'utf8')
  fs.writeFileSync(deckFile, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]))

  const pluginsRoot = makeTempDir('orca-file-explorer-test-worker-icons-')
  const iconResolver = createMockMaterialIcons(pluginsRoot)

  const sshHostId = 'ssh:ssh-dev-box'
  const sshWsPath = '/home/alice/demo-workspace'
  const sshManualPath = '/home/alice/extra-data'
  let slidesBridged = false
  let slidesHidden = false

  const host = mockHost({
    results: {
      'workspace.list': () => ({
        workspaces: [
          {
            id: 'ws-local-src',
            kind: 'folder',
            name: 'Project Src',
            path: rootSrc,
            branch: null,
            hostId: 'local'
          },
          ...(slidesBridged
            ? [
                {
                  id: 'ws-local-slides-hidden',
                  kind: 'folder' as const,
                  name: 'slides',
                  path: rootSlides,
                  branch: null,
                  hostId: 'local'
                }
              ]
            : []),
          {
            id: 'ws-ssh-dev',
            kind: 'worktree',
            name: 'demo-workspace',
            path: sshWsPath,
            branch: 'main',
            hostId: sshHostId
          },
          {
            id: 'ws-runtime-skip',
            kind: 'worktree',
            name: 'paired-skip',
            path: '/paired/skip',
            branch: 'main',
            hostId: 'runtime:paired-1'
          }
        ],
        truncated: false
      }),
      'project.list': () => ({
        projects: [
          {
            id: 'proj-src',
            name: 'Project Src Dup',
            kind: 'folder',
            hostId: 'local',
            path: rootSrc
          },
          {
            id: 'repo:repo-slides',
            hidden: slidesHidden,
            name: 'slides',
            kind: 'folder',
            hostId: 'local',
            path: rootSlides
          }
        ],
        truncated: false
      }),
      'project.setHidden': () => { slidesHidden = true; return { hostId: 'local', hidden: slidesHidden } },
      'workspace.open': () => ({ opened: true }),
      'editor.open': () => ({ opened: true }),
      'commands.run': () => ({ ran: true })
    }
  })

  const sshRegistry = new SshHostRegistry({
    loader: async () => [
      {
        id: 'ssh-dev-box',
        hostId: sshHostId,
        name: 'dev-box',
        selector: `--host ${sshHostId}`,
        connected: true
      }
    ]
  })

  const daemon = realDaemon()
  const openedSystem: string[] = []
  const revealedFinder: string[] = []
  const bridgedCliCalls: string[][] = []

  const worker = await mountWorker(
    {
      default: (orca) =>
        workerMain.activateWithDeps(orca, {
          platform: 'darwin',
          iconResolver,
          shadowRoot: rootSlides,
          sshRegistry,
          bridgeDeps: {
            locateOrcaBin: () => '/usr/local/bin/orca',
            retryDelayMs: 0,
            execOrca: async (_bin, args) => {
              bridgedCliCalls.push(args)
              if (args[1] === 'list') return { stdout: JSON.stringify({ result: { repos: [] } }), stderr: '' }
              if (args[0] === 'repo' && args[1] === 'add') {
                slidesBridged = true
                return {
                  stdout: JSON.stringify({ ok: true, result: { repo: { id: 'repo-slides' } } }),
                  stderr: ''
                }
              }
              return { stdout: JSON.stringify({ ok: true }), stderr: '' }
            }
          },
          sshPool: {
            request: async (_alias, payload) => {
              const req = payload as { action: string; path: string }
              if (req.action === 'read_shadow') return daemon.request(_alias, payload)
              if (req.action === 'check_dir') {
                return { ok: true, path: sshManualPath }
              }
              if (req.action === 'list') {
                return {
                  ok: true,
                  path: req.path,
                  totalCount: 1,
                  entries: [
                    {
                      name: 'train.py',
                      path: `${req.path}/train.py`,
                      isDir: false,
                      isSymlink: false,
                      size: 42,
                      mtimeMs: 1700000000000
                    }
                  ]
                }
              }
              if (req.action === 'preview') {
                return {
                  ok: true,
                  path: req.path,
                  isDir: false,
                  size: 16,
                  mtimeMs: 1700000000000,
                  truncated: false,
                  dataBase64: Buffer.from('print("hi dev")', 'utf8').toString('base64')
                }
              }
              return { ok: false, error: 'unexpected' }
            }
          },
          pickLocalFolder: async () => ({ cancelled: false, path: rootPicked }),
          openSystem: async (target) => {
            openedSystem.push(target)
            return { ok: true }
          },
          revealFinder: async (target) => {
            revealedFinder.push(target)
            return { ok: true }
          },
          moveToTrash: (target) =>
            moveToTrashSafe(target, { useFinder: false, fallbackTrashDir: trashDir }),
          createQuickLook: (onStateChange) =>
            new QuickLookManager({
              platform: 'darwin',
              onStateChange,
              spawnImpl: () => {
                const emitter = new EventEmitter()
                const proc: SpawnLikeProcess = {
                  pid: 99999,
                  killed: false,
                  kill() {
                    proc.killed = true
                    emitter.emit('exit', 0, 'SIGTERM')
                    return true
                  },
                  on(event, listener) {
                    emitter.on(event, listener)
                    return proc
                  }
                }
                return proc
              }
            })
        }),
      deactivate: workerMain.deactivate
    },
    { host }
  )

  // 1. explorer.init
  const initState = await strictRequest(worker, 'explorer.init', { variant: 'dark', systemLocale: 'zh-Hans' })
  assert.equal(initState.settings.language, 'auto')
  assert.equal(initState.settings.tempProjectGraceMinutes, 15)
  for (const minutes of [0, 1, 42, 1440]) {
    const patch = { tempProjectGraceMinutes: minutes, language: 'en' as const, autoBridgeLocalFolders: false }
    const updated = await strictRequest(worker, 'explorer.settings.update', patch)
    assert.equal(updated.settings.tempProjectGraceMinutes, minutes)
    assert.deepEqual(await strictRequest(worker, 'explorer.settings.get', {}), updated)
  }
  for (const invalid of [-1, 1441, 1.5]) {
    await assert.rejects(() => strictRequest(worker, 'explorer.settings.update', { tempProjectGraceMinutes: invalid }))
  }
  const boot = await strictRequest(worker, 'explorer.bootstrap', { variant: 'dark' })
  assert.equal(boot.settings.tempProjectGraceMinutes, 1440)
  const displayed: number[] = []
  const form = new PanelSettings(boot.settings, () => displayed.push(form.visible('en').tempProjectGraceMinutes))
  const save = async (input: SettingsPatch) => (await strictRequest(worker, 'explorer.settings.update', input)).settings
  const rejected = form.write({ tempProjectGraceMinutes: 1441 }, save)
  const accepted = form.write({ autoBridgeLocalFolders: true }, save)
  await assert.rejects(() => rejected)
  await accepted
  assert.deepEqual(displayed, [1441, 1441, 1440, 1440])
  assert.equal(form.visible('en').autoBridgeLocalFolders, true)
  await strictRequest(worker, 'explorer.settings.update', { tempProjectGraceMinutes: 15, language: 'auto', autoBridgeLocalFolders: true })
  assert.equal(initState.settings.locale, 'zh-CN')
  for (const [language, expected] of [['en', 'en'], ['zh-CN', 'zh-CN'], ['auto', 'zh-CN']] as const) {
    const { settings } = await strictRequest(worker, 'explorer.settings.update', { language })
    assert.equal(settings.locale, expected)
    const invalid = await strictRequest(worker, 'explorer.fs.create', {
      parentDir: rootSrc, name: '', isDir: false, variant: 'dark'
    })
    assert.equal(invalid.error, expected === 'en' ? 'Enter a name.' : '名称不能为空')
  }
  assert.deepEqual(initState.roots, [])
  assert.equal(initState.settings.showHiddenFiles, false)
  assert.equal(initState.settings.autoBridgeLocalFolders, true)
  assert.equal(initState.iconTheme.available, true)
  assert.equal(initState.platform, 'darwin')
  assert.equal(initState.sshHosts.length, 1)
  assert.equal(initState.sshHosts[0].name, 'dev-box')

  // 2. explorer.nav.back（一键返回上一页）
  const navBack = await strictRequest(worker, 'explorer.nav.back', {})
  assert.equal(navBack.ok, true)
  const cmdCall = host.calls.find((c) => c.method === 'commands.run')
  assert.deepEqual(cmdCall?.params, { action: 'worktree.history.back' })

  // 3. explorer.roots.addPath（本地 + SSH 工作区 + SSH 手动路径）
  const addSrc = await strictRequest(worker, 'explorer.roots.addPath', {
    rawPath: rootSrc,
    variant: 'dark'
  })
  assert.equal(addSrc.ok, true)
  assert.equal(addSrc.added?.hostId, 'local')
  assert.equal(addSrc.added?.workspaceId, 'ws-local-src')
  assert.equal(addSrc.added?.iconKey, 'icons/folder-src.svg')
  assert.equal(addSrc.added?.expandedIconKey, 'icons/folder-src-open.svg')

  const addSlides = await strictRequest(worker, 'explorer.roots.addPath', {
    rawPath: rootSlides,
    variant: 'dark'
  })
  assert.equal(addSlides.ok, true)
  assert.equal(addSlides.added?.workspaceId, null)

  const addSshWs = await strictRequest(worker, 'explorer.roots.addPath', {
    rawPath: sshWsPath,
    hostId: sshHostId,
    hostLabel: 'dev-box',
    sshTarget: 'dev-box',
    variant: 'dark'
  })
  assert.equal(addSshWs.ok, true)
  assert.equal(addSshWs.added?.hostId, sshHostId)
  assert.equal(addSshWs.added?.hostLabel, 'dev-box')
  assert.equal(addSshWs.added?.rootKey, `${sshHostId}::${sshWsPath}`)
  assert.equal(addSshWs.added?.workspaceId, 'ws-ssh-dev')

  const addSshManual = await strictRequest(worker, 'explorer.roots.addPath', {
    rawPath: '~/extra-data',
    hostId: sshHostId,
    variant: 'dark'
  })
  assert.equal(addSshManual.ok, true)
  assert.equal(addSshManual.added?.path, sshManualPath)
  assert.equal(addSshManual.added?.workspaceId, null)

  // 4. explorer.roots.pick
  const picked = await strictRequest(worker, 'explorer.roots.pick', { variant: 'dark' })
  assert.equal(picked.cancelled, false)
  assert.equal(picked.added?.path, rootPicked)

  // 5. explorer.roots.reorder
  const pinned = await strictRequest(worker, 'explorer.roots.reorder', {
    path: rootSlides,
    action: 'pin'
  })
  assert.equal(pinned.roots[0].path, rootSlides)
  assert.equal(pinned.roots[0].pinned, true)

  // 6. explorer.roots.listOrcaProjects（含本地 + SSH，跳过 runtime:）
  const projects = await strictRequest(worker, 'explorer.roots.listOrcaProjects', {})
  assert.equal(projects.items.some((p) => p.hostId === sshHostId && p.hostLabel === 'dev-box'), true)
  assert.equal(projects.items.some((p) => p.hostId.startsWith('runtime:')), false)
  assert.equal(projects.sshHosts.length, 1)

  // 7. explorer.expanded.save
  const savedExpanded = await strictRequest(worker, 'explorer.expanded.save', {
    expandedPaths: [rootSlides, rootSrc, `${sshHostId}::${sshWsPath}`]
  })
  assert.equal(savedExpanded.ok, true)

  // 8. explorer.settings.update
  const updatedSettings = await strictRequest(worker, 'explorer.settings.update', {
    showHiddenFiles: true,
    autoBridgeLocalFolders: false
  })
  assert.equal(updatedSettings.settings.showHiddenFiles, true)
  assert.equal(updatedSettings.settings.autoBridgeLocalFolders, false)

  // 当 autoBridgeLocalFolders = false 时，未注册本地目录文件返回 fallbackInline: true
  const openNoBridge = await strictRequest(worker, 'explorer.open.orca', { path: deckFile })
  assert.equal(openNoBridge.opened, false)
  assert.equal(openNoBridge.fallbackInline, true)

  // 重新开启 autoBridgeLocalFolders = true -> 自动注册隐藏文件夹工作区并在 Orca 原生打开！
  await strictRequest(worker, 'explorer.settings.update', {
    showHiddenFiles: false,
    autoBridgeLocalFolders: true
  })
  const openBridged = await strictRequest(worker, 'explorer.open.orca', { path: deckFile })
  assert.equal(openBridged.opened, true)
  assert.equal(openBridged.bridged, true)
  assert.equal(bridgedCliCalls.length, 2)
  assert.deepEqual(bridgedCliCalls[1], ['repo', 'add', '--environment', 'local', '--path', rootSlides, '--kind', 'folder', '--json'])
  assert.ok(host.calls.some((c) => c.method === 'project.setHidden'))
  assert.ok(
    host.calls.some(
      (c) =>
        c.method === 'editor.open' &&
        (c.params as { workspaceId: string; path: string }).workspaceId === 'ws-local-slides-hidden' &&
        (c.params as { workspaceId: string; path: string }).path === 'talk.pptx'
    )
  )

  // 9. explorer.dir.list（本地无 limit + SSH 远端列表）
  const cleanedDirInput = stripUndefinedDeep({
    path: rootSlides,
    variant: 'dark' as const,
    showHidden: false,
    limit: undefined
  })
  assert.equal('limit' in cleanedDirInput, false)
  const slidesListing = await strictRequest(worker, 'explorer.dir.list', cleanedDirInput)
  assert.deepEqual(
    slidesListing.entries.map((e) => e.name),
    ['assets', 'talk.pptx']
  )
  assert.equal(slidesListing.entries[0].expandedIconKey, 'icons/folder-open.svg')
  assert.equal('expandedIconKey' in slidesListing.entries[1], false)

  const sshListing = await strictRequest(worker, 'explorer.dir.list', {
    path: sshWsPath,
    hostId: sshHostId,
    rootKey: `${sshHostId}::${sshWsPath}`,
    sshTarget: 'dev-box',
    variant: 'dark',
    showHidden: false
  })
  assert.equal(sshListing.hostId, sshHostId)
  assert.equal(sshListing.entries.length, 1)
  assert.equal(sshListing.entries[0].name, 'train.py')
  assert.equal(sshListing.entries[0].workspaceId, 'ws-ssh-dev')
  assert.equal(sshListing.entries[0].iconKey, 'icons/python.svg')

  // 10. explorer.search
  const searchRes = await strictRequest(worker, 'explorer.search', {
    query: 'talk',
    variant: 'dark',
    showHidden: false
  })
  assert.equal(searchRes.matches.length, 1)
  assert.equal(searchRes.matches[0].name, 'talk.pptx')

  // 11. explorer.icons.batch
  const iconKeys = [
    addSrc.added!.iconKey,
    addSrc.added!.expandedIconKey,
    slidesListing.entries[1].iconKey,
    sshListing.entries[0].iconKey
  ]
  const iconRes = await strictRequest(worker, 'explorer.icons.batch', {
    keys: iconKeys,
    variant: 'dark'
  })
  for (const key of iconKeys) {
    assert.ok(iconRes.icons[key]?.startsWith('data:image/svg+xml;base64,'))
  }

  // 12. explorer.preview（本地 Markdown + SSH 远端只读 Python）
  const mdPreview = await strictRequest(worker, 'explorer.preview', {
    path: insideFile,
    variant: 'dark'
  })
  assert.equal(mdPreview.kind, 'markdown')

  const sshPreview = await strictRequest(worker, 'explorer.preview', {
    path: `${sshManualPath}/train.py`,
    hostId: sshHostId,
    sshTarget: 'dev-box',
    hostLabel: 'dev-box',
    variant: 'dark'
  })
  assert.equal(sshPreview.kind, 'code')
  assert.equal(sshPreview.language, 'python')
  assert.equal(sshPreview.text, 'print("hi dev")')

  // 13 & 14. explorer.quicklook.toggle / close
  const qlOpen = await strictRequest(worker, 'explorer.quicklook.toggle', { path: deckFile })
  assert.equal(qlOpen.action, 'opened')
  const qlClose = await strictRequest(worker, 'explorer.quicklook.close', {})
  assert.equal(qlClose.closed, true)

  // 15 & 16. explorer.open.system / explorer.reveal.finder
  const sysRes = await strictRequest(worker, 'explorer.open.system', { path: deckFile })
  assert.equal(sysRes.ok, true)
  assert.deepEqual(openedSystem, [deckFile])

  const finderRes = await strictRequest(worker, 'explorer.reveal.finder', { path: rootSlides })
  assert.equal(finderRes.ok, true)
  assert.deepEqual(revealedFinder, [rootSlides])

  // 使用真实挂载和目录链接，移到废纸篓时只处理链接目录项。
  const external = makeTempDir()
  const link = path.join(rootSlides, 'linked-folder')
  fs.symlinkSync(external, link, 'dir')
  fs.writeFileSync(path.join(external, 'keep.txt'), 'keep')
  const blockedCreate = await strictRequest(worker, 'explorer.fs.create', { parentDir: link, name: 'new.txt', isDir: false, variant: 'dark' })
  const blockedRename = await strictRequest(worker, 'explorer.fs.rename', { targetPath: path.join(link, 'keep.txt'), newName: 'renamed.txt', variant: 'dark' })
  const blockedTrash = await strictRequest(worker, 'explorer.fs.trash', { targetPath: path.join(link, 'keep.txt') })
  assert.deepEqual([blockedCreate.ok, blockedRename.ok, blockedTrash.ok], [false, false, false])
  assert.deepEqual(fs.readdirSync(external), ['keep.txt'])
  assert.equal((await strictRequest(worker, 'explorer.fs.trash', { targetPath: link })).ok, true)
  assert.equal(fs.existsSync(link), false)
  assert.equal(fs.readFileSync(path.join(external, 'keep.txt'), 'utf8'), 'keep')

  // 17, 18, 19. explorer.fs.create / rename / trash
  const created = await strictRequest(worker, 'explorer.fs.create', {
    parentDir: rootSlides,
    name: 'notes.md',
    isDir: false,
    variant: 'dark'
  })
  assert.equal(created.ok, true)
  assert.equal('expandedIconKey' in created.entry!, false)

  const renamed = await strictRequest(worker, 'explorer.fs.rename', {
    targetPath: created.entry!.path,
    newName: 'notes-final.md',
    variant: 'dark'
  })
  assert.equal(renamed.ok, true)
  assert.equal(renamed.entry?.name, 'notes-final.md')

  const trashed = await strictRequest(worker, 'explorer.fs.trash', {
    targetPath: renamed.entry!.path
  })
  assert.equal(trashed.ok, true)
  assert.equal(fs.existsSync(renamed.entry!.path), false)

  // 20. explorer.roots.remove（同时验证本地 path 兼容与 SSH rootKey 移除）
  const removedLocal = await strictRequest(worker, 'explorer.roots.remove', { path: rootPicked })
  assert.equal(fs.existsSync(rootPicked), true)
  assert.equal(removedLocal.roots.some((r) => r.path === rootPicked), false)

  const removedSsh = await strictRequest(worker, 'explorer.roots.remove', {
    rootKey: `${sshHostId}::${sshManualPath}`
  })
  assert.equal(removedSsh.roots.some((r) => r.rootKey === `${sshHostId}::${sshManualPath}`), false)

  // 浅色主题下 init 返回浅色根目录图标键
  const lightInit = await strictRequest(worker, 'explorer.init', { variant: 'light' })
  const lightSlides = lightInit.roots.find((r) => r.path === rootSlides)
  assert.equal(lightSlides?.iconKey, 'icons/folder-light.svg')
  assert.equal(lightSlides?.expandedIconKey, 'icons/folder-open-light.svg')

  // 工作区变更事件广播：事件体轻量化为 { changed: true }，校验全部 post payload 严格符合 JsonValue
  await worker.emit('workspace.changed', { context: null })
  // 在同一个隐藏本机工作区打开两个真实文件，校验传给宿主的目标路径。
  for (const source of [insideFile, deckFile]) {
    const result = await strictRequest(worker, 'explorer.open.orca', {
      path: source, hostId: sshHostId, sshTarget: 'dev-box'
    })
    assert.equal(result.opened, true, result.reason)
    const local = path.join(rootSlides, 'dev-box', source)
    assert.deepEqual(fs.readFileSync(local), fs.readFileSync(source))
    assert.ok(host.calls.some(c => {
      const params = c.params as { workspaceId: string; path: string }
      return c.method === 'editor.open' && params.workspaceId === 'ws-local-slides-hidden' &&
        params.path === path.relative(rootSlides, local).split(path.sep).join('/')
    }))
  }

  const draft = path.join(rootSlides, 'dev-box', insideFile)
  fs.writeFileSync(draft, 'local draft')
  for (const [language, message] of [['en', /unsynced local draft/], ['zh-CN', /本机未同步草稿/]] as const) {
    await strictRequest(worker, 'explorer.settings.update', { language })
    const reopened = await strictRequest(worker, 'explorer.open.orca', { path: insideFile, hostId: sshHostId, sshTarget: 'stale-alias' })
    assert.equal(reopened.opened, true)
    assert.equal(fs.readFileSync(draft, 'utf8'), 'local draft')
    const notice = host.calls.filter(c => c.method === 'notifications.show').at(-1)?.params as { body: string }
    assert.match(notice.body, message)
    assert.match(notice.body, /Cmd\+S/)
  }

  const wsUpdatedPost = worker.posts.find((p) => p.event === 'explorer.workspaces.updated')
  assert.ok(wsUpdatedPost)
  assert.deepEqual(wsUpdatedPost?.payload, { changed: true })
  for (const post of worker.posts) {
    assertStrictJsonValue(post.payload, `post:${post.event}`)
  }

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker: 向后兼容旧版 storage（无 hostId）且默认 activate 可正常挂载', async () => {
  const dir = makeTempDir('orca-file-explorer-test-worker-default-')
  fs.writeFileSync(path.join(dir, 'index.ts'), 'export const ok = true\n', 'utf8')

  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [], truncated: false }
    },
    storage: {
      mountedRoots: [{ path: dir, pinned: true }]
    }
  })
  const worker = await mountWorker(workerMain, { host })

  const init = await strictRequest(worker, 'explorer.init', { variant: 'dark' })
  assert.equal(init.roots.length, 1)
  assert.equal(init.roots[0].hostId, 'local')
  assert.equal(init.roots[0].rootKey, path.resolve(dir))
  assert.equal(init.roots[0].pinned, true)

  const listing = await strictRequest(worker, 'explorer.dir.list', {
    path: dir,
    variant: 'dark',
    showHidden: false
  })
  assert.equal(listing.entries.length, 1)
  assert.equal(listing.entries[0].name, 'index.ts')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker: SSH 环境项目导入与远端 Quick Look 缓存更新', async () => {
  const pluginsRoot = makeTempDir('orca-file-explorer-test-v022-icons-')
  const iconResolver = createMockMaterialIcons(pluginsRoot)
  const remoteQlDir = makeTempDir('orca-file-explorer-test-v022-rql-')
  const remoteQlCache = new RemoteQuickLookCache({ baseDir: remoteQlDir })

  const sshHostId = 'ssh:ssh-gpu-cluster'
  const runtimeHostId = 'runtime:22222222-3333-4444-5555-666666666666'
  const envName = 'gpu-cluster'
  const homePath = '/data/home/alice'

  const host = mockHost({
    results: {
      'workspace.list': () => ({
        workspaces: [
          {
            id: 'desk-rt-home',
            kind: 'folder',
            name: 'alice',
            path: homePath,
            branch: null,
            hostId: runtimeHostId
          }
        ],
        truncated: false
      }),
      'project.list': { projects: [], truncated: false },
      'workspace.open': () => ({ opened: true }),
      'editor.open': () => ({ opened: true })
    }
  })

  const sshRegistry = new SshHostRegistry({
    loader: async () => {
      return [
        {
          id: 'ssh-gpu-cluster',
          hostId: sshHostId,
          name: envName,
          selector: `--host ${sshHostId}`,
          connected: true,
          envId: '22222222-3333-4444-5555-666666666666',
          envName,
          runtimeHostId
        }
      ]
    }
  })

  let finishEnvironmentList!: () => void
  const environmentReady = new Promise<void>((resolve) => { finishEnvironmentList = resolve })
  const cliCalls: string[][] = []
  let remoteReadFileCalls = 0
  let currentPngMtime = 1796812800000
  const spawnedQlArgs: string[][] = []
  const samplePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22])

  const worker = await mountWorker(
    {
      default: (orca) =>
        workerMain.activateWithDeps(orca, {
          platform: 'darwin',
          iconResolver,
          sshRegistry,
          remoteQlCache,
          bridgeDeps: {
            locateOrcaBin: () => '/usr/local/bin/orca',
            execOrca: async (_bin, args) => {
              cliCalls.push(args)
              if (args[0] === 'worktree' && args[1] === 'list') {
                await environmentReady
                return {
                  stdout: JSON.stringify({
                    ok: true,
                    result: {
                      worktrees: [
                        {
                          id: '11111111-2222-3333-4444-555555555555::/data/home/alice',
                          path: homePath,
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
              return { stdout: JSON.stringify({ ok: true, result: { opened: true } }), stderr: '' }
            }
          },
          sshPool: {
            request: async (_alias, payload) => {
              const req = payload as { action: string; path: string }
              if (req.action === 'stat') {
                return {
                  ok: true,
                  path: req.path,
                  isDir: false,
                  isFile: true,
                  size: samplePng.length,
                  mtimeMs: currentPngMtime
                }
              }
              if (req.action === 'read_raw') {
                remoteReadFileCalls++
                return {
                  ok: true,
                  path: req.path,
                  isDir: false,
                  size: samplePng.length,
                  mtimeMs: currentPngMtime,
                  dataBase64: samplePng.toString('base64')
                }
              }
              return { ok: false, error: 'unexpected' }
            }
          },
          createQuickLook: (onStateChange) =>
            new QuickLookManager({
              platform: 'darwin',
              onStateChange,
              spawnImpl: (_cmd, args) => {
                spawnedQlArgs.push(args)
                const emitter = new EventEmitter()
                const proc: SpawnLikeProcess = {
                  pid: 88888,
                  killed: false,
                  kill() {
                    proc.killed = true
                    emitter.emit('exit', 0, 'SIGTERM')
                    return true
                  },
                  on(event, listener) {
                    emitter.on(event, listener)
                    return proc
                  }
                }
                return proc
              }
            })
        }),
      deactivate: workerMain.deactivate
    },
    { host }
  )

  // 导入列表等待远端目录时，初始化仍能返回桌面数据；两个调用共用后台查询。
  const importing = strictRequest(worker, 'explorer.roots.listOrcaProjects', {})
  let deadlineReached = false
  const releaseTimer = setTimeout(() => { deadlineReached = true; finishEnvironmentList() }, 1500)
  try {
    const init = await strictRequest(worker, 'explorer.init', { variant: 'dark' })
    assert.ok(init.sshHosts.some((h) => h.hostId === sshHostId))
    assert.equal(deadlineReached, false, '初始化必须在远端列表返回之前完成')
  } finally {
    clearTimeout(releaseTimer)
    finishEnvironmentList()
  }
  const projects = await importing
  assert.equal(cliCalls.filter((args) => args[0] === 'worktree' && args[1] === 'list').length, 1)
  assert.equal(projects.items.some((p) => p.hostId.startsWith('runtime:')), false)
  const remoteProj = projects.items.find((p) => p.hostId === sshHostId && p.path === homePath)
  assert.ok(remoteProj, '应识别出挂在 orcadDeployment environment 下的远端 SSH 项目')
  assert.equal(remoteProj?.hostLabel, envName)
  assert.equal(remoteProj?.name, 'alice')

  // 2. 一键挂载该远端项目（命中已知工作区，无需额外 check_dir）
  const added = await strictRequest(worker, 'explorer.roots.addPath', {
    rawPath: homePath,
    hostId: sshHostId,
    hostLabel: envName,
    sshTarget: envName,
    variant: 'dark'
  })
  assert.equal(added.ok, true)
  assert.equal(added.added?.workspaceId, '11111111-2222-3333-4444-555555555555::/data/home/alice')

  const symlinkFile = `${homePath}/run/proj/ml-eval/plot.png`

  // 4. 远端文件空格 Quick Look：首次拉取写入临时缓存、二次空格零 SSH 秒关、再次打开命中缓存零 SSH
  const ql1 = await strictRequest(worker, 'explorer.quicklook.toggle', {
    path: symlinkFile,
    hostId: sshHostId,
    sshTarget: envName,
    size: samplePng.length,
    mtimeMs: 1796812800000
  })
  assert.equal(ql1.action, 'opened')
  assert.equal(ql1.activePath, `${sshHostId}::${symlinkFile}`)
  assert.equal(remoteReadFileCalls, 1)
  assert.equal(spawnedQlArgs.length, 1)
  assert.equal(path.extname(spawnedQlArgs[0][1]), '.png')
  assert.equal(fs.existsSync(spawnedQlArgs[0][1]), true)

  const ql2 = await strictRequest(worker, 'explorer.quicklook.toggle', {
    path: symlinkFile,
    hostId: sshHostId,
    sshTarget: envName,
    size: samplePng.length,
    mtimeMs: 1796812800000
  })
  assert.equal(ql2.action, 'closed')
  assert.equal(ql2.activePath, null)
  assert.equal(remoteReadFileCalls, 1)

  const ql3 = await strictRequest(worker, 'explorer.quicklook.toggle', {
    path: symlinkFile,
    hostId: sshHostId,
    sshTarget: envName,
    size: samplePng.length,
    mtimeMs: 1796812800000
  })
  assert.equal(ql3.action, 'opened')
  assert.equal(remoteReadFileCalls, 1, '再次预览同文件且远端 stat 未变时应直接命中临时缓存，零重复 SSH 拉取')

  // 4b. 远端文件更新（mtime 变化）后，即使前端传旧 mtime，Quick Look 也必须经实时 stat 感知并重拉最新版
  await strictRequest(worker, 'explorer.quicklook.close', {})
  currentPngMtime += 5000
  const ql4 = await strictRequest(worker, 'explorer.quicklook.toggle', {
    path: symlinkFile,
    hostId: sshHostId,
    sshTarget: envName,
    size: samplePng.length,
    mtimeMs: 1796812800000
  })
  assert.equal(ql4.action, 'opened')
  assert.equal(remoteReadFileCalls, 2, '远端文件 mtime 更新后应自动失效旧缓存并重新拉取')

  // 超限 >25 MiB 友好提示，绝不发起拉取
  const qlTooBig = await strictRequest(worker, 'explorer.quicklook.toggle', {
    path: `${homePath}/huge.bin`,
    hostId: sshHostId,
    sshTarget: envName,
    size: 30 * 1024 * 1024,
    mtimeMs: 1796812800000
  })
  assert.equal(qlTooBig.action, 'error')
  assert.ok(qlTooBig.error?.includes('25 MiB'))
  assert.equal(remoteReadFileCalls, 2)

  // 5. deactivate 后必须彻底清理临时缓存目录
  assert.equal(fs.existsSync(remoteQlDir), true)
  await worker.deactivate()
  assert.equal(fs.existsSync(remoteQlDir), false)
  assert.deepEqual(worker.refusals, [])
})

test('worker: 桌面打开失败或远端文件不存在时返回面板预览及原因', async () => {
  const localDir = makeTempDir('orca-file-explorer-test-v022-local-fallback-')
  const localFile = path.join(localDir, 'note.md')
  fs.writeFileSync(localFile, '# note', 'utf8')

  const sshHostId = 'ssh:ssh-gpu-cluster'
  const runtimeHostId = 'runtime:22222222-3333-4444-5555-666666666666'
  const envName = 'gpu-cluster'

  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-local-broken',
            kind: 'folder',
            name: 'local-fallback',
            path: localDir,
            branch: null,
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'workspace.open': () => {
        throw new Error('desktop window refused switch')
      },
      'editor.open': () => ({ opened: true })
    }
  })

  const sshRegistry = new SshHostRegistry({
    loader: async () => [
      {
        id: 'ssh-gpu-cluster',
        hostId: sshHostId,
        name: envName,
        selector: `--host ${sshHostId}`,
        connected: true,
        envId: '22222222-3333-4444-5555-666666666666',
        envName,
        runtimeHostId
      }
    ]
  })

  const worker = await mountWorker(
    {
      default: (orca) =>
        workerMain.activateWithDeps(orca, {
          platform: 'darwin',
          sshRegistry,
          shadowRoot: path.join(localDir, 'remote-shadow'),
          sshPool: realDaemon()
        }),
      deactivate: workerMain.deactivate
    },
    { host }
  )

  // 1. 本地文件调用 workspace.open 抛错 -> 返回 fallbackInline: true 与清晰提示
  await strictRequest(worker, 'explorer.settings.update', { language: 'zh-CN' })
  const localRes = await strictRequest(worker, 'explorer.open.orca', { path: localFile })
  assert.equal(localRes.opened, false)
  assert.equal(localRes.fallbackInline, true)
  assert.ok(localRes.reason?.includes('desktop window refused switch'))

  const missing = await strictRequest(worker, 'explorer.open.orca', {
    path: path.join(localDir, 'missing.txt'), hostId: sshHostId, sshTarget: envName
  })
  assert.equal(missing.opened, false)
  assert.equal(missing.fallbackInline, true)
  assert.ok(missing.reason?.includes('不存在'))

  for (const post of worker.posts) {
    assertStrictJsonValue(post.payload, `post:${post.event}`)
  }
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('后台重新发现主机：重命名使用新别名，删除后拒绝旧面板请求', async () => {
  const dir = makeTempDir()
  const file = path.join(dir, 'example.txt')
  fs.writeFileSync(file, 'example')
  const host = { id: 'test-host', hostId: 'ssh:test-host', name: 'before', selector: 'ssh:test-host', connected: true }
  const entries = [host]
  const worker = await mountWorker({ default: api => workerMain.activateWithDeps(api, {
    sshPool: realDaemon(), sshRegistry: new SshHostRegistry({ loader: async () => entries.map(item => ({ ...item })) })
  }), deactivate: workerMain.deactivate })
  const preview = () => strictRequest(worker, 'explorer.preview', { hostId: host.hostId, sshTarget: 'before', path: file, variant: 'dark' })
  try {
    assert.equal((await preview()).sshTarget, 'before')
    host.name = 'after'
    assert.equal((await preview()).sshTarget, 'after')
    entries.pop()
    assert.ok((await preview()).error)
  } finally { await worker.deactivate() }
})

test('停用时取消在途远端快速查看，等待子进程退出并清理私有缓存', async () => {
  const dir = makeTempDir()
  const file = path.join(dir, 'example.txt')
  fs.writeFileSync(file, 'example')
  const cache = new RemoteQuickLookCache({ baseDir: path.join(dir, 'cache') })
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  let child!: ChildProcessWithoutNullStreams
  const pool = new PersistentSshSessionPool({ start: () => {
    child = spawn('python3', ['-u', '-c', REMOTE_PYTHON_SCRIPT])
    child.once('spawn', () => { child.kill('SIGSTOP'); started() })
    return child
  } })
  const worker = await mountWorker({ default: api => workerMain.activateWithDeps(api, {
    platform: 'darwin', sshPool: pool, remoteQlCache: cache,
    sshRegistry: new SshHostRegistry({ loader: async () => [
      { id: 'test', hostId: 'ssh:test', name: 'local-python', selector: 'ssh:test', connected: true }
    ] })
  }), deactivate: workerMain.deactivate })
  try {
    const preview = strictRequest(worker, 'explorer.quicklook.toggle', { hostId: 'ssh:test', path: file })
    await ready
    await worker.deactivate()
    assert.equal((await preview).action, 'cancelled')
    assert.ok(child.signalCode || child.exitCode !== null)
    assert.equal(fs.existsSync(cache.getBaseDir()), false)
  } finally {
    await pool.disposeAll()
  }
})

test('worker 审校回归: mapped runtime 项目展示、挂载串行队列、并发打开与 QuickLook 最新序号防乱序及 SSH 别名校验', async () => {
  const dirA = makeTempDir('orca-file-explorer-test-audit-a-')
  const dirB = makeTempDir('orca-file-explorer-test-audit-b-')
  const dirC = makeTempDir('orca-file-explorer-test-audit-c-')
  const fileB = path.join(dirB, 'fast.md')
  fs.writeFileSync(fileB, '# fast', 'utf8')
  const remoteQlDir = makeTempDir('orca-file-explorer-test-audit-rql-')
  const remoteQlCache = new RemoteQuickLookCache({ baseDir: remoteQlDir })

  const sshHostId = 'ssh:ssh-audit-1'
  const badAliasHostId = 'ssh:ssh-audit-bad-alias'
  const runtimeHostId = 'runtime:env-audit-1'
  const envName = 'audit-box'

  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-local-b',
            kind: 'folder',
            name: 'dirB',
            path: dirB,
            branch: null,
            hostId: 'local'
          },
          {
            // 已绑定到 sshHostId 的桌面 runtime: 工作区（即使远端 CLI worktree list 离线也应展示）
            id: 'desk-rt-mapped',
            kind: 'folder',
            name: 'mapped-proj',
            path: '/data/home/u1/proj',
            branch: null,
            hostId: runtimeHostId
          },
          {
            // 未绑定任何 SSH 主机的 runtime: 工作区，不应泄露到导入列表
            id: 'desk-rt-unmapped',
            kind: 'folder',
            name: 'paired-other',
            path: '/paired/other',
            branch: null,
            hostId: 'runtime:unmapped-999'
          }
        ],
        truncated: false
      },
      'workspace.open': () => ({ opened: true }),
      'editor.open': () => ({ opened: true })
    }
  })

  const sshRegistry = new SshHostRegistry({
    loader: async () => [
      {
        id: 'ssh-audit-1',
        hostId: sshHostId,
        name: envName,
        selector: `--host ${sshHostId}`,
        connected: true,
        envId: 'env-audit-1',
        envName,
        runtimeHostId
      },
      {
        id: 'ssh-audit-bad-alias',
        hostId: badAliasHostId,
        name: '示例 GPU 集群',
        selector: `--host ${badAliasHostId}`,
        connected: true
      }
    ]
  })

  const daemon = realDaemon()
  let releaseSlowPull: (() => void) | undefined
  let releaseSlowQlFetch: (() => void) | null = null
  let sshInvocationsForBadAlias = 0
  let pickReceivedSignal = false
  const spawnedQl: string[][] = []
  const samplePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  const worker = await mountWorker(
    {
      default: (orca) =>
        workerMain.activateWithDeps(orca, {
          platform: 'darwin',
          sshRegistry,
          shadowRoot: path.join(dirC, 'remote-shadow'),
          remoteQlCache,
          pickLocalFolder: async (signal) => {
            pickReceivedSignal = signal instanceof AbortSignal
            return { cancelled: true }
          },
          bridgeDeps: {
            locateOrcaBin: () => '/usr/local/bin/orca',
            execOrca: async (_bin, args) => {
              // 模拟远端 worktree list 暂时离线报错
              if (args[0] === 'worktree' && args[1] === 'list') {
                throw new Error('remote tunnel temporarily offline')
              }
              return { stdout: JSON.stringify({ ok: true, result: { opened: true } }), stderr: '' }
            }
          },
          sshPool: {
            request: async (alias, payload) => {
              if (alias === '示例 GPU 集群') sshInvocationsForBadAlias++
              const req = payload as { action: string; path: string }
              if (req.action === 'read_shadow') {
                await new Promise<void>(resolve => { releaseSlowPull = resolve })
                return daemon.request(alias, payload)
              }
              if (req.action === 'stat') {
                return {
                  ok: true,
                  path: req.path,
                  isDir: false,
                  isFile: true,
                  size: samplePng.length,
                  mtimeMs: 1796812800000
                }
              }
              if (req.action === 'read_raw') {
                await new Promise<void>((resolve) => {
                  releaseSlowQlFetch = resolve
                })
                return {
                  ok: true,
                  path: req.path,
                  isDir: false,
                  size: samplePng.length,
                  mtimeMs: 1796812800000,
                  dataBase64: samplePng.toString('base64')
                }
              }
              return { ok: false, error: 'unexpected' }
            }
          },
          createQuickLook: (onStateChange) =>
            new QuickLookManager({
              platform: 'darwin',
              onStateChange,
              spawnImpl: (_cmd, args) => {
                spawnedQl.push(args)
                const emitter = new EventEmitter()
                const proc: SpawnLikeProcess = {
                  pid: 99999,
                  killed: false,
                  kill() {
                    proc.killed = true
                    emitter.emit('exit', 0, 'SIGTERM')
                    return true
                  },
                  on(event, listener) {
                    emitter.on(event, listener)
                    return proc
                  }
                }
                return proc
              }
            })
        }),
      deactivate: workerMain.deactivate
    },
    { host }
  )

  // 1. 远端 worktree list 离线时，已映射的桌面 runtime: 工作区仍展示在可导入项目列表中，且不泄露未映射 runtime:
  const projects = await strictRequest(worker, 'explorer.roots.listOrcaProjects', {})
  assert.equal(projects.items.some((p) => p.hostId.startsWith('runtime:')), false)
  const mappedProj = projects.items.find((p) => p.hostId === sshHostId && p.path === '/data/home/u1/proj')
  assert.ok(mappedProj, '即使远端 CLI 离线，已映射到 SSH 主机的桌面 runtime: 工作区也应出现在导入列表中')
  assert.equal(mappedProj?.hostLabel, envName)

  // 2. 并发连续挂载 3 个根目录：串行写队列保证零覆盖丢失
  const [addA, addB, addC] = await Promise.all([
    strictRequest(worker, 'explorer.roots.addPath', { rawPath: dirA, variant: 'dark' }),
    strictRequest(worker, 'explorer.roots.addPath', { rawPath: dirB, variant: 'dark' }),
    strictRequest(worker, 'explorer.roots.addPath', { rawPath: dirC, variant: 'dark' })
  ])
  assert.equal(addA.ok, true)
  assert.equal(addB.ok, true)
  assert.equal(addC.ok, true)
  const initAfterParallel = await strictRequest(worker, 'explorer.init', { variant: 'dark' })
  const mountedPaths = new Set(initAfterParallel.roots.map((r) => r.path))
  assert.equal(mountedPaths.has(path.resolve(dirA)), true)
  assert.equal(mountedPaths.has(path.resolve(dirB)), true)
  assert.equal(mountedPaths.has(path.resolve(dirC)), true)

  // 3. explorer.roots.pick 接收 AbortSignal 并在取消时不修改挂载列表
  const pickRes = await strictRequest(worker, 'explorer.roots.pick', { variant: 'dark' })
  assert.equal(pickRes.cancelled, true)
  assert.equal(pickReceivedSignal, true)
  assert.equal(pickRes.roots.length, 3)

  // 4. 并发打开防乱序：慢远端文件 A 挂起期间点开本地文件 B -> B 成功，A 必须返回 stale: true 且绝不覆盖切窗
  const slowOpenPromise = strictRequest(worker, 'explorer.open.orca', {
    path: fileB,
    hostId: sshHostId,
    sshTarget: envName
  })
  // 等待 A 进入 远端文件拉取
  for (let i = 0; i < 20 && !releaseSlowPull; i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.ok(releaseSlowPull, '慢远端打开应已进入 文件拉取阶段')

  const fastOpenRes = await strictRequest(worker, 'explorer.open.orca', { path: fileB })
  assert.equal(fastOpenRes.opened, true)
  const editorCallsBeforeSlowFinishes = host.calls.filter((c) => c.method === 'editor.open').length

  releaseSlowPull!()
  const slowOpenRes = await slowOpenPromise
  assert.equal(slowOpenRes.opened, false)
  assert.equal(slowOpenRes.stale, true)
  assert.equal(
    host.calls.filter((c) => c.method === 'editor.open').length,
    editorCallsBeforeSlowFinishes,
    '过期的慢远端文件 A 绝不能覆盖切回桌面窗口'
  )

  // 5. 并发 Quick Look 防乱序：慢远端拉取期间用户触发关闭 -> A 返回 action: cancelled 且绝不启动 qlmanage
  const slowQlPromise = strictRequest(worker, 'explorer.quicklook.toggle', {
    path: '/data/home/u1/proj/slow.png',
    hostId: sshHostId,
    sshTarget: envName
  })
  for (let i = 0; i < 20 && !releaseSlowQlFetch; i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.ok(releaseSlowQlFetch, '慢 Quick Look 应已进入远端文件拉取阶段')

  await strictRequest(worker, 'explorer.quicklook.close', {})
  releaseSlowQlFetch!()
  const slowQlRes = await slowQlPromise
  assert.equal(slowQlRes.action, 'cancelled')
  assert.equal(spawnedQl.length, 0, '已被取消的远端 Quick Look 绝不能在完成后再弹出旧预览窗')

  // 6. SSH 主机别名含中文/空格且不匹配 ~/.ssh/config -> 明确中文提示且绝不调用 ssh
  const badAliasList = await strictRequest(worker, 'explorer.dir.list', {
    path: '/home/demo',
    hostId: badAliasHostId,
    variant: 'dark',
    showHidden: false
  })
  assert.equal(badAliasList.error, SSH_ALIAS_MISMATCH_HINT())
  assert.equal(sshInvocationsForBadAlias, 0)

  for (const post of worker.posts) {
    assertStrictJsonValue(post.payload, `post:${post.event}`)
  }
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
