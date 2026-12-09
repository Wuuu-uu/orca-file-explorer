import { t, tableRowLabel } from './i18n.ts'
import { parseTableSummary, previewRows, type TableSummary } from './tabular.ts'

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 校验链接 URL 是否属于安全协议白名单，拦截 javascript:/data:/vbscript: 等 XSS 向量。 */
export function sanitizeHref(rawUrl: string): string | null {
  const cleaned = rawUrl.trim().replace(/[\u0000-\u0020\u007f]+/g, '')
  if (!cleaned) return null
  const lower = cleaned.toLowerCase()
  if (lower.startsWith('#')) return cleaned
  if (lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('mailto:')) {
    return cleaned
  }
  // 不含冒号的相对路径允许（例如 ./docs/a.md）
  const colonIdx = lower.indexOf(':')
  const slashIdx = lower.indexOf('/')
  if (colonIdx === -1 || (slashIdx !== -1 && slashIdx < colonIdx)) {
    return cleaned
  }
  return null
}

export function formatJson(text: string, language: string): string {
  try {
    const format = (value: string) => JSON.stringify(JSON.parse(value), null, 2)
    return language === 'jsonl' ? text.split(/\r?\n/).filter(line => line.trim()).map(format).join('\n') : format(text)
  } catch {
    return text
  }
}

export function tablePreviewParts(text: string, language: string, truncated = false, fullSummary?: TableSummary) {
  const { rows, summary } = previewRows(text, language, truncated)
  const checked = parseTableSummary(fullSummary)
  const { dataRows, numericColumns } = checked ?? summary
  const numeric = new Set(numericColumns)
  const rowHtml = (row: string[], tag: 'td' | 'th') =>
    '<tr>' + row.map((cell, index) => {
      const attributes = numeric.has(index) ? ' class="numeric"' : ''
      return `<${tag}${attributes}>${escapeHtml(cell)}</${tag}>`
    }).join('') + '</tr>'
  const [header, ...body] = rows
  const table = header ? '<table class="data-table"><thead>' + rowHtml(header, 'th') +
    '</thead><tbody>' + body.map(row => rowHtml(row, 'td')).join('') + '</tbody></table>' : ''
  const label = checked?.partial || (truncated && !checked)
    ? t('tableLowerBound', body.length, dataRows)
    : tableRowLabel(body.length, dataRows)
  return { label, table }
}

export function tablePreview(text: string, language: string, truncated = false, fullSummary?: TableSummary): string {
  const { label, table } = tablePreviewParts(text, language, truncated, fullSummary)
  return '<div class="preview-banner">' + escapeHtml(label) + '</div>' + table
}

function token(kind: string, raw: string): string {
  return raw.split('\n').map(line => line ? '<span class="tok-' + kind + '">' + escapeHtml(line) + '</span>' : '').join('\n')
}

function highlightLog(text: string): string {
  const pattern = /\b\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?|\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?|\b(?:ERROR|FATAL|\w*Exception|Traceback|WARN(?:ING)?|INFO|DEBUG)\b|(?:[A-Za-z]:[\\/]|\/)[^\s"',;<>]+|\b\d+(?:\.\d+)?\b/gi
  let end = 0
  let html = ''
  for (const match of text.matchAll(pattern)) {
    const value = match[0]
    const kind = /^\d{4}-|^\d{2}:/.test(value) ? 'log-ts' : /^warn/i.test(value) ? 'log-warn'
      : /^(info|debug)$/i.test(value) ? 'log-' + value.toLowerCase() : /exception$|^(error|fatal|traceback)$/i.test(value) ? 'log-err'
      : /^\d/.test(value) ? 'number' : 'string'
    html += escapeHtml(text.slice(end, match.index)) + token(kind, value)
    end = match.index! + value.length
  }
  return html + escapeHtml(text.slice(end))
}

const KEYWORDS_BY_FAMILY: Record<string, Set<string>> = {
  js: new Set([
    'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do', 'switch',
    'case', 'default', 'break', 'continue', 'try', 'catch', 'finally', 'throw', 'new', 'class',
    'extends', 'implements', 'interface', 'type', 'enum', 'import', 'export', 'from', 'as',
    'async', 'await', 'typeof', 'instanceof', 'in', 'of', 'void', 'true', 'false', 'null',
    'undefined', 'this', 'super', 'readonly', 'private', 'public', 'protected', 'static'
  ]),
  py: new Set([
    'def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'break', 'continue',
    'import', 'from', 'as', 'try', 'except', 'finally', 'raise', 'with', 'pass', 'yield',
    'lambda', 'async', 'await', 'and', 'or', 'not', 'in', 'is', 'True', 'False', 'None', 'self'
  ]),
  c: new Set([
    'int', 'long', 'short', 'char', 'float', 'double', 'void', 'bool', 'struct', 'enum', 'union',
    'typedef', 'const', 'static', 'extern', 'return', 'if', 'else', 'for', 'while', 'do',
    'switch', 'case', 'default', 'break', 'continue', 'sizeof', 'namespace', 'class', 'public',
    'private', 'protected', 'template', 'typename', 'auto', 'nullptr', 'true', 'false', 'include',
    'fn', 'let', 'mut', 'pub', 'impl', 'trait', 'match', 'use', 'mod', 'func', 'package', 'defer',
    'select', 'chan', 'go', 'map', 'range'
  ]),
  sql: new Set([
    'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE',
    'DROP', 'ALTER', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'ON', 'GROUP', 'BY', 'ORDER', 'LIMIT',
    'AS', 'AND', 'OR', 'NOT', 'NULL', 'IN', 'IS', 'DISTINCT', 'VALUES'
  ]),
  sh: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'case', 'esac',
    'function', 'local', 'export', 'return', 'exit', 'echo', 'set', 'unset'
  ])
}

function pickKeywordSet(language: string): { keywords: Set<string>; hashComment: boolean; slashComment: boolean; sqlComment: boolean } {
  const lang = language.toLowerCase()
  if (['ts', 'tsx', 'typescript', 'js', 'jsx', 'javascript', 'mjs', 'cjs'].includes(lang)) {
    return { keywords: KEYWORDS_BY_FAMILY.js, hashComment: false, slashComment: true, sqlComment: false }
  }
  if (['py', 'python'].includes(lang)) {
    return { keywords: KEYWORDS_BY_FAMILY.py, hashComment: true, slashComment: false, sqlComment: false }
  }
  if (['sh', 'bash', 'sbatch', 'shell', 'zsh', 'yaml', 'yml', 'toml', 'ini'].includes(lang)) {
    return { keywords: KEYWORDS_BY_FAMILY.sh, hashComment: true, slashComment: false, sqlComment: false }
  }
  if (lang === 'sql') {
    return { keywords: KEYWORDS_BY_FAMILY.sql, hashComment: false, slashComment: false, sqlComment: true }
  }
  if (['c', 'cpp', 'h', 'hpp', 'go', 'rust', 'rs', 'java', 'kotlin', 'swift', 'css'].includes(lang)) {
    return { keywords: KEYWORDS_BY_FAMILY.c, hashComment: false, slashComment: true, sqlComment: false }
  }
  return { keywords: new Set<string>(), hashComment: false, slashComment: true, sqlComment: false }
}

/** 单趟词法着色，始终对所有源码片段执行 escapeHtml，绝无二次替换污染或 XSS。 */
export function highlightCode(code: string, language = 'text'): string {
  const lang = language.toLowerCase()
  if (lang === 'log' || lang === 'out' || lang === 'err') return highlightLog(code)
  if (!code) return ''
  if (lang === 'text' || lang === 'csv' || lang === 'tsv' || lang === 'plain') {
    return escapeHtml(code)
  }

  const { keywords, hashComment, slashComment, sqlComment } = pickKeywordSet(lang)
  const out: string[] = []
  const n = code.length
  let i = 0

  while (i < n) {
    const ch = code[i]
    const next = i + 1 < n ? code[i + 1] : ''

    if ((lang === 'html' || lang === 'xml') && code.startsWith('<!--', i)) {
      const end = code.indexOf('-->', i + 4)
      const j = end < 0 ? n : end + 3
      out.push(token('comment', code.slice(i, j)))
      i = j
      continue
    }

    // 行注释 //
    if (slashComment && ch === '/' && next === '/') {
      const end = code.indexOf('\n', i)
      const slice = end === -1 ? code.slice(i) : code.slice(i, end)
      out.push(token('comment', slice))
      i += slice.length
      continue
    }

    // 块注释 /* ... */
    if (slashComment && ch === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2)
      const slice = end === -1 ? code.slice(i) : code.slice(i, end + 2)
      out.push(token('comment', slice))
      i += slice.length
      continue
    }

    // 行注释 # 或 --
    if ((lang === 'tex' && ch === '%') || (hashComment && ch === '#') || (sqlComment && ch === '-' && next === '-')) {
      const end = code.indexOf('\n', i)
      const slice = end === -1 ? code.slice(i) : code.slice(i, end)
      out.push(token('comment', slice))
      i += slice.length
      continue
    }

    // 字符串字面量
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      let j = i + 1
      while (j < n) {
        if (code[j] === '\\') {
          j += 2
          continue
        }
        if (code[j] === quote) {
          j++
          break
        }
        if (quote !== '`' && code[j] === '\n') break
        j++
      }
      const slice = code.slice(i, j)
      // JSON key 识别
      if ((lang === 'json' || lang === 'jsonl') && quote === '"') {
        let k = j
        while (k < n && (/\s/.test(code[k]))) k++
        const cls = code[k] === ':' ? 'tok-key' : 'tok-string'
        out.push(`<span class="${cls}">${escapeHtml(slice)}</span>`)
      } else {
        out.push(token('string', slice))
      }
      i = j
      continue
    }

    if ((ch === '-' || /[0-9]/.test(ch)) && (i === 0 || !/[\w$]/.test(code[i - 1]))) {
      const number = /-?(?:0[xX][\da-fA-F]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)/y
      number.lastIndex = i
      const match = number.exec(code)
      if (match) {
        out.push(token('number', match[0]))
        i = number.lastIndex
        continue
      }
    }

    // 标识符 / 关键字
    if (/[a-zA-Z_$]/.test(ch)) {
      let j = i + 1
      while (j < n && /[a-zA-Z0-9_$]/.test(code[j])) j++
      const word = code.slice(i, j)
      let k = j
      while (code[k] === ' ' || code[k] === '\t') k++
      if (/^(true|false|null|none|nil|nullptr|undefined)$/i.test(word)) {
        out.push(token('bool', word))
      } else if (['yaml', 'yml', 'toml', 'ini', 'css'].includes(lang) && (code[k] === ':' || code[k] === '=')) {
        out.push(token('key', word))
      } else if (keywords.has(word) || (lang === 'sql' && keywords.has(word.toUpperCase())) ||
        (lang === 'tex' && code[i - 1] === '\\') ||
        (['html', 'xml'].includes(lang) && (code[i - 1] === '<' || code.slice(i - 2, i) === '</'))) {
        out.push(token('keyword', word))
      } else {
        out.push(escapeHtml(word))
      }
      i = j
      continue
    }

    out.push((lang === 'json' || lang === 'jsonl') && '{}[],:'.includes(ch) ? token('punct', ch) : escapeHtml(ch))
    i++
  }

  return out.join('')
}

function emphasis(text: string): string {
  return escapeHtml(text)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
}

function renderInlineMarkdown(raw: string): string {
  const tokens = /`([^`\n]+)`|(!?)\[([^\]]*)\]\(([^)\s]+)\)|(?:https?:\/\/|mailto:)[^\s<>]+/gi
  const literals: string[] = []
  // 单独保存代码和链接，强调标记可以包住整个链接，但不能改写网址或属性。
  const text = raw.replaceAll('\0', '\uFFFD').replace(tokens, (token, code, image, label, destination) => {
    let html: string
    if (code !== undefined) html = '<code>' + escapeHtml(code) + '</code>'
    else if (image) html = '<span class="md-img-placeholder">' + escapeHtml(t('imageLabel', label || t('untitled'))) + '</span>'
    else if (destination) {
      const href = sanitizeHref(destination)
      const content = renderInlineMarkdown(label)
      html = href ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${content}</a>` : '<span>' + content + '</span>'
    } else html = escapeHtml(token)
    const index = literals.push(html) - 1
    return '\0' + index + '\0'
  })
  return emphasis(text).replace(/\0(\d+)\0/g, (_, index) => literals[Number(index)])
}

export function buildMarkdownLink(absPath: string, name: string): string {
  const windows = /^[a-z]:[\\/]/i.test(absPath)
  const normalized = windows ? absPath.replaceAll('\\', '/') : absPath
  const encoded = normalized.split('/').map((part, i) => windows && i === 0 ? part :
    encodeURIComponent(part).replaceAll('(', '%28').replaceAll(')', '%29')).join('/')
  const label = name.replace(/[\\[\]()]/g, '\\$&')
  return `[${label}](file://${windows ? '/' : ''}${encoded})`
}

function isTableDivider(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return false
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(trimmed)
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  return trimmed.split('|').map((c) => c.trim())
}

function matchFenceOpen(line: string): { char: '`' | '~'; length: number; lang: string } | null {
  const m = line.match(/^\s*(`{3,}|~{3,})([^\r\n]*)$/)
  if (!m) return null
  const marker = m[1]
  const char = marker[0] as '`' | '~'
  const info = m[2] ?? ''
  // CommonMark 规范：反引号围栏的 info 字符串中不能包含反引号（避免把单行 ````foo```` 误判为围栏开头）
  if (char === '`' && info.includes('`')) return null
  const rawLang = info.trim().split(/\s+/)[0] ?? ''
  const lang = rawLang.replace(/[^a-zA-Z0-9_+-]/g, '') || 'text'
  return { char, length: marker.length, lang }
}

function isFenceClose(line: string, fenceChar: '`' | '~', fenceLen: number): boolean {
  const trimmed = line.trim()
  if (trimmed.length < fenceLen) return false
  for (let idx = 0; idx < trimmed.length; idx++) {
    if (trimmed[idx] !== fenceChar) return false
  }
  return true
}

/** 将 Markdown 文本安全渲染为 HTML（零外部依赖，彻底免疫 XSS，并保证每轮迭代严格推进防止死循环）。 */
export function renderMarkdownSafe(markdown: string, depth = 0): string {
  if (depth >= 16) return '<p>' + escapeHtml(markdown).replaceAll('\n', '<br />') + '</p>'
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const blocks: string[] = []
  let i = 0

  while (i < lines.length) {
    const startIdx = i
    const line = lines[i]

    // 空行
    if (!line.trim()) {
      i++
      continue
    }

    // 围栏代码块（支持 >=3 个反引号 ```` / ``` 或波浪线 ~~~，闭合需同字符且长度 >= 开头长度）
    const fence = matchFenceOpen(line)
    if (fence) {
      const codeLines: string[] = []
      i++
      while (i < lines.length && !isFenceClose(lines[i], fence.char, fence.length)) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      blocks.push(
        `<pre class="md-pre"><code class="md-code" data-lang="${escapeHtml(fence.lang)}">${highlightCode(codeLines.join('\n'), fence.lang)}</code></pre>`
      )
      continue
    }

    // 标题 # ~ ######
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/)
    if (headingMatch) {
      const level = headingMatch[1].length
      blocks.push(`<h${level}>${renderInlineMarkdown(headingMatch[2])}</h${level}>`)
      i++
      continue
    }

    // 分割线
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push('<hr />')
      i++
      continue
    }

    // 引用块
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''))
        i++
      }
      blocks.push(`<blockquote>${renderMarkdownSafe(quoteLines.join('\n'), depth + 1)}</blockquote>`)
      continue
    }

    // GFM 表格
    if (line.includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
      const headers = splitTableRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]))
        i++
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join('')}</tr></thead>`
      const tbody = rows.length
        ? `<tbody>${rows.map((r) => `<tr>${headers.map((_h, col) => `<td>${renderInlineMarkdown(r[col] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody>`
        : ''
      blocks.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`)
      continue
    }

    // 无序列表
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const content = lines[i].replace(/^\s*[-*+]\s+/, '')
        const taskMatch = content.match(/^\[( |x|X)\]\s+(.*)$/)
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === 'x'
          items.push(
            `<li class="md-task"><span class="md-check" aria-hidden="true">${checked ? '☑' : '☐'}</span>${renderInlineMarkdown(taskMatch[2])}</li>`
          )
        } else {
          items.push(`<li>${renderInlineMarkdown(content)}</li>`)
        }
        i++
      }
      blocks.push(`<ul>${items.join('')}</ul>`)
      continue
    }

    // 有序列表
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMarkdown(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`)
        i++
      }
      blocks.push(`<ol>${items.join('')}</ol>`)
      continue
    }

    // 普通段落
    const paraLines: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !matchFenceOpen(lines[i]) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i])
    ) {
      paraLines.push(lines[i])
      i++
    }
    if (paraLines.length > 0) {
      blocks.push(`<p>${paraLines.map((l) => renderInlineMarkdown(l)).join('<br />')}</p>`)
    }

    // 兜底不变量：确保主循环每轮迭代索引严格推进，彻底杜绝任何畸形输入引发死循环
    if (i <= startIdx) {
      blocks.push(`<p>${renderInlineMarkdown(lines[startIdx])}</p>`)
      i = startIdx + 1
    }
  }

  return blocks.join('\n')
}
