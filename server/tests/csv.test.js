import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { CsvParseError, parseCsv, readCsvFile, stripBom } from '../src/data/csv.js'

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const HISTORY_CSV = path.join(PROJECT_ROOT, 'mock_grievance_history.csv')
const DEPARTMENTS_CSV = path.join(PROJECT_ROOT, 'department_directory.csv')

// Written as an escape sequence so the source file itself stays pure ASCII.
const BOM = '\uFEFF'

describe('csv: byte-order mark', () => {
  it('strips a leading BOM from text', () => {
    assert.equal(stripBom(`${BOM}category_id`), 'category_id')
  })

  it('leaves text without a BOM untouched', () => {
    assert.equal(stripBom('category_id'), 'category_id')
  })

  it('produces clean column names when the file starts with a BOM', () => {
    const { rows, columns } = parseCsv(`${BOM}category_id,category\nC001,Roads\n`)
    assert.deepEqual(columns, ['category_id', 'category'])
    assert.equal(rows[0].category_id, 'C001')
    // The hazard this guards against: the key would otherwise be "category_id".
    assert.ok(!Object.keys(rows[0]).some((key) => key.charCodeAt(0) === 0xfeff))
  })

  it('reads the real official CSV with its BOM intact on disk', () => {
    const { rows, columns } = readCsvFile(DEPARTMENTS_CSV)
    assert.equal(columns[0], 'department_id')
    assert.equal(rows[0].department_id, 'D001')
  })
})

describe('csv: quoting and line endings', () => {
  it('keeps commas that are inside a quoted field', () => {
    const { rows } = parseCsv('id,scope\nD001,"Road maintenance, potholes, street infrastructure"\n')
    assert.equal(rows[0].scope, 'Road maintenance, potholes, street infrastructure')
  })

  it('parses the real department_directory quoted service_scope correctly', () => {
    const { rows } = readCsvFile(DEPARTMENTS_CSV)
    const d001 = rows.find((row) => row.department_id === 'D001')
    assert.equal(d001.service_scope, 'Road maintenance, potholes, street infrastructure')
    assert.equal(d001.department_name, 'Public Works Department')
  })

  it('unescapes doubled quotes inside a quoted field', () => {
    const { rows } = parseCsv('id,note\nC001,"He said ""fix the road"" twice"\n')
    assert.equal(rows[0].note, 'He said "fix the road" twice')
  })

  it('handles CRLF line endings', () => {
    const { rows } = parseCsv('id,name\r\nC001,Roads\r\nC002,Water\r\n')
    assert.equal(rows.length, 2)
    assert.equal(rows[1].name, 'Water')
  })

  it('handles bare LF line endings', () => {
    const { rows } = parseCsv('id,name\nC001,Roads\nC002,Water\n')
    assert.equal(rows.length, 2)
    assert.equal(rows[1].name, 'Water')
  })

  it('ignores a trailing newline rather than emitting a blank row', () => {
    const { rows } = parseCsv('id,name\nC001,Roads\n\n')
    assert.equal(rows.length, 1)
  })
})

describe('csv: values', () => {
  it('converts empty fields to null, not empty string', () => {
    const { rows } = parseCsv('id,resolution_date\nGRV-1,\n')
    assert.equal(rows[0].resolution_date, null)
  })

  it('converts whitespace-only fields to null', () => {
    const { rows } = parseCsv('id,resolution_text\nGRV-1,"   "\n')
    assert.equal(rows[0].resolution_text, null)
  })

  it('represents the real unresolved history rows with null, not empty string', () => {
    const { rows } = readCsvFile(HISTORY_CSV)
    const unresolved = rows.filter((row) => row.status === 'In Progress')
    assert.ok(unresolved.length > 0)
    assert.equal(unresolved[0].resolution_date, null)
    assert.equal(rows.filter((row) => row.resolution_date === null).length, 304)
  })
})

describe('csv: columns', () => {
  it('accepts a file that has extra columns beyond those required', () => {
    const { rows, extraColumns } = parseCsv('id,name,notes\nC001,Roads,extra\n', {
      requiredColumns: ['id', 'name'],
    })
    assert.deepEqual(extraColumns, ['notes'])
    assert.equal(rows[0].notes, 'extra', 'extra columns must be preserved, never dropped')
  })

  it('preserves the undocumented data_origin column in the real history file', () => {
    const { columns, rows } = readCsvFile(HISTORY_CSV)
    assert.ok(columns.includes('data_origin'))
    assert.equal(rows[0].data_origin, 'SYNTHETIC_DEMO')
  })

  it('throws when a required column is missing', () => {
    assert.throws(
      () => parseCsv('id,name\nC001,Roads\n', { requiredColumns: ['id', 'sla_days'] }),
      (error) => error instanceof CsvParseError && /missing required column\(s\): sla_days/.test(error.message),
    )
  })

  it('throws on duplicate column names instead of silently overwriting', () => {
    assert.throws(
      () => parseCsv('id,name,id\nC001,Roads,C002\n'),
      (error) => error instanceof CsvParseError && /duplicate column/.test(error.message),
    )
  })
})

describe('csv: malformed input', () => {
  it('throws on a ragged row rather than shifting fields', () => {
    assert.throws(
      () => parseCsv('id,name,sla\nC001,Roads\n'),
      (error) => error instanceof CsvParseError,
    )
  })

  it('throws on an empty file', () => {
    assert.throws(() => parseCsv(''), (error) => error instanceof CsvParseError && /empty/.test(error.message))
  })

  it('throws when a header is present but there are no data rows', () => {
    assert.throws(
      () => parseCsv('id,name\n'),
      (error) => error instanceof CsvParseError && /no data rows/.test(error.message),
    )
  })

  it('names the offending file when the path does not exist', () => {
    assert.throws(
      () => readCsvFile(path.join(PROJECT_ROOT, 'does-not-exist.csv')),
      (error) => error instanceof CsvParseError && /does-not-exist\.csv/.test(error.message),
    )
  })
})

describe('csv: performance', () => {
  // Guards against a pathological regression, not a benchmark. The threshold is
  // deliberately loose because the test runner executes files in parallel, so a
  // busy machine inflates the measurement (~35ms alone, ~210ms under load).
  it('parses the 800-row history file well within a second', () => {
    const started = process.hrtime.bigint()
    const { rows } = readCsvFile(HISTORY_CSV)
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000
    assert.equal(rows.length, 800)
    assert.ok(elapsedMs < 1000, `parsing took ${elapsedMs.toFixed(1)}ms, expected < 1000ms`)
  })
})
