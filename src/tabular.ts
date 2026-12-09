export interface TableSummary {
  dataRows: number
  numericColumns: number[]
  partial?: boolean
}

export function parseTableSummary(input: unknown): TableSummary | undefined {
  if (!input || typeof input !== 'object') return
  const row = input as Record<string, unknown>
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  const columns = (value: unknown): value is number[] => Array.isArray(value) && value.every(count)
  if (!count(row.dataRows) || ('shownDataRows' in row && !count(row.shownDataRows)) ||
      ('numericCols' in row && !columns(row.numericCols)) || ('numericColumns' in row && !columns(row.numericColumns))) return
  const numericColumns = row.numericColumns ?? row.numericCols
  if (!columns(numericColumns)) return
  return { dataRows: row.dataRows, numericColumns, ...(row.partial === true && { partial: true }) }
}

// 逗号只能出现在三位分组中。
export const numericCell = /^[+-]?(?:(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?(?:\s*%)?$/

export function tableParser(language: string, onRow?: (row: string[]) => void) {
  const delimiter = language === 'tsv' ? '\t' : ','
  // 普通文字整段读取，分隔符、引号和换行逐个处理。
  const tokens = language === 'tsv' ? /[^"\t\r\n]+|[\s\S]/g : /[^",\r\n]+|[\s\S]/g
  let field = ''
  let row: string[] = []
  let state: 'plain' | 'quoted' | 'closingQuote' = 'plain'
  let atStart = true
  let afterCR = false
  let records = 0
  const columnTypes = new Map<number, boolean>()

  function finishRow() {
    row.push(field)
    if (records > 0) {
      row.forEach((cell, column) => {
        if (columnTypes.get(column) === false) return
        const value = cell.trim()
        if (value) columnTypes.set(column, numericCell.test(value))
      })
    }
    records++
    onRow?.(row)
    row = []
    field = ''
    state = 'plain'
  }

  function write(text: string) {
    if (!text) return
    if (atStart && text.startsWith('\uFEFF')) text = text.slice(1)
    atStart = false
    for (const [token] of text.matchAll(tokens)) {
      if (afterCR) {
        afterCR = false
        if (token === '\n') continue
      }
      if (state === 'quoted') {
        if (token === '"') state = 'closingQuote'
        else field += token
        continue
      }
      if (token === delimiter) {
        row.push(field)
        field = ''
        state = 'plain'
      } else if (token === '\r' || token === '\n') {
        finishRow()
        afterCR = token === '\r'
      } else if (token === '"' && state === 'closingQuote') {
        field += '"'
        state = 'quoted'
      } else if (token === '"' && field === '') {
        state = 'quoted'
      } else {
        // 宽松读取带有不配对引号的普通文字，保留原有引号。
        if (state === 'closingQuote') field = '"' + field + '"'
        field += token
        state = 'plain'
      }
    }
  }

  function end(text = '') {
    write(text)
    if (state !== 'quoted' && (row.length || field || state === 'closingQuote')) finishRow()
  }

  function summary(): TableSummary {
    const numericColumns = [...columnTypes].filter(([, numeric]) => numeric).map(([column]) => column)
    return { dataRows: Math.max(0, records - 1), numericColumns }
  }
  return { parser: { write, end }, summary }
}

export function previewRows(text: string, language: string, truncated = false) {
  const rows: string[][] = []
  const { parser, summary } = tableParser(language, row => {
    if (rows.length < 500) rows.push(row)
  })
  // 字节预览可能在引号字段中间结束，仅返回已经读完整的记录。
  if (truncated) parser.write(text)
  else parser.end(text)
  return { rows, summary: summary() }
}
