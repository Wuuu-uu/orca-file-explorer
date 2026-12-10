import { assert, afterEach, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { languageSetting, messages, resolveLocale, setLocale, t, type MessageKey } from './i18n.ts'
import { formatRemoteFsError, formatSshError, validateSshAlias } from './remote-ssh.ts'
import { windowsFolderDialogCommand } from './quicklook.ts'
import { tablePreview } from './markdown.ts'
import activate, { deactivate } from './worker.ts'
import { assertStrictJsonValue } from './test-helpers.ts'

afterEach(() => setLocale('en'))

test('Auto recognizes Chinese locale variants and uses the first available system locale', () => {
  for (const locale of ['zh-CN', 'ZH_hans_CN.UTF-8', 'zh-TW', ' zh ']) {
    assert.equal(resolveLocale('auto', locale, 'en-US'), 'zh-CN')
  }
  assert.equal(resolveLocale('auto', 'en-GB', 'zh-CN'), 'en')
  assert.equal(resolveLocale('auto', undefined, '', 'zh_CN.UTF-8'), 'zh-CN')
  assert.equal(resolveLocale('auto', 'ja-JP'), 'en')
  assert.equal(resolveLocale('auto'), 'en')
})

test('Explicit language overrides the panel and worker environment', () => {
  assert.equal(resolveLocale('en', 'zh-CN'), 'en')
  assert.equal(resolveLocale('zh-CN', 'en-US'), 'zh-CN')
  for (const value of ['auto', 'en', 'zh-CN'] as const) assert.equal(languageSetting(value), value)
  for (const value of [undefined, null, false, '', 'fr']) assert.equal(languageSetting(value), 'auto')
})

test('Both dictionaries contain a translation and matching placeholders for every message', () => {
  const keys = Object.keys(messages.en).sort() as MessageKey[]
  assert.deepEqual(Object.keys(messages['zh-CN']).sort(), keys)
  for (const key of keys) {
    const en = messages.en[key], zh = messages['zh-CN'][key]
    assert.ok(en.trim() && zh.trim(), key)
    assert.deepEqual(en.match(/\{\d+\}/g)?.sort() ?? [], zh.match(/\{\d+\}/g)?.sort() ?? [], key)
    assert.equal(/\p{Script=Han}/u.test(en), false, key)
  }
})

test('Changing language updates retry prompts, native dialogs and table previews', () => {
  const alias = 'dev-box'
  setLocale('en')
  assert.equal(t('reconnecting', alias, 'Ctrl+S'), 'Reconnecting to dev-box over SSH. Wait a few seconds, then press Ctrl+S again.')
  assert.equal(formatRemoteFsError('EACCES', 'file'), 'Your SSH account does not have permission to read this file.')
  assert.match(formatSshError(alias, { killed: true }), /timed out/)
  const englishPicker = windowsFolderDialogCommand()
  assert.equal(englishPicker.env.ORCA_FILE_EXPLORER_PICKER_PROMPT, 'Choose a local folder to add')
  assert.match(tablePreview('a,b\n1,2', 'csv'), />1 row</)
  setLocale('zh-CN')
  assert.equal(t('reconnecting', alias, 'Ctrl+S'), '正在重新连接远端 SSH（dev-box），请稍等几秒后再次按 Ctrl+S 保存。')
  assert.equal(formatRemoteFsError('EACCES', 'file'), '当前 SSH 账号没有读取该文件的权限。')
  assert.match(formatSshError(alias, { killed: true }), /超时/)
  const chinesePicker = windowsFolderDialogCommand()
  assert.equal(chinesePicker.env.ORCA_FILE_EXPLORER_PICKER_PROMPT, '选择要挂载的本地文件夹')
  assert.deepEqual(chinesePicker.args, englishPicker.args)
  assert.match(tablePreview('a,b\n1,2', 'csv'), />1 行</)
  setLocale('en')
  assert.deepEqual(validateSshAlias('-invalid'), { ok: false, error: 'An SSH host name cannot start with a dash.' })
})

test('完整表格仅显示数据行数，被截断的表格显示已读行数与文件总数', () => {
  const text = 'step\n' + '1\n'.repeat(200)
  const total = { dataRows: 5000, numericColumns: [0] }
  setLocale('en')
  for (const input of ['', 'step\n']) assert.match(tablePreview(input, 'csv'), />0 rows</)
  assert.match(tablePreview(text, 'csv'), />200 rows</)
  assert.match(tablePreview(text + '"partial', 'csv', true, total), />Showing 200 of 5,000 rows</)
  setLocale('zh-CN')
  assert.match(tablePreview(text, 'csv'), />200 行</)
  assert.match(tablePreview(text + '"partial', 'csv', true, total), />显示前 200 行，共 5,000 行</)
})

test('Names in messages retain punctuation, replacement characters and literal braces', () => {
  const name = "notes $& {0} '示例'.md"
  setLocale('en')
  assert.equal(t('added', name), 'Added “' + name + '”')
  setLocale('zh-CN')
  assert.equal(t('added', name), '已添加「' + name + '」')
})

test('Orca settings changes reach the panel and worker before a panel has opened', async () => {
  let settings!: OrcaWorkerApi['settings']
  const worker = await mountWorker({
    default(api) {
      settings = api.settings
      activate(api)
    },
    deactivate
  })
  try {
    await settings.set('tempProjectGraceMinutes', 37)
    const changed = await worker.request('explorer.settings.get', {})
    assert.equal(changed.settings.tempProjectGraceMinutes, 37)
    const latest = worker.posts.filter(post => post.event === 'explorer.settings.changed').at(-1)
    assertStrictJsonValue(latest?.payload)
    assert.deepEqual(latest?.payload, changed)
    for (const value of [-1, 1441, 1.5, '30']) {
      await settings.set('tempProjectGraceMinutes', value)
      const current = await worker.request('explorer.settings.get', {})
      assert.equal(current.settings.tempProjectGraceMinutes, 15)
      assertStrictJsonValue(current)
    }
    for (const [language, message] of [['zh-CN', '名称不能为空'], ['en', 'Enter a name.']] as const) {
      await settings.set('language', language)
      const response = await worker.request('explorer.fs.create', {
        parentDir: '.', name: '', isDir: false, variant: 'dark'
      })
      assert.equal(response.error, message)
      const event = worker.posts.filter(post => post.event === 'explorer.settings.changed').at(-1)
      assertStrictJsonValue(event?.payload)
      const payload = event?.payload as { settings: { language: string; locale: string } }
      assert.equal(payload.settings.language, language)
      assert.equal(payload.settings.locale, language)
    }
  } finally {
    await worker.deactivate()
  }
})
