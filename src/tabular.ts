import { Parser } from './vendor/csv-parse/index.js'

export interface TableSummary {
  dataRows: number
  numericColumns: number[]
}

// 本地和远端共用此数值格式。逗号只能出现在三位分组中。
export const numericCell = /^[+-]?(?:(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?(?:\s*%)?$/

export function tableParser(language: string, onRow?: (row: string[]) => void) {
  let records = 0
  const columnTypes = new Map<number, boolean>()
  const parser = new Parser({
    delimiter: language === 'tsv' ? '\t' : ',', bom: true,
    relax_column_count: true, relax_quotes: true, skip_records_with_error: true
  }).on('data', row => {
    if (records > 0) {
      row.forEach((cell, column) => {
        if (columnTypes.get(column) === false) return
        const value = cell.trim()
        if (value) columnTypes.set(column, numericCell.test(value))
      })
    }
    records++
    onRow?.(row)
  })

  function summary(): TableSummary {
    const numericColumns = [...columnTypes].filter(([, numeric]) => numeric).map(([column]) => column)
    return { dataRows: Math.max(0, records - 1), numericColumns }
  }
  return { parser, summary }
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
