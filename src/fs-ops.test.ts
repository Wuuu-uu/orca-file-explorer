// 文件系统安全校验、工作区匹配、列表排序、搜索、废纸篓与预览内容读取测试。
import { execFileSync, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import { afterEach, assert, test, beforeEach } from 'orca/testing'
import { setLocale } from './i18n.ts'
import {
  IMAGE_SCALE_PROFILES,
  MAX_DIR_RESPONSE_BYTES,
  MAX_INLINE_IMAGE_BYTES,
  buildMarkdownFileLink,
  createFsEntry,
  createScaledJpegDataUri,
  expandUserPath,
  isPathInside,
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
  validateEntryName,
  windowsTrashCommand
} from './fs-ops.ts'
import { IconThemeResolver } from './icon-theme.ts'
import { PersistentSshSessionPool, REMOTE_PYTHON_SCRIPT, readRemotePreviewPayload } from './remote-ssh.ts'
import { stripUndefinedDeep } from './protocol.ts'
import { assertStrictJsonValue } from './test-helpers.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-file-explorer-test-fs-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

beforeEach(() => setLocale('zh-CN'))

test('stripUndefinedDeep 与 assertStrictJsonValue 严格拦截 undefined 并保留合法 falsy 值', () => {
  // assertStrictJsonValue 必须拒绝任意层级的 undefined
  assert.throws(() => assertStrictJsonValue(undefined))
  assert.throws(() => assertStrictJsonValue({ path: '/tmp', limit: undefined }))
  assert.throws(() => assertStrictJsonValue({ nested: { entries: [{ expandedIconKey: undefined }] } }))
  assert.throws(() => assertStrictJsonValue([1, undefined, 2]))
  assert.throws(() => assertStrictJsonValue({ n: Number.NaN }))

  // stripUndefinedDeep 递归移除对象中的 undefined，但保留 null / false / 0 / ""
  const raw = {
    path: '/tmp/slides',
    variant: 'dark',
    showHidden: false,
    limit: undefined,
    count: 0,
    empty: '',
    nullable: null,
    entries: [
      { name: 'a.md', expandedIconKey: undefined, size: 0 },
      { name: 'dir', expandedIconKey: 'icons/folder-open.svg' }
    ],
    nested: { keep: false, drop: undefined }
  }
  const cleaned = stripUndefinedDeep(raw)
  assertStrictJsonValue(cleaned, 'cleaned')
  assert.equal('limit' in cleaned, false)
  assert.equal('expandedIconKey' in cleaned.entries[0], false)
  assert.equal('drop' in cleaned.nested, false)
  assert.equal(cleaned.showHidden, false)
  assert.equal(cleaned.count, 0)
  assert.equal(cleaned.empty, '')
  assert.equal(cleaned.nullable, null)
  assert.equal(cleaned.nested.keep, false)
  assert.equal(cleaned.entries[1].expandedIconKey, 'icons/folder-open.svg')

  // 数组中的 undefined 转为 null，确保符合严格 JSON
  const cleanedArr = stripUndefinedDeep([1, undefined, 'ok'])
  assertStrictJsonValue(cleanedArr, 'cleanedArr')
  assert.deepEqual(cleanedArr, [1, null, 'ok'])
})

test('路径安全校验与展开', async () => {
  assert.equal(expandUserPath('~'), os.homedir())
  assert.equal(expandUserPath('~/Projects'), path.join(os.homedir(), 'Projects'))
  assert.equal(expandUserPath('  "/tmp/demo"  '), '/tmp/demo')

  assertStrictJsonValue(validateEntryName('notes.md'))
  assertStrictJsonValue(validateEntryName('../bad'))
  assert.equal(validateEntryName('notes.md').ok, true)
  assert.equal(validateEntryName("中文 空格 '引号'.txt").ok, true)
  assert.equal(validateEntryName('').ok, false)
  assert.equal(validateEntryName('.').ok, false)
  assert.equal(validateEntryName('..').ok, false)
  assert.equal(validateEntryName('a/b').ok, false)
  assert.equal(validateEntryName('a\\b').ok, false)
  assert.equal(validateEntryName('bad\0name').ok, false)

  assert.equal(isPathInside('/tmp/a/b/c.txt', '/tmp/a/b'), true)
  assert.equal(isPathInside('/tmp/a/bc', '/tmp/a/b'), false)

  const dir = makeTempDir()
  const okDir = await resolveExistingDirectory(dir)
  assertStrictJsonValue(okDir, 'resolveExistingDirectory:ok')
  assert.equal(okDir.ok, true)
  const badDir = await resolveExistingDirectory('/nonexistent-file-explorer-dir-xyz')
  assertStrictJsonValue(badDir, 'resolveExistingDirectory:err')
  assert.equal(badDir.ok, false)
})

test('matchLocalWorkspace: 最深匹配本地工作区且忽略远程工作区', () => {
  const workspaces = [
    { id: 'ws-outer', path: '/Users/demo/repo', hostId: 'local' },
    { id: 'ws-inner', path: '/Users/demo/repo/packages/app', hostId: null },
    { id: 'ws-ssh', path: '/Users/demo/repo/packages/app/sub', hostId: 'ssh:server1' }
  ]

  const m1 = matchLocalWorkspace('/Users/demo/repo/packages/app/sub/index.ts', workspaces)
  assert.deepEqual(m1, { workspaceId: 'ws-inner', relativePath: 'sub/index.ts' })

  const m2 = matchLocalWorkspace('/Users/demo/repo/README.md', workspaces)
  assert.deepEqual(m2, { workspaceId: 'ws-outer', relativePath: 'README.md' })

  const m3 = matchLocalWorkspace('/Users/demo/other/file.txt', workspaces)
  assert.equal(m3, null)
})

test('matchWorkspaceForHost: 按 SSH hostId 严格用 POSIX 规则最长前缀匹配且互不串扰', () => {
  const workspaces = [
    { id: 'ws-local', path: '/home/alice/proj', hostId: 'local' },
    { id: 'ws-dev-outer', path: '/home/alice/proj', hostId: 'ssh:dev' },
    { id: 'ws-dev-inner', path: '/home/alice/proj/experiments', hostId: 'ssh:dev' },
    { id: 'ws-other-ssh', path: '/home/alice/proj/experiments', hostId: 'ssh:other' }
  ]

  assert.deepEqual(matchWorkspaceForHost('/home/alice/proj/experiments/run.py', 'ssh:dev', workspaces), {
    workspaceId: 'ws-dev-inner',
    relativePath: 'run.py'
  })
  assert.deepEqual(matchWorkspaceForHost('/home/alice/proj/README.md', 'ssh:dev', workspaces), {
    workspaceId: 'ws-dev-outer',
    relativePath: 'README.md'
  })
  assert.deepEqual(matchWorkspaceForHost('/home/alice/proj/experiments/run.py', 'ssh:other', workspaces), {
    workspaceId: 'ws-other-ssh',
    relativePath: 'run.py'
  })
  assert.equal(matchWorkspaceForHost('/home/alice/proj/experiments/run.py', 'ssh:unknown', workspaces), null)
  // 前缀防误匹配：/home/alice/proj2 不属于 /home/alice/proj
  assert.equal(matchWorkspaceForHost('/home/alice/proj2/a.py', 'ssh:dev', workspaces), null)
})

test('listDirectory 与 searchInRoots: 排序、隐藏文件、排除目录与截断', async () => {
  const root = makeTempDir()
  fs.mkdirSync(path.join(root, 'src'))
  fs.mkdirSync(path.join(root, 'node_modules'))
  fs.mkdirSync(path.join(root, '.hidden-dir'))
  fs.writeFileSync(path.join(root, 'file10.txt'), 'a')
  fs.writeFileSync(path.join(root, 'file2.txt'), 'b')
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1')
  fs.writeFileSync(path.join(root, 'src', 'hello.ts'), 'export const x = 1\n')
  fs.writeFileSync(path.join(root, 'node_modules', 'hello.ts'), 'ignored')

  const resolver = new IconThemeResolver({ pluginsDir: makeTempDir() })
  const excludePatterns = parseExcludePatterns('node_modules,.git')

  const listing = await listDirectory(root, {
    variant: 'dark',
    showHidden: false,
    excludePatterns,
    iconResolver: resolver,
    workspaces: [{ id: 'ws1', path: root, hostId: 'local' }]
  })

  // 目录优先，文件按自然序排列，node_modules 与隐藏文件被过滤；且不含任何 undefined 字段
  assertStrictJsonValue(listing, 'listDirectory:default')
  assert.deepEqual(
    listing.entries.map((e) => e.name),
    ['src', 'file2.txt', 'file10.txt']
  )
  assert.equal(listing.entries[0].isDir, true)
  assert.equal(typeof listing.entries[0].expandedIconKey, 'string')
  assert.equal('expandedIconKey' in listing.entries[1], false)
  assert.equal(listing.entries[1].workspaceId, 'ws1')
  assert.equal(listing.entries[1].relativeToWorkspace, 'file2.txt')

  // 显示隐藏文件
  const withHidden = await listDirectory(root, {
    variant: 'dark',
    showHidden: true,
    excludePatterns,
    iconResolver: resolver,
    workspaces: []
  })
  assertStrictJsonValue(withHidden, 'listDirectory:hidden')
  assert.ok(withHidden.entries.some((e) => e.name === '.env'))
  assert.ok(withHidden.entries.some((e) => e.name === '.hidden-dir'))
  assert.ok(!withHidden.entries.some((e) => e.name === 'node_modules'))

  // limit 截断
  const limited = await listDirectory(root, {
    variant: 'dark',
    showHidden: false,
    excludePatterns,
    limit: 2,
    iconResolver: resolver,
    workspaces: []
  })
  assertStrictJsonValue(limited, 'listDirectory:limited')
  assert.equal(limited.entries.length, 2)
  assert.equal(limited.truncated, true)
  assert.equal(limited.totalCount, 3)

  // 不存在的目录返回明确 error 且满足严格 JSON
  const missingListing = await listDirectory(path.join(root, 'does-not-exist'), {
    variant: 'dark',
    showHidden: false,
    excludePatterns,
    iconResolver: resolver,
    workspaces: []
  })
  assertStrictJsonValue(missingListing, 'listDirectory:missing')
  assert.ok(missingListing.error)

  // 搜索跳过排除目录
  const searchRes = await searchInRoots([root], 'hello', {
    variant: 'dark',
    showHidden: false,
    excludePatterns,
    iconResolver: resolver,
    workspaces: []
  })
  assertStrictJsonValue(searchRes, 'searchInRoots')
  assert.equal(searchRes.matches.length, 1)
  assert.equal(searchRes.matches[0].relativePath, 'src/hello.ts')
})

test('createFsEntry, renameFsEntry 与 moveToTrashSafe', async () => {
  const root = makeTempDir()
  const trash = makeTempDir()
  const resolver = new IconThemeResolver({ pluginsDir: makeTempDir() })
  const opts = { variant: 'dark' as const, iconResolver: resolver, workspaces: [] }

  // 拒绝路径穿越新建
  const badCreate = await createFsEntry(root, '../escape.txt', false, opts)
  assertStrictJsonValue(badCreate, 'createFsEntry:bad')
  assert.equal(badCreate.ok, false)

  // 正常新建与重名拦截
  const created = await createFsEntry(root, '草稿 1.md', false, opts)
  assertStrictJsonValue(created, 'createFsEntry:file')
  assert.equal(created.ok, true)
  assert.ok(created.entry)
  assert.equal('expandedIconKey' in created.entry!, false)
  const createdDir = await createFsEntry(root, 'slides', true, opts)
  assertStrictJsonValue(createdDir, 'createFsEntry:dir')
  assert.equal(createdDir.ok, true)
  assert.equal(typeof createdDir.entry?.expandedIconKey, 'string')
  const dup = await createFsEntry(root, '草稿 1.md', false, opts)
  assertStrictJsonValue(dup, 'createFsEntry:dup')
  assert.equal(dup.ok, false)

  // 安全重命名
  const renamed = await renameFsEntry(created.entry!.path, '正式稿.md', opts)
  assertStrictJsonValue(renamed, 'renameFsEntry:ok')
  assert.equal(renamed.ok, true)
  assert.equal(fs.existsSync(path.join(root, '正式稿.md')), true)
  assert.equal(fs.existsSync(path.join(root, '草稿 1.md')), false)

  // 移到废纸篓（使用测试目录，确认文件被移动而非删除，且支持重名避让）
  fs.writeFileSync(path.join(trash, '正式稿.md'), 'older')
  const trashed = await moveToTrashSafe(renamed.entry!.path, {
    useFinder: false,
    fallbackTrashDir: trash
  })
  assertStrictJsonValue(trashed, 'moveToTrashSafe:ok')
  assert.equal(trashed.ok, true)
  assert.equal(fs.existsSync(renamed.entry!.path), false)
  const trashItems = fs.readdirSync(trash)
  assert.equal(trashItems.length, 2)
})

test('buildMarkdownFileLink 正确编码空格、中文与 Windows 路径', () => {
  const link = buildMarkdownFileLink('/Users/demo/我的 文档/hello world.md')
  assert.equal(
    link,
    '[hello world.md](file:///Users/demo/%E6%88%91%E7%9A%84%20%E6%96%87%E6%A1%A3/hello%20world.md)'
  )
  const winLink = buildMarkdownFileLink('C:\\Users\\demo\\my notes\\a.md')
  assert.equal(winLink, '[a.md](file:///C:/Users/demo/my%20notes/a.md)')
})

test('moveToTrashSafe: Linux (gio trash / FreeDesktop Trash) 与 Windows (PowerShell 回收站) 跨平台路径', async () => {
  const root = makeTempDir()
  const fLinux = path.join(root, 'linux.txt')
  fs.writeFileSync(fLinux, 'a', 'utf8')

  const linuxExecs: Array<{ file: string; args: string[] }> = []
  const resLinux = await moveToTrashSafe(fLinux, {
    platform: 'linux',
    execFileImpl: async (file, args) => {
      linuxExecs.push({ file, args })
      return { stdout: '', stderr: '' }
    }
  })
  assert.equal(resLinux.ok, true)
  assert.deepEqual(linuxExecs, [{ file: 'gio', args: ['trash', '--', path.resolve(fLinux)] }])

  const target = "C:\\Docs\\项目 & O'Brien [3].txt"
  const { file, args, env } = windowsTrashCommand(target, process.env)
  assert.equal(file, 'powershell.exe')
  assert.deepEqual(args.slice(0, -1), ['-NoProfile', '-NonInteractive', '-Command'])
  const script = args.at(-1)!
  assert.match(script, /\$env:ORCA_FILE_EXPLORER_TRASH_TARGET/)
  assert.match(script, /-LiteralPath \$p/)
  for (const method of ['DeleteDirectory', 'DeleteFile']) {
    assert.ok(script.includes(method + "($p, 'OnlyErrorDialogs', 'SendToRecycleBin')"))
  }
  assert.ok(!script.includes(target) && !script.includes('\n'))
  assert.equal(env.ORCA_FILE_EXPLORER_TRASH_TARGET, target)
})

test('readPreviewPayload 支持 Markdown、代码截断、SVG 净化与二进制信息', async () => {
  const root = makeTempDir()
  const resolver = new IconThemeResolver({ pluginsDir: makeTempDir() })
  const opts = { variant: 'dark' as const, iconResolver: resolver, workspaces: [] }

  const mdPath = path.join(root, 'doc.md')
  fs.writeFileSync(mdPath, '# 标题\n内容', 'utf8')
  const mdPreview = await readPreviewPayload(mdPath, opts)
  assertStrictJsonValue(mdPreview, 'preview:md')
  assert.equal(mdPreview.kind, 'markdown')
  assert.equal(mdPreview.text, '# 标题\n内容')
  assert.equal(mdPreview.truncated, false)

  const bigCodePath = path.join(root, 'big.ts')
  fs.writeFileSync(bigCodePath, 'a'.repeat(300 * 1024), 'utf8')
  const codePreview = await readPreviewPayload(bigCodePath, opts)
  assertStrictJsonValue(codePreview, 'preview:code')
  assert.equal(codePreview.kind, 'code')
  assert.equal(codePreview.truncated, true)
  assert.equal(codePreview.text?.length, 256 * 1024)

  const svgPath = path.join(root, 'logo.svg')
  fs.writeFileSync(svgPath, '<svg><script>alert(1)</script><circle r="4"/></svg>', 'utf8')
  const svgPreview = await readPreviewPayload(svgPath, opts)
  assertStrictJsonValue(svgPreview, 'preview:svg')
  assert.equal(svgPreview.kind, 'image')
  assert.ok(svgPreview.dataUri?.startsWith('data:image/svg+xml;base64,'))
  const decoded = Buffer.from(svgPreview.dataUri!.split(',')[1], 'base64').toString('utf8')
  assert.ok(!decoded.includes('<script'))

  // 无效 PDF 无法生成缩略图时，不得出现 dataUri: undefined
  const pdfPath = path.join(root, 'broken.pdf')
  fs.writeFileSync(pdfPath, 'not a real pdf', 'utf8')
  const pdfPreview = await readPreviewPayload(pdfPath, opts)
  assertStrictJsonValue(pdfPreview, 'preview:pdf')
  assert.equal(pdfPreview.kind, 'pdf')
  if (!pdfPreview.pdfThumbAvailable) {
    assert.equal('dataUri' in pdfPreview, false)
  }

  const binPath = path.join(root, 'slides.pptx')
  fs.writeFileSync(binPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]))
  const binPreview = await readPreviewPayload(binPath, opts)
  assertStrictJsonValue(binPreview, 'preview:binary')
  assert.equal(binPreview.kind, 'binary')

  const missingPreview = await readPreviewPayload(path.join(root, 'missing.txt'), opts)
  assertStrictJsonValue(missingPreview, 'preview:missing')
  assert.ok(missingPreview.error)
})

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crcBuf])
}

/** 构造真实的未压缩/高频纹理 RGB PNG 文件（确保体积 > 900 KB，用于实测 macOS sips 多档自适应压缩）。 */
function generateLargeTestPng(width: number, height: number): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rowStride = 1 + width * 3
  const raw = Buffer.alloc(rowStride * height)
  let seed = 0x12345678
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowStride
    raw[rowStart] = 0
    for (let x = 0; x < width; x++) {
      // 伪随机细密纹理叠加渐变，确保 PNG 体积大且 JPEG 高质量档也具备明显体积
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const idx = rowStart + 1 + x * 3
      raw[idx] = ((x * 7 + y * 3) ^ (seed >>> 24)) & 0xff
      raw[idx + 1] = ((x * 3 + y * 11) ^ (seed >>> 16)) & 0xff
      raw[idx + 2] = ((x * 5 + y * 5) ^ (seed >>> 8)) & 0xff
    }
  }
  const idat = zlib.deflateSync(raw, { level: 1 })
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
}

test('createScaledJpegDataUri: 多档自适应梯队在首档超限时自动降档并命中返回', async () => {
  const root = makeTempDir()
  const fakePng = path.join(root, 'big.png')
  fs.writeFileSync(fakePng, Buffer.alloc(920 * 1024, 1))

  const attempts: Array<{ maxEdge: string; quality: string }> = []
  const uri = await createScaledJpegDataUri(fakePng, {
    platform: 'darwin',
    maxBytes: MAX_INLINE_IMAGE_BYTES,
    execFileImpl: async (_file, args) => {
      const maxEdge = args[args.indexOf('-Z') + 1]
      const quality = args[args.indexOf('formatOptions') + 1]
      const outPath = args[args.indexOf('--out') + 1]
      attempts.push({ maxEdge, quality })
      // 模拟第 1 档 1600/80 输出 760 KB (> 640 KB)，第 2 档 1280/72 输出 371 KB (<= 640 KB)
      const outSize = attempts.length === 1 ? 760 * 1024 : 371 * 1024
      fs.writeFileSync(outPath, Buffer.alloc(outSize, 0xff))
      return { stdout: '', stderr: '' }
    }
  })

  assert.ok(uri && uri.startsWith('data:image/jpeg;base64,'))
  assert.deepEqual(attempts, [
    { maxEdge: String(IMAGE_SCALE_PROFILES[0].maxEdge), quality: String(IMAGE_SCALE_PROFILES[0].quality) },
    { maxEdge: String(IMAGE_SCALE_PROFILES[1].maxEdge), quality: String(IMAGE_SCALE_PROFILES[1].quality) }
  ])
  const decodedBytes = Buffer.from(uri.split(',')[1], 'base64').length
  assert.equal(decodedBytes, 371 * 1024)
})

test('远端大图复用缩略图前检查版本，源文件改变后重新传输和压缩', async () => {
  if (process.platform !== 'darwin') return
  const dir = makeTempDir()
  const file = path.join(dir, 'figure.png')
  fs.writeFileSync(file, generateLargeTestPng(800, 650))
  let bytes = 0
  const pool = new PersistentSshSessionPool({ start: () => {
    const child = spawn('python3', ['-u', '-c', REMOTE_PYTHON_SCRIPT])
    child.stdout.on('data', (chunk: Buffer) => { bytes += chunk.length })
    return child
  } })
  const options = { pool, variant: 'dark' as const, iconResolver: new IconThemeResolver(), workspaces: [] }
  const read = () => readRemotePreviewPayload('local-python', 'ssh:local-python', file, options)
  try {
    const first = await read()
    assertStrictJsonValue(first)
    assert.ok(first.scaledPreview && first.dataUri)
    assert.ok(bytes > MAX_INLINE_IMAGE_BYTES)
    bytes = 0
    const repeated = await read()
    assert.equal(repeated.dataUri, first.dataUri)
    assert.ok(bytes > 0 && bytes < 1024)
    fs.writeFileSync(file, generateLargeTestPng(650, 800))
    bytes = 0
    const updated = await read()
    assert.ok(updated.scaledPreview && updated.dataUri)
    assert.notEqual(updated.dataUri, first.dataUri)
    assert.ok(bytes > MAX_INLINE_IMAGE_BYTES)
  } finally {
    await pool.disposeAll()
  }
})

test('createScaledJpegDataUri: macOS sips 实测压缩真实 >900 KB (1816x1178) 大 PNG 至 <=640 KiB', async () => {
  if (process.platform !== 'darwin') return
  const root = makeTempDir()
  const realPngPath = path.join(root, 'plot-1816x1178.png')
  const pngBuf = generateLargeTestPng(1816, 1178)
  assert.ok(pngBuf.length > 900 * 1024, `expected test PNG > 900 KB, got ${pngBuf.length}`)
  fs.writeFileSync(realPngPath, pngBuf)

  const dataUri = await createScaledJpegDataUri(realPngPath)
  assert.ok(dataUri && dataUri.startsWith('data:image/jpeg;base64,'), 'sips 应成功产出自适应压缩 JPEG dataUri')
  const jpegBuf = Buffer.from(dataUri.split(',')[1], 'base64')
  assert.ok(jpegBuf.length > 0 && jpegBuf.length <= MAX_INLINE_IMAGE_BYTES)
  // 校验标准 JPEG SOI 魔数 0xFF 0xD8
  assert.equal(jpegBuf[0], 0xff)
  assert.equal(jpegBuf[1], 0xd8)

  // 同时端到端校验 readPreviewPayload 返回 scaledPreview: true 且严格满足 JsonValue
  const resolver = new IconThemeResolver({ pluginsDir: makeTempDir() })
  const preview = await readPreviewPayload(realPngPath, {
    variant: 'dark',
    iconResolver: resolver,
    workspaces: []
  })
  assertStrictJsonValue(preview, 'preview:largePng')
  assert.equal(preview.kind, 'image')
  assert.equal(preview.scaledPreview, true)
  assert.equal(preview.tooLarge, undefined)
  assert.ok(preview.dataUri?.startsWith('data:image/jpeg;base64,'))
})

test('renameFsEntry: 大小写重命名必须核验 dev+ino，仅同 inode 放行，异 inode 拒绝覆盖', async () => {
  const root = makeTempDir()
  const oldFile = path.join(root, 'Readme.md')
  fs.writeFileSync(oldFile, 'hello', 'utf8')
  const resolver = new IconThemeResolver({ pluginsDir: makeTempDir() })

  // 场景 A（Linux 大小写敏感 FS）：目标 Readme.md 与 readme.md 指向不同 inode -> 绝不覆盖，返回重名错误
  let renameCalledA = false
  const blocked = await renameFsEntry(oldFile, 'readme.md', {
    variant: 'dark',
    iconResolver: resolver,
    workspaces: [],
    lstatImpl: async (p) => (p.endsWith('Readme.md') ? { dev: 100n, ino: 1001n } : { dev: 100n, ino: 2002n }),
    renameImpl: async () => {
      renameCalledA = true
    }
  })
  assertStrictJsonValue(blocked, 'renameFsEntry:linuxDiffIno')
  assert.equal(blocked.ok, false)
  assert.ok(blocked.error?.includes('已存在同名项'))
  assert.equal(renameCalledA, false, '异 inode 冲突绝不能调用 rename 覆盖目标文件')

  // 场景 B（macOS APFS / 大小写不敏感 FS）：目标与源文件为同一 (dev, ino) -> 允许纯大小写改名
  let renamedPair: [string, string] | null = null
  const allowed = await renameFsEntry(oldFile, 'readme.md', {
    variant: 'dark',
    iconResolver: resolver,
    workspaces: [],
    lstatImpl: async () => ({ dev: 100n, ino: 1001n }),
    renameImpl: async (from, to) => {
      renamedPair = [from, to]
      await fs.promises.rename(from, to)
    }
  })
  assertStrictJsonValue(allowed, 'renameFsEntry:sameIno')
  assert.equal(allowed.ok, true)
  assert.deepEqual(renamedPair, [oldFile, path.join(root, 'readme.md')])
})

test('listDirectory: 支持真实 offset 分页与字节预算（<=512 KiB），无损翻页遍历全部目录项', async () => {
  const root = makeTempDir()
  const totalFiles = 55
  for (let i = 0; i < totalFiles; i++) {
    const name = `item-${String(i).padStart(3, '0')}-${'x'.repeat(60)}.txt`
    fs.writeFileSync(path.join(root, name), 'v', 'utf8')
  }
  const resolver = new IconThemeResolver({ pluginsDir: makeTempDir() })

  // 使用较紧的 maxResponseBytes 验证字节预算分页与 offset 续拉
  const seenNames: string[] = []
  let offset = 0
  let pageCount = 0
  while (true) {
    const page = await listDirectory(root, {
      variant: 'dark',
      showHidden: false,
      excludePatterns: [],
      iconResolver: resolver,
      workspaces: [],
      offset,
      limit: 400,
      maxResponseBytes: 4096
    })
    assertStrictJsonValue(page, `listDirectory:page${pageCount}`)
    assert.equal(page.totalCount, totalFiles)
    assert.equal(page.offset, offset)
    assert.ok(page.entries.length > 0, '每页至少返回 1 项确保能持续前进')
    assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= MAX_DIR_RESPONSE_BYTES)
    seenNames.push(...page.entries.map((e) => e.name))
    pageCount++
    if (!page.hasMore) {
      assert.equal(page.truncated, false)
      assert.equal(page.nextOffset, totalFiles)
      break
    }
    assert.equal(page.truncated, true)
    assert.ok((page.nextOffset ?? 0) > offset)
    offset = page.nextOffset!
  }

  assert.ok(pageCount >= 2, `期望按字节预算分成多页，实际仅 ${pageCount} 页`)
  assert.equal(seenNames.length, totalFiles)
  assert.equal(new Set(seenNames).size, totalFiles, '翻页合并不得出现重复或漏项')
})

test('normalizePosixPath 与 normalizeUserPosixInput: 保留真实 POSIX 文件名中的反斜杠与尾空格', () => {
  // 真实 POSIX 路径保留反斜杠与尾空格
  assert.equal(normalizePosixPath('/data/home/file\\with\\slash.txt'), '/data/home/file\\with\\slash.txt')
  assert.equal(normalizePosixPath('/data/home/trailing space '), '/data/home/trailing space ')
  assert.equal(normalizePosixPath('/data//home/sub/'), '/data/home/sub')

  // 用户手动输入仍支持去首尾空白、去引号与反斜杠容错
  assert.equal(normalizeUserPosixInput('  "/data\\home\\alice/"  '), '/data/home/alice')
})

test('moveToTrashSafe: Linux 回退遵循 FreeDesktop .trashinfo 规范，写入失败时绝不假装成功', async () => {
  const root = makeTempDir()
  const xdgDataHome = makeTempDir()
  const trashBase = path.join(xdgDataHome, 'Trash')
  const srcFile = path.join(root, '测试 报告#1.txt')
  fs.writeFileSync(srcFile, 'content-1', 'utf8')
  // 预置同名废纸篓文件验证重名避让与 .trashinfo 同名配对
  fs.mkdirSync(path.join(trashBase, 'files'), { recursive: true })
  fs.writeFileSync(path.join(trashBase, 'files', '测试 报告#1.txt'), 'old', 'utf8')

  const res = await moveToTrashSafe(srcFile, {
    platform: 'linux',
    env: { XDG_DATA_HOME: xdgDataHome },
    execFileImpl: async () => {
      throw new Error('gio unavailable')
    }
  })
  assertStrictJsonValue(res, 'linuxTrash:fallback')
  assert.equal(res.ok, true)
  assert.equal(fs.existsSync(srcFile), false)

  const filesDirEntries = fs.readdirSync(path.join(trashBase, 'files'))
  const infoDirEntries = fs.readdirSync(path.join(trashBase, 'info'))
  assert.equal(filesDirEntries.length, 2)
  assert.equal(infoDirEntries.length, 1)
  const infoName = infoDirEntries[0]
  assert.ok(infoName.endsWith('.trashinfo'))
  const movedName = infoName.slice(0, -'.trashinfo'.length)
  assert.ok(filesDirEntries.includes(movedName))

  const trashInfo = fs.readFileSync(path.join(trashBase, 'info', infoName), 'utf8')
  assert.ok(trashInfo.startsWith('[Trash Info]\n'))
  assert.ok(trashInfo.includes('Path='))
  assert.ok(trashInfo.includes('%20') && trashInfo.includes('%23'), '原路径应按 FreeDesktop 规范 URL 编码')
  assert.ok(/DeletionDate=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(trashInfo))

  // 若 Trash/info 不可写（被同名普通文件占用），必须返回失败且保留源文件
  const brokenXdgDataHome = makeTempDir()
  const brokenTrashBase = path.join(brokenXdgDataHome, 'Trash')
  fs.mkdirSync(brokenTrashBase, { recursive: true })
  fs.writeFileSync(path.join(brokenTrashBase, 'info'), 'not-a-dir', 'utf8')
  const srcFile2 = path.join(root, 'keep-me.txt')
  fs.writeFileSync(srcFile2, 'safe', 'utf8')
  const failRes = await moveToTrashSafe(srcFile2, {
    platform: 'linux',
    env: { XDG_DATA_HOME: brokenXdgDataHome },
    execFileImpl: async () => {
      throw new Error('gio unavailable')
    }
  })
  assertStrictJsonValue(failRes, 'linuxTrash:infoFail')
  assert.equal(failRes.ok, false)
  assert.equal(fs.existsSync(srcFile2), true, '写入 .trashinfo 失败时不得移除或丢失源文件')
})

test('readPreviewPayload: 遇到 FIFO 命名管道立即拦截并提示，绝不阻塞读取', async () => {
  if (process.platform === 'win32') return
  const root = makeTempDir()
  const fifoPath = path.join(root, 'stream.pipe')
  execFileSync('mkfifo', [fifoPath])
  const resolver = new IconThemeResolver({ pluginsDir: makeTempDir() })

  const startedAt = Date.now()
  const preview = await readPreviewPayload(fifoPath, {
    variant: 'dark',
    iconResolver: resolver,
    workspaces: []
  })
  const elapsedMs = Date.now() - startedAt
  assertStrictJsonValue(preview, 'preview:fifo')
  assert.equal(preview.kind, 'binary')
  assert.ok(preview.error?.includes('特殊文件'))
  assert.ok(elapsedMs < 2000, `FIFO 预览应立刻返回而非阻塞，耗时 ${elapsedMs}ms`)
})

test('createScaledJpegDataUri: Linux/Windows 支持可选 magick 与 ffmpeg 降级缩放，均缺失时优雅返回 null', async () => {
  const root = makeTempDir()
  const imgPath = path.join(root, 'large.png')
  fs.writeFileSync(imgPath, Buffer.alloc(900 * 1024, 1))

  // Windows: magick ENOENT -> 回退 ffmpeg 成功
  const winTools: string[] = []
  const winUri = await createScaledJpegDataUri(imgPath, {
    platform: 'win32',
    execFileImpl: async (file, args) => {
      winTools.push(file)
      if (file === 'magick') {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      }
      const outPath = args[args.length - 1]
      fs.writeFileSync(outPath, Buffer.alloc(120 * 1024, 0xff))
      return { stdout: '', stderr: '' }
    }
  })
  assert.ok(winUri?.startsWith('data:image/jpeg;base64,'))
  assert.deepEqual(winTools, ['magick', 'ffmpeg'])

  // Linux: 所有命令均不存在 -> 优雅降级返回 null
  const linuxTools: string[] = []
  const linuxNull = await createScaledJpegDataUri(imgPath, {
    platform: 'linux',
    execFileImpl: async (file) => {
      linuxTools.push(file)
      throw Object.assign(new Error('not found'), { code: 'ENOENT' })
    }
  })
  assert.equal(linuxNull, null)
  assert.deepEqual(linuxTools, ['magick', 'convert', 'ffmpeg'])
})

test('Windows 设备名称、冒号与尾随字符不能用于创建或重命名', () => {
  for (const name of ['CON.txt', 'NUL.log', 'com1.cfg', 'LPT²', 'x:y', 'end.', 'end ']) {
    assert.equal(validateEntryName(name, 'win32').ok, false, name)
  }
  assert.deepEqual(validateEntryName('console.txt', 'win32'), { ok: true, name: 'console.txt' })
  assert.equal(validateEntryName('CON.txt', 'linux').ok, true)
  assert.equal(buildMarkdownFileLink('/tmp/a[b](c).txt'), '[a\\[b\\]\\(c\\).txt](file:///tmp/a%5Bb%5D%28c%29.txt)')
})
