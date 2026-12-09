// csv-parse 5.6.0 的浏览器 ESM 发行包；面板和 Worker 使用相同的解析器。
export class Parser {
  constructor(options: { delimiter: string; bom: boolean; relax_column_count: boolean; relax_quotes: boolean; skip_records_with_error: boolean })
  on(event: 'data', listener: (row: string[]) => void): this
  write(text: string): boolean
  end(text?: string): void
}
