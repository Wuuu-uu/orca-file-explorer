// Markdown 安全渲染与 XSS 过滤、代码高亮测试。
import { assert, test, beforeEach } from 'orca/testing'
import { setLocale } from './i18n.ts'
import { formatJson, highlightCode, renderMarkdownSafe, sanitizeHref, tablePreview, tablePreviewParts } from './markdown.ts'
import { parseTableSummary, previewRows, type TableSummary } from './tabular.ts'

beforeEach(() => setLocale('zh-CN'))

test('JSON、JSONL 美化与着色，保留无法解析的原文', () => {
  const text = '{"name":"<entry>","val":-1.2e-3,"ok":true,"none":null}'
  assert.equal(formatJson(text, 'json'), JSON.stringify(JSON.parse(text), null, 2))
  const html = highlightCode(text, 'jsonl')
  for (const kind of ['key', 'string', 'number', 'bool', 'punct']) assert.ok(html.includes('tok-' + kind))
  assert.ok(html.includes('&lt;entry&gt;'))
  assert.ok(html.includes('>-1.2e-3</span>'))
  assert.equal(formatJson('{"a":1}\n{"a":2}', 'jsonl'), '{\n  "a": 1\n}\n{\n  "a": 2\n}')
  assert.equal(formatJson('[invalid', 'json'), '[invalid')
})

test('日志级别、时间、路径、数字与 Python、Shell 的注释和关键字上色', () => {
  const log = highlightCode('2026-12-09 08:10:00 ERROR INFO DEBUG WARN FATAL Exception Traceback /tmp/x 42 <entry>', 'log')
  for (const kind of ['log-err', 'log-info', 'log-debug', 'log-warn', 'log-ts', 'string', 'number']) {
    assert.ok(log.includes('tok-' + kind))
  }
  assert.ok(!log.includes('<entry>'))
  for (const [lang, code] of [['python', 'if True: return "s" # note'], ['sbatch', 'if true; then echo "s"; fi # note']]) {
    const html = highlightCode(code, lang)
    for (const kind of ['keyword', 'bool', 'string', 'comment']) assert.ok(html.includes('tok-' + kind))
  }
})

test('CSV 和 TSV 保留逗号、双引号、字段换行并转义表头与数据，最多显示 500 行', () => {
  const csv = '"<header>",other\r\n"a,b","say ""hello"""\r\n"two\nlines",<entry>\r\n'
  assert.deepEqual(previewRows(csv, 'csv').rows, [['<header>', 'other'], ['a,b', 'say "hello"'], ['two\nlines', '<entry>']])
  assert.deepEqual(previewRows('a\tb\n"x\ty"\t2', 'tsv').rows, [['a','b'], ['x\ty','2']])
  const html = tablePreview(csv + 'x,y\r\n'.repeat(600), 'csv')
  assert.ok(html.includes('显示前 499 行，共 602 行'))
  assert.equal((html.match(/<tr>/g) ?? []).length, 500)
  assert.ok(html.includes('&lt;header&gt;') && html.includes('&lt;entry&gt;'))
  assert.ok(!html.includes('<entry>') && !html.includes('<header>'))
  assert.deepEqual(previewRows('a,b\n1,2\n"unfinished', 'csv', true).rows, [['a','b'], ['1','2']])
})

test('表头与数据使用相同的数值列样式，空白单元格不改变类型', () => {
  const csv = 'step,reward,success_rate,loss,tokens,label,unused\n' +
    '0,+1.25,90%,-2.1e-3,"1,024",3,\n' +
    '10,,87.5%,.25,"2,048",pending,\n'
  const html = tablePreview(csv, 'csv')
  assert.ok(html.includes('<div class="preview-banner">2 行</div>'))
  for (const field of ['step', 'reward', 'success_rate', 'loss', 'tokens']) {
    assert.ok(html.includes(`<th class="numeric">${field}</th>`))
  }
  for (const value of ['0', '+1.25', '90%', '-2.1e-3', '1,024', '']) {
    assert.ok(html.includes(`<td class="numeric">${value}</td>`))
  }
  assert.ok(html.includes('<th>label</th><th>unused</th>'))
  assert.ok(html.includes('<td>3</td><td></td>'))
  assert.deepEqual(previewRows('a\tb\tc\n12,34\t0001\t+\n', 'tsv').summary.numericColumns, [1])
})

test('超过显示行数时仍检查后续数据的列类型', () => {
  const text = 'id,value\n' + '1,42\n'.repeat(500) + '2,unknown'
  const html = tablePreview(text, 'csv')
  assert.ok(html.includes('<th class="numeric">id</th><th>value</th>'))
  assert.ok(html.includes('显示前 499 行，共 501 行'))
})

test('renderMarkdownSafe: 彻底拦截 script/onerror/javascript:/data: XSS 注入', () => {
  const xssPayload = [
    '# 正常标题',
    '<script>alert("xss")</script>',
    '<img src=x onerror=alert(1)>',
    '[点我](javascript:alert(1))',
    '[绕过](java\tscript:alert(2))',
    '[数据](data:text/html,<script>alert(3)</script>)',
    '[安全链接](https://example.com/a?x=1&y=2)'
  ].join('\n\n')

  const html = renderMarkdownSafe(xssPayload)
  assert.ok(!html.includes('<script>'))
  assert.ok(!html.includes('<img'))
  assert.ok(!html.toLowerCase().includes('javascript:'))
  assert.ok(!html.toLowerCase().includes('data:text/html'))
  assert.ok(html.includes('&lt;script&gt;'))
  assert.ok(html.includes('href="https://example.com/a?x=1&amp;y=2"'))
})

test('sanitizeHref 协议白名单校验', () => {
  assert.equal(sanitizeHref('https://orca.app/docs'), 'https://orca.app/docs')
  assert.equal(sanitizeHref('mailto:test@example.com'), 'mailto:test@example.com')
  assert.equal(sanitizeHref('./local.md'), './local.md')
  assert.equal(sanitizeHref('#section-1'), '#section-1')
  assert.equal(sanitizeHref('javascript:alert(1)'), null)
  assert.equal(sanitizeHref('vbscript:msgbox(1)'), null)
  assert.equal(sanitizeHref('data:image/svg+xml,<svg/>'), null)
})

test('renderMarkdownSafe: 支持表格、代码块、列表与引用', () => {
  const md = [
    '> 引用内容',
    '',
    '- [x] 完成项',
    '- [ ] 待办项',
    '',
    '| 名称 | 说明 |',
    '| --- | --- |',
    '| **A** | `code` |',
    '',
    '```ts',
    'const msg = "<div>hi</div>"',
    '```'
  ].join('\n')

  const html = renderMarkdownSafe(md)
  assert.ok(html.includes('<blockquote>'))
  assert.ok(html.includes('☑'))
  assert.ok(html.includes('☐'))
  assert.ok(html.includes('<table>'))
  assert.ok(html.includes('<strong>A</strong>'))
  assert.ok(html.includes('<code>code</code>'))
  assert.ok(html.includes('<pre class="md-pre">'))
  assert.ok(html.includes('&lt;div&gt;hi&lt;/div&gt;'))
})

test('highlightCode: 单趟扫描不会产生未转义 HTML 标签', () => {
  const out = highlightCode('const html = "<script>1</script>" // 注释 <tag>', 'typescript')
  assert.ok(!out.includes('<script>'))
  assert.ok(!out.includes('<tag>'))
  assert.ok(out.includes('tok-keyword'))
  assert.ok(out.includes('tok-string'))
  assert.ok(out.includes('tok-comment'))
})

test('renderMarkdownSafe: 支持四反引号及以上与波浪线围栏嵌套代码块且绝不死循环', () => {
  const md = [
    '````markdown',
    '外层四反引号围栏开始',
    '```ts',
    'const nested = 42',
    '```',
    '外层结束前文本',
    '````',
    '',
    '~~~~python',
    '~~~',
    'print("inside 4-tilde fence")',
    '~~~~',
    '',
    '~~~~~',
    '未闭合的五波浪线围栏也必须正常结束'
  ].join('\n')

  const html = renderMarkdownSafe(md)
  assert.ok(html.includes('外层四反引号围栏开始'))
  assert.ok(html.includes('const nested = 42'))
  assert.ok(html.includes('外层结束前文本'))
  assert.ok(html.includes('print(&quot;inside 4-tilde fence&quot;)') || html.includes('inside 4-tilde fence'))
  assert.ok(html.includes('未闭合的五波浪线围栏也必须正常结束'))
  // 应解析出 3 个 <pre class="md-pre"> 块，而非被内部三反引号提前截断或陷入死循环
  const preMatches = html.match(/<pre class="md-pre">/g) ?? []
  assert.equal(preMatches.length, 3)

  // 反引号 info string 包含反引号（CommonMark 非法围栏）及各种畸形围栏行必须严格前进、绝不冻结
  const tricky = [
    '````bad`info',
    '`````',
    '```',
    '~~~~',
    '普通段落结尾'
  ].join('\n')
  const trickyHtml = renderMarkdownSafe(tricky)
  assert.ok(trickyHtml.includes('普通段落结尾'))
})

test('表格摘要拒绝无效计数与列编号，渲染改用本地解析结果', () => {
  const valid = { dataRows: 3, shownDataRows: 1, numericCols: [0] }
  assert.deepEqual(parseTableSummary(valid), { dataRows: 3, numericColumns: [0] })
  for (const invalid of [{ dataRows: '<count>' }, { dataRows: -1 }, { shownDataRows: 1.5 },
    { numericCols: [Number.MAX_SAFE_INTEGER + 1] }, { numericColumns: [null] }, { numericCols: '0' }]) {
    const value = { ...valid, ...invalid }
    assert.equal(parseTableSummary(value), undefined)
    assert.equal(tablePreviewParts('name\nabc', 'csv', false, value as unknown as TableSummary).label, '1 行')
  }
  const summary = { dataRows: 60, numericColumns: [], partial: true }
  assert.match(tablePreviewParts('name\nabc\n', 'csv', true, summary).label, /至少读到 60 行/)
})

test('引用深度限制为 16 层，链接和纯文本 URL 内的下划线保留', () => {
  const html = renderMarkdownSafe('> '.repeat(20) + 'note')
  assert.equal(html.match(/<blockquote>/g)?.length, 16)
  assert.ok(html.includes('note'))
  const url = 'https://example.org/__docs__/guide'
  const links = renderMarkdownSafe('[__Guide__](' + url + ') ' + url + ' __正文__')
  assert.ok(links.includes('href="' + url + '"'))
  assert.ok(links.includes('</a> ' + url + ' <strong>正文</strong>'))
  const labeledUrl = renderMarkdownSafe('**[' + url + '](' + url + ')**')
  assert.ok(labeledUrl.includes('>' + url + '</a></strong>'))
})
