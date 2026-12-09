// Material Icon Theme 解析器与按需 SVG 批量加载测试。
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import {
  BUILTIN_FILE_KEY,
  BUILTIN_FOLDER_KEY,
  BUILTIN_FOLDER_OPEN_KEY,
  IconThemeResolver,
  getDefaultOrcaPluginsDirs,
  sanitizeSvgToDataUri
} from './icon-theme.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-file-explorer-test-icon-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function createMockIconPlugin(pluginsRoot: string): void {
  const hash = 'abc123'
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
      'package.json': 'icons/nodejs.svg',
      'pnpm-lock.yaml': 'icons/pnpm.svg',
      'readme.md': 'icons/readme.svg'
    },
    fileExtensions: {
      ts: 'icons/typescript.svg',
      'd.ts': 'icons/typescript-def.svg',
      'tar.gz': 'icons/zip.svg',
      gz: 'icons/gz.svg'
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
    fileNames: {
      ...darkTheme.fileNames,
      'pnpm-lock.yaml': 'icons/pnpm_light.svg'
    }
  }

  fs.writeFileSync(path.join(iconsDir, 'theme.json'), JSON.stringify(darkTheme), 'utf8')
  fs.writeFileSync(path.join(iconsDir, 'theme-light.json'), JSON.stringify(lightTheme), 'utf8')

  const sampleSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>'
  for (const name of [
    'file.svg',
    'folder.svg',
    'folder-open.svg',
    'nodejs.svg',
    'pnpm.svg',
    'pnpm_light.svg',
    'typescript.svg',
    'typescript-def.svg',
    'folder-src.svg',
    'folder-src-open.svg'
  ]) {
    fs.writeFileSync(path.join(iconsDir, name), sampleSvg, 'utf8')
  }
}

test('IconThemeResolver: 深浅色主题、文件名精确匹配、最长多段后缀与文件夹状态匹配', () => {
  const pluginsRoot = makeTempDir()
  createMockIconPlugin(pluginsRoot)

  const resolver = new IconThemeResolver({ pluginsDir: pluginsRoot, preferredPlugin: 'auto' })
  const meta = resolver.getMeta()
  assert.equal(meta.available, true)
  assert.equal(meta.pluginId, 'stablyai.orca-material-icons')

  // 文件名精确匹配（大小写不敏感）
  assert.equal(resolver.resolveFileIconKey('package.json', 'dark'), 'icons/nodejs.svg')
  assert.equal(resolver.resolveFileIconKey('README.MD', 'dark'), 'icons/readme.svg')

  // 深色与浅色 variant 切换
  assert.equal(resolver.resolveFileIconKey('pnpm-lock.yaml', 'dark'), 'icons/pnpm.svg')
  assert.equal(resolver.resolveFileIconKey('pnpm-lock.yaml', 'light'), 'icons/pnpm_light.svg')

  // 最长多段后缀匹配优先
  assert.equal(resolver.resolveFileIconKey('types.d.ts', 'dark'), 'icons/typescript-def.svg')
  assert.equal(resolver.resolveFileIconKey('index.ts', 'dark'), 'icons/typescript.svg')
  assert.equal(resolver.resolveFileIconKey('backup.tar.gz', 'dark'), 'icons/zip.svg')
  assert.equal(resolver.resolveFileIconKey('data.gz', 'dark'), 'icons/gz.svg')
  assert.equal(resolver.resolveFileIconKey('unknown.xyz', 'dark'), 'icons/file.svg')

  // 文件夹折叠与展开态匹配
  assert.equal(resolver.resolveFolderIconKey('src', false, 'dark'), 'icons/folder-src.svg')
  assert.equal(resolver.resolveFolderIconKey('src', true, 'dark'), 'icons/folder-src-open.svg')
  assert.equal(resolver.resolveFolderIconKey('other', false, 'dark'), 'icons/folder.svg')
  assert.equal(resolver.resolveFolderIconKey('other', true, 'dark'), 'icons/folder-open.svg')

  // 按需批量读取 SVG & 路径穿越防护
  const batch = resolver.loadIconsBatch(
    ['icons/nodejs.svg', '../orca-plugin.json', '../../etc/passwd'],
    'dark'
  )
  assert.ok(batch['icons/nodejs.svg'].startsWith('data:image/svg+xml;base64,'))
  assert.ok(batch['../orca-plugin.json'].startsWith('data:image/svg+xml;base64,'))
  // 确认穿越键返回的是降级 SVG 而非文件内容
  const decoded = Buffer.from(batch['../orca-plugin.json'].split(',')[1], 'base64').toString('utf8')
  assert.ok(decoded.startsWith('<svg'))
  assert.ok(!decoded.includes('orca-material-icons'))
})

test('IconThemeResolver: 未找到图标主题插件时优雅降级到内置 SVG', () => {
  const emptyPlugins = makeTempDir()
  const resolver = new IconThemeResolver({ pluginsDir: emptyPlugins })
  assert.equal(resolver.getMeta().available, false)
  assert.equal(resolver.resolveFileIconKey('index.ts', 'dark'), BUILTIN_FILE_KEY)
  assert.equal(resolver.resolveFolderIconKey('src', false, 'dark'), BUILTIN_FOLDER_KEY)
  assert.equal(resolver.resolveFolderIconKey('src', true, 'dark'), BUILTIN_FOLDER_OPEN_KEY)

  const batch = resolver.loadIconsBatch([BUILTIN_FILE_KEY, BUILTIN_FOLDER_KEY], 'dark')
  assert.ok(batch[BUILTIN_FILE_KEY].startsWith('data:image/svg+xml;base64,'))
  assert.ok(batch[BUILTIN_FOLDER_KEY].startsWith('data:image/svg+xml;base64,'))
})

test('sanitizeSvgToDataUri: 清除 script 标签和内联事件处理器', () => {
  const malicious = '<svg onload="alert(1)"><script>alert(2)</script><path d="M0 0h10"/></svg>'
  const uri = sanitizeSvgToDataUri(malicious)
  const decoded = Buffer.from(uri.split(',')[1], 'base64').toString('utf8')
  assert.ok(!decoded.includes('<script'))
  assert.ok(!decoded.includes('onload'))
  assert.ok(decoded.includes('<path d="M0 0h10"/>'))
})

test('IconThemeResolver: 兼容本机真实安装的 Material Icon Theme（若已安装）', () => {
  const realPluginsDir = path.join(os.homedir(), 'Library', 'Application Support', 'orca', 'plugins')
  const materialDir = path.join(realPluginsDir, 'stablyai.orca-material-icons')
  if (!fs.existsSync(materialDir)) return

  const resolver = new IconThemeResolver({ pluginsDir: realPluginsDir, preferredPlugin: 'auto' })
  assert.equal(resolver.getMeta().available, true)
  assert.equal(resolver.getMeta().pluginId, 'stablyai.orca-material-icons')
  assert.equal(resolver.resolveFileIconKey('package.json', 'dark'), 'icons/nodejs.svg')
  assert.equal(resolver.resolveFileIconKey('pnpm-lock.yaml', 'dark'), 'icons/pnpm.svg')
  assert.equal(resolver.resolveFileIconKey('pnpm-lock.yaml', 'light'), 'icons/pnpm_light.svg')
  assert.equal(resolver.resolveFolderIconKey('src', false, 'dark'), 'icons/folder-src.svg')
  assert.equal(resolver.resolveFolderIconKey('src', true, 'dark'), 'icons/folder-src-open.svg')
})

test('getDefaultOrcaPluginsDirs: 按 macOS / Windows / Linux 正确探测插件目录', () => {
  const macDirs = getDefaultOrcaPluginsDirs({
    platform: 'darwin',
    homeDir: '/Users/alice',
    env: {}
  })
  assert.deepEqual(macDirs, ['/Users/alice/Library/Application Support/orca/plugins'])

  const winDirs = getDefaultOrcaPluginsDirs({
    platform: 'win32',
    homeDir: 'C:\\Users\\alice',
    env: {
      APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local'
    }
  })
  assert.deepEqual(winDirs, [
    'C:\\Users\\alice\\AppData\\Roaming\\orca\\plugins',
    'C:\\Users\\alice\\AppData\\Local\\orca\\plugins'
  ])

  const linuxDirs = getDefaultOrcaPluginsDirs({
    platform: 'linux',
    homeDir: '/home/alice',
    env: { XDG_CONFIG_HOME: '/home/alice/.xdg-config' }
  })
  assert.deepEqual(linuxDirs, [
    '/home/alice/.xdg-config/orca/plugins',
    '/home/alice/.config/orca/plugins',
    '/home/alice/.local/share/orca/plugins'
  ])
})

test('主题 JSON 和 SVG 的真实路径在主题内，超大文件使用内置图标', () => {
  const root = makeTempDir()
  const outside = makeTempDir()
  fs.writeFileSync(path.join(root, 'orca-plugin.json'), JSON.stringify({ contributes: { iconThemes: [{ id: 'dark', path: 'theme.json' }] } }))
  const theme = JSON.stringify({ icons: { file: 'image.svg' } })
  fs.writeFileSync(path.join(outside, 'theme.json'), theme)
  fs.symlinkSync(path.join(outside, 'theme.json'), path.join(root, 'theme.json'))
  const resolver = new IconThemeResolver({ pluginsDir: root, preferredPlugin: root })
  assert.equal(resolver.getMeta().available, false)
  fs.unlinkSync(path.join(root, 'theme.json'))
  fs.writeFileSync(path.join(root, 'theme.json'), theme)
  fs.writeFileSync(path.join(outside, 'image.svg'), '<svg><title>outside</title></svg>')
  fs.symlinkSync(path.join(outside, 'image.svg'), path.join(root, 'image.svg'))
  fs.writeFileSync(path.join(root, 'large.svg'), ' '.repeat(256 * 1024 + 1))
  assert.ok(resolver.reload().available)
  const icons = resolver.loadIconsBatch([BUILTIN_FILE_KEY, 'image.svg', 'large.svg'], 'dark')
  assert.equal(icons['image.svg'], icons[BUILTIN_FILE_KEY])
  assert.equal(icons['large.svg'], icons[BUILTIN_FILE_KEY])
})
