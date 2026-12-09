import { assert, test } from 'orca/testing'
import { previewRows, tableParser } from './tabular.ts'

test('仅剥离文件开头的 BOM，保留空行、末尾空字段和不同列数', () => {
  const csv = '\uFEFF名称,数量\r\n\r\n短行\n带空字段,2,\n内嵌\uFEFF字符,'
  assert.deepEqual(previewRows(csv, 'csv'), {
    rows: [['名称', '数量'], [''], ['短行'], ['带空字段', '2', ''], ['内嵌\uFEFF字符', '']],
    summary: { dataRows: 4, numericColumns: [1] }
  })
  for (const input of ['', '\uFEFF']) {
    assert.deepEqual(previewRows(input, 'csv'), { rows: [], summary: { dataRows: 0, numericColumns: [] } })
  }
  assert.deepEqual(previewRows('"",\r\n""', 'csv').rows, [['', ''], ['']])
})

test('逐个字符读取 TSV 时保留引号内的制表符、换行和转义引号', () => {
  const text = '\uFEFF名称\t金额\r\n"第一\t行\r\n第二""行"\t1,234\r\n"结尾"""\t"2,345"'
  const rows: string[][] = []
  const { parser, summary } = tableParser('tsv', row => rows.push(row))
  parser.write('')
  for (const char of text) parser.write(char)
  parser.end()
  assert.deepEqual(rows, [['名称', '金额'], ['第一\t行\r\n第二"行', '1,234'], ['结尾"', '2,345']])
  assert.deepEqual(summary(), { dataRows: 2, numericColumns: [1] })
})

test('在字节上限处只显示完整记录，超过 499 行后继续检查混合列', () => {
  const complete = '金额,成交\n' + '"1,234",2\n'.repeat(620) + '"5,678",待确认\r\n'
  const { rows, summary } = previewRows(complete + '"未完成\n的记录",3', 'csv', true)
  assert.equal(rows.length, 500)
  assert.deepEqual(rows[499], ['1,234', '2'])
  assert.deepEqual(summary, { dataRows: 621, numericColumns: [0] })
  for (const tail of ['前缀', '1,', '"单元格"', '"未完成\n的记录']) {
    assert.deepEqual(previewRows('标题\n' + tail, 'csv', true).rows, [['标题']])
  }
})
