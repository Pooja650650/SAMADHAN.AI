import { readFileSync } from 'node:fs'
import { parse } from 'csv-parse/sync'

// ---------------------------------------------------------------------------
// CSV reading for the official HackFusion datasets.
//
// The official files are UTF-8 *with a BOM* and contain quoted fields with
// embedded commas (see department_directory.csv `service_scope`). Node's
// fs.readFileSync(path, 'utf8') does NOT strip a BOM, so a naive reader ends up
// with a first column literally named "category_id" and every lookup for
// `category_id` silently returns undefined. Both hazards are handled here so no
// caller has to think about them.
//
// Parsing is delegated to csv-parse (RFC 4180). This module only adds the
// project's conventions: BOM stripping, empty-string -> null, required-column
// checks, and errors that name the offending file.
// ---------------------------------------------------------------------------

export class CsvParseError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'CsvParseError'
    this.details = details
  }
}

/** Removes a leading UTF-8 byte-order mark if one is present. */
export function stripBom(text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Parses CSV text into plain objects keyed by column name.
 *
 * - Handles BOM, CRLF and LF line endings, quoted commas and escaped quotes.
 * - Empty fields become `null` (not `''`) so callers can test for absence.
 * - Extra columns beyond `requiredColumns` are preserved, never dropped: the
 *   official files carry columns the PDF does not document (`data_origin`,
 *   `is_real_contact`) and judging data may add more.
 * - A row with the wrong number of fields is an error, never a silent shift.
 *
 * @returns {{ rows: object[], columns: string[], extraColumns: string[] }}
 */
export function parseCsv(text, { requiredColumns = [], source = '<memory>' } = {}) {
  if (typeof text !== 'string') {
    throw new CsvParseError(`${source}: expected CSV text, received ${typeof text}`, { source })
  }

  const body = stripBom(text)
  if (body.trim() === '') {
    throw new CsvParseError(`${source}: file is empty`, { source })
  }

  // Captured from the header callback. The parsed rows cannot be used to detect
  // duplicate headers, because csv-parse collapses same-named columns into one
  // object key before we ever see them.
  let headerNames = []

  let rows
  try {
    rows = parse(body, {
      bom: true,
      // Header names are cleaned here too, in case a BOM survives upstream.
      columns: (header) => {
        headerNames = header.map((name) => stripBom(String(name)).trim())
        return headerNames
      },
      skip_empty_lines: true,
      trim: true,
      relax_column_count: false,
    })
  } catch (error) {
    throw new CsvParseError(`${source}: ${error.message}`, { source, cause: error })
  }

  const duplicates = headerNames.filter((name, index) => headerNames.indexOf(name) !== index)
  if (duplicates.length > 0) {
    throw new CsvParseError(
      `${source}: duplicate column name(s): ${[...new Set(duplicates)].join(', ')}`,
      { source, duplicates },
    )
  }

  if (rows.length === 0) {
    throw new CsvParseError(`${source}: header present but no data rows`, { source })
  }

  const columns = headerNames

  const missing = requiredColumns.filter((name) => !columns.includes(name))
  if (missing.length > 0) {
    throw new CsvParseError(
      `${source}: missing required column(s): ${missing.join(', ')}`,
      { source, missing, columns },
    )
  }

  // Empty strings carry no meaning in these datasets (304 of 800 history rows
  // have no resolution_date). Normalising to null keeps downstream checks simple.
  const normalised = rows.map((row) => {
    const out = {}
    for (const [key, value] of Object.entries(row)) {
      out[key] = typeof value === 'string' && value.trim() === '' ? null : value
    }
    return out
  })

  return {
    rows: normalised,
    columns,
    extraColumns: columns.filter((name) => !requiredColumns.includes(name)),
  }
}

/** Reads and parses a CSV file from disk. Errors name the file path. */
export function readCsvFile(filePath, options = {}) {
  let text
  try {
    text = readFileSync(filePath, 'utf8')
  } catch (error) {
    throw new CsvParseError(`Cannot read CSV file: ${filePath} (${error.code ?? error.message})`, {
      source: filePath,
      cause: error,
    })
  }
  return parseCsv(text, { ...options, source: options.source ?? filePath })
}
