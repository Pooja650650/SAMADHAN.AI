import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

// ---------------------------------------------------------------------------
// Knowledge-base ingestion, against a disposable temporary database.
//
// createTemporaryDatabase establishes DATABASE_PATH, verifies the resolved
// path and registers teardown before anything below is imported. The schema
// arrives through the real migration, so these tests exercise the same
// kb_documents/kb_chunks/kb_chunks_fts a deployment would have.
//
// NO NETWORK. globalThis.fetch is replaced with a recorder that THROWS, and
// the recorder is asserted at the end: ingestion must contact nothing.
// ---------------------------------------------------------------------------

const { openDatabase } = await createTemporaryDatabase({ label: 'kbingest' })
const { db } = await openDatabase()

const outbound = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  outbound.push(String(url))
  throw new Error('BLOCKED: ingestion must make no outbound request')
}

const {
  DEFAULT_MAX_CHARS,
  INGEST_OUTCOMES,
  INGEST_SKIP_REASONS,
  MIN_CHUNK_CHARS,
  chunkText,
  containsIndianMobile,
  detectPii,
  ingestDocument,
  ingestHistoricalResolutions,
  ingestPublicText,
  normalizeText,
  sha256Hex,
} = await import('../src/data/kbIngest.js')
const { SOURCE_TYPES, TIERS, listDocumentChunks, listDocumentVersions } = await import(
  '../src/data/knowledgeBase.js'
)

const after = (await import('node:test')).after
after(() => {
  globalThis.fetch = realFetch
})

let seq = 0
const uniqueSource = (name) => `${name}-${(seq += 1)}.txt`

const LONG = (word, times) => new Array(times).fill(word).join(' ')

function insertHistory(over = {}) {
  const row = {
    grievance_id: `H-${(seq += 1)}`,
    complaint_text: 'Citizen wrote this and it must never be ingested.',
    category_id: 'C001',
    department_id: 'D001',
    broad_location_taluka: 'Haveli',
    resolution_text:
      'The ward team inspected the site, cleared the blockage and restored normal service ' +
      'within the committed timeframe. A follow up inspection was scheduled.',
    status: 'resolved',
    sensitive: 0,
    identity_hiding: 0,
    ...over,
  }
  db.prepare(
    `INSERT INTO grievance_history
       (grievance_id, complaint_text, category_id, department_id, broad_location_taluka,
        resolution_text, status, sensitive, identity_hiding, source_file, loaded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'test.csv', '2026-12-17T00:00:00.000Z')`,
  ).run(
    row.grievance_id, row.complaint_text, row.category_id, row.department_id,
    row.broad_location_taluka, row.resolution_text, row.status, row.sensitive, row.identity_hiding,
  )
  return row
}

// ===========================================================================

describe('normalizeText: deterministic and platform-independent', () => {
  it('folds line endings so the same document hashes identically', () => {
    assert.equal(normalizeText('a\r\nb'), normalizeText('a\nb'))
    assert.equal(sha256Hex(normalizeText('a\r\nb')), sha256Hex(normalizeText('a\nb')))
  })

  it('collapses tab and space runs, and trailing whitespace', () => {
    assert.equal(normalizeText('a \t  b   \nc  '), 'a b\nc')
  })

  it('reduces blank-line runs to one but keeps paragraph structure', () => {
    assert.equal(normalizeText('a\n\n\n\nb'), 'a\n\nb')
    assert.ok(normalizeText('a\n\nb').includes('\n\n'), 'paragraphs survive')
  })

  it('returns empty for non-strings and whitespace', () => {
    for (const bad of [null, undefined, 42, {}, '   \n\n  ']) {
      assert.equal(normalizeText(bad), '')
    }
  })

  it('sha256Hex is 64 lower-case hex characters and stable', () => {
    const hash = sha256Hex('hello')
    assert.match(hash, /^[0-9a-f]{64}$/)
    assert.equal(hash, sha256Hex('hello'))
    assert.notEqual(hash, sha256Hex('hellp'))
  })
})

describe('chunkText: deterministic boundaries', () => {
  it('keeps a short document whole', () => {
    assert.deepEqual(chunkText('a short note about potholes'), ['a short note about potholes'])
  })

  it('produces the same chunks every time for the same input', () => {
    const text = LONG('pothole', 1200)
    const first = chunkText(text)
    for (let i = 0; i < 5; i += 1) assert.deepEqual(chunkText(text), first)
  })

  it('never exceeds the configured size', () => {
    const chunks = chunkText(LONG('drainage', 2000), { maxChars: 200 })
    assert.ok(chunks.length > 1)
    for (const chunk of chunks) assert.ok(chunk.length <= 200, `chunk of ${chunk.length}`)
  })

  it('splits a single over-long word rather than looping forever', () => {
    const chunks = chunkText('x'.repeat(500), { maxChars: 100 })
    assert.equal(chunks.length, 5)
    assert.equal(chunks.join(''), 'x'.repeat(500))
  })

  it('loses no content when splitting on words', () => {
    const text = LONG('waterlogging', 300)
    const rejoined = chunkText(text, { maxChars: 150 }).join(' ').replace(/\n\n/g, ' ')
    assert.equal(rejoined.split(/\s+/).length, text.split(/\s+/).length)
  })

  it('an empty document yields no chunks', () => {
    assert.deepEqual(chunkText(''), [])
    assert.deepEqual(chunkText('   '), [])
  })

  it('uses the documented default size', () => {
    assert.equal(DEFAULT_MAX_CHARS, 1200)
    for (const chunk of chunkText(LONG('garbage', 1000))) {
      assert.ok(chunk.length <= DEFAULT_MAX_CHARS)
    }
  })
})

describe('detectPii: broad by design', () => {
  it('flags emails, phone numbers, long digit runs and URLs', () => {
    assert.ok(detectPii('write to ram@example.com').includes('EMAIL'))
    assert.ok(detectPii('call +91 98765 43210').includes('PHONE_INTERNATIONAL'))
    assert.ok(detectPii('ref 123456789012').length > 0)
    assert.ok(detectPii('see https://example.com/x').includes('URL'))
    assert.ok(detectPii('9876 5432 1098').includes('AADHAAR_LIKE'))
  })

  it('leaves ordinary resolution prose alone', () => {
    assert.deepEqual(detectPii('The team cleared the blockage within 2 days.'), [])
    assert.deepEqual(detectPii('Ward 12 inspection completed on 2026-01-05.'), [])
  })
})

describe('RV-1: Indian mobile numbers, however they are punctuated', () => {
  // The regression that prompted this: `98765 43210` and `98765-43210` - the
  // two commonest ways the number is written here - were matched by NOTHING.
  // DIGIT_RUN wants eight consecutive digits and saw five; PHONE_GROUPED
  // wants three groups and saw two.
  const MUST_DETECT = [
    '9876543210',
    '98765 43210',
    '98765-43210',
    '98765.43210',
    '987 654 3210',
    '(98765) 43210',
    '98765  43210',
    '98765/43210',
    '98765,43210',
    '09876543210',
    '+91 98765 43210',
    '91 98765 43210',
    'call me on 98765 43210 please',
    'confirmed with the complainant on 98765-43210 after the visit',
    'the complainant could be reached at (98765) 43210 after the visit',
  ]

  for (const text of MUST_DETECT) {
    it(`detects ${JSON.stringify(text)}`, () => {
      assert.ok(containsIndianMobile(text), 'containsIndianMobile must match')
      assert.ok(detectPii(text).length > 0, 'and detectPii must report something')
    })
  }

  it('reports it under its own name', () => {
    assert.ok(detectPii('reach me on 98765 43210').includes('INDIAN_MOBILE'))
  })

  const MUST_NOT_DETECT = [
    'The team cleared the blockage within 2 days.',
    'Ward 12 inspection completed on 2026-01-05.',
    'Resolved under section 4 of the municipal act.',
    'A total of 15 complaints were closed in ward 7.',
    'Reference 2026/114 was closed after inspection.',
    'The site was visited on 05-01-2026 by the engineer.',
    'GPS 19.0760 72.8777 was recorded for the site.',
    'Survey numbers 61 62 63 64 65 were covered.',
    'Budget head 4215-01-102-0001 was debited.',
    'Tender 2026 01 15 0007 was awarded.',
    'Meeting held 10.30 to 11.30 on 12.01.2026 in the ward office.',
    'A comma, (a bracket), and a slash / in ordinary prose.',
    '',
  ]

  for (const text of MUST_NOT_DETECT) {
    it(`leaves ${JSON.stringify(text)} alone`, () => {
      assert.equal(containsIndianMobile(text), false)
    })
  }

  it('is narrow: the first digit must be in the Indian mobile range', () => {
    // Ten digits, but a landline-style leading digit is not a mobile.
    assert.equal(containsIndianMobile('1234567890'), false)
    assert.equal(containsIndianMobile('5876543210'), false)
    assert.equal(containsIndianMobile('6876543210'), true)
  })

  it('finds the number even when an adjacent number runs into it', () => {
    // The digit run is greedy, so "ward 12 98765 43210" is twelve digits that
    // are not themselves a mobile number. The real one starts two in.
    assert.equal(containsIndianMobile('ward 12 98765 43210'), true)
    assert.equal(containsIndianMobile('case 7 98765-43210 closed'), true)
  })

  it('is narrow: the length must be exactly ten after any prefix', () => {
    assert.equal(containsIndianMobile('987654321'), false, 'nine digits')
    assert.equal(containsIndianMobile('98765 4321'), false, 'nine digits, spaced')
    assert.equal(containsIndianMobile('9876543210'), true, 'ten digits')
  })

  it('handles a non-string without throwing', () => {
    for (const bad of [null, undefined, 42, {}]) {
      assert.equal(containsIndianMobile(bad), false)
    }
  })
})

describe('Tier A: ingesting an approved public document', () => {
  it('stores the document, its chunks and its provenance', () => {
    const sourceFile = uniqueSource('policy')
    const result = ingestPublicText(db, {
      title: 'Waste collection policy',
      sourceFile,
      text: 'Household waste is collected daily in all wards. Bulk waste requires a request.',
      categoryId: 'C003',
      departmentId: 'D002',
    })

    assert.equal(result.outcome, INGEST_OUTCOMES.INGESTED)
    assert.equal(result.version, 1)
    assert.equal(result.chunksWritten, 1)
    assert.match(result.sha256, /^[0-9a-f]{64}$/)

    const doc = db.prepare('SELECT * FROM kb_documents WHERE id = ?').get(result.documentId)
    assert.equal(doc.tier, TIERS.PUBLIC)
    assert.equal(doc.source_file, sourceFile)
    assert.equal(doc.source_type, SOURCE_TYPES.TEXT)
    assert.equal(doc.category_id, 'C003')
    assert.equal(doc.department_id, 'D002')
    assert.equal(doc.chunk_count, 1)
    assert.ok(doc.ingested_at, 'provenance timestamp recorded')
  })

  it('leaves embeddings NULL and never invents a vector', () => {
    const result = ingestPublicText(db, {
      title: 'Street lighting',
      sourceFile: uniqueSource('lighting'),
      text: 'Faulty streetlights are repaired within the published timeframe for the ward.',
    })
    const [chunk] = listDocumentChunks(db, result.documentId)
    assert.equal(chunk.embedding, null)
    assert.equal(chunk.embedding_model, null)
    assert.equal(chunk.embedding_dim, null)
  })

  it('writes chunks with contiguous ordinals from zero', () => {
    const result = ingestPublicText(db, {
      title: 'Long guidance',
      sourceFile: uniqueSource('guidance'),
      text: LONG('drainage maintenance guidance', 400),
    })
    const chunks = listDocumentChunks(db, result.documentId)
    assert.ok(chunks.length > 1, 'this document must actually split')
    chunks.forEach((chunk, index) => {
      assert.equal(chunk.ordinal, index)
      assert.equal(chunk.tier, TIERS.PUBLIC)
      assert.ok(chunk.token_count > 0)
    })
  })

  it('the lexical index sees the new chunks', () => {
    const marker = 'zzqqxx'
    ingestPublicText(db, {
      title: 'Indexed document',
      sourceFile: uniqueSource('indexed'),
      text: `Ward office procedure reference ${marker} for internal use.`,
    })
    const hits = db
      .prepare('SELECT rowid FROM kb_chunks_fts WHERE kb_chunks_fts MATCH ?')
      .all(`"${marker}"`)
    assert.equal(hits.length, 1)
  })

  it('refuses an unusable tier, source type, title or source file', () => {
    const base = { title: 'T', sourceFile: 's.txt', text: 'body text here', tier: TIERS.PUBLIC }
    assert.throws(() => ingestDocument(db, { ...base, tier: 'C' }), /tier must be A or B/)
    assert.throws(
      () => ingestDocument(db, { ...base, sourceType: 'pdf' }),
      /unsupported sourceType/,
    )
    assert.throws(
      () => ingestDocument(db, { ...base, title: '', sourceType: SOURCE_TYPES.TEXT }),
      /title is required/,
    )
    assert.throws(
      () => ingestDocument(db, { ...base, sourceFile: '', sourceType: SOURCE_TYPES.TEXT }),
      /sourceFile is required/,
    )
  })

  it('reports an empty document rather than storing one', () => {
    const result = ingestPublicText(db, {
      title: 'Empty',
      sourceFile: uniqueSource('empty'),
      text: '   \n\n  ',
    })
    assert.equal(result.outcome, null)
    assert.equal(result.skipped, INGEST_SKIP_REASONS.EMPTY_TEXT)
    assert.equal(result.documentId, null)
  })

  it('requires a database handle', () => {
    assert.throws(() => ingestDocument(null, {}), /database handle is required/)
  })
})

describe('versioning: idempotent by hash, append-only on change', () => {
  it('identical bytes write nothing and report UNCHANGED', () => {
    const sourceFile = uniqueSource('stable')
    const input = { title: 'Stable', sourceFile, text: 'Unchanged guidance text for the ward.' }

    const first = ingestPublicText(db, input)
    assert.equal(first.outcome, INGEST_OUTCOMES.INGESTED)

    const second = ingestPublicText(db, input)
    assert.equal(second.outcome, INGEST_OUTCOMES.UNCHANGED)
    assert.equal(second.documentId, first.documentId)
    assert.equal(second.chunksWritten, 0)

    assert.equal(listDocumentVersions(db, sourceFile, TIERS.PUBLIC).length, 1)
  })

  it('whitespace-only differences are the same document', () => {
    const sourceFile = uniqueSource('whitespace')
    const a = ingestPublicText(db, { title: 'W', sourceFile, text: 'line one\nline two' })
    const b = ingestPublicText(db, { title: 'W', sourceFile, text: 'line one  \r\nline two   ' })
    assert.equal(b.outcome, INGEST_OUTCOMES.UNCHANGED)
    assert.equal(b.documentId, a.documentId)
  })

  it('changed bytes create a new version and keep the old one intact', () => {
    const sourceFile = uniqueSource('evolving')
    const first = ingestPublicText(db, {
      title: 'Evolving policy',
      sourceFile,
      text: 'Version one of the collection policy for all wards.',
    })
    const second = ingestPublicText(db, {
      title: 'Evolving policy',
      sourceFile,
      text: 'Version two of the collection policy, with revised timings for all wards.',
    })

    assert.equal(second.outcome, INGEST_OUTCOMES.SUPERSEDED)
    assert.equal(second.version, 2)
    assert.equal(second.supersedesDocumentId, first.documentId)

    const versions = listDocumentVersions(db, sourceFile, TIERS.PUBLIC)
    assert.equal(versions.length, 2, 'both versions are retained')

    const oldChunks = listDocumentChunks(db, first.documentId)
    assert.ok(oldChunks.length > 0, 'the old version keeps its chunks')
    assert.match(oldChunks[0].text, /Version one/, 'the old text was not rewritten')
  })

  it('the same bytes under a different source file are a separate document', () => {
    const text = 'Shared wording across two separate sources entirely.'
    const a = ingestPublicText(db, { title: 'A', sourceFile: uniqueSource('shared-a'), text })
    const b = ingestPublicText(db, { title: 'B', sourceFile: uniqueSource('shared-b'), text })
    assert.notEqual(a.documentId, b.documentId)
    assert.equal(b.outcome, INGEST_OUTCOMES.INGESTED)
  })
})

describe('Tier B: historical resolutions, officer-only', () => {
  it('ingests an eligible record and preserves department for authorization', () => {
    const row = insertHistory()
    const summary = ingestHistoricalResolutions(db, {})

    assert.ok(summary.documents >= 1)
    const doc = db
      .prepare('SELECT * FROM kb_documents WHERE source_file = ?')
      .get(`grievance_history:${row.grievance_id}`)
    assert.ok(doc, 'the record became a document')
    assert.equal(doc.tier, TIERS.OFFICER, 'historical knowledge is tier B')
    assert.equal(doc.department_id, 'D001', 'department is preserved for officer scoping')
    assert.equal(doc.category_id, 'C001')
    assert.equal(doc.source_type, SOURCE_TYPES.GRIEVANCE_HISTORY)
  })

  it('stores ONLY the resolution text, never the citizen complaint', () => {
    const row = insertHistory({
      complaint_text: 'My name is Ravi Kumar and my number is 9876543210 please call me',
    })
    ingestHistoricalResolutions(db, {})

    const doc = db
      .prepare('SELECT id FROM kb_documents WHERE source_file = ?')
      .get(`grievance_history:${row.grievance_id}`)
    const chunks = listDocumentChunks(db, doc.id)
    const stored = chunks.map((c) => c.text).join(' ')

    assert.ok(stored.includes('cleared the blockage'), 'the resolution is present')
    assert.ok(!stored.includes('Ravi Kumar'), 'the complaint text must never be ingested')
    assert.ok(!stored.includes('9876543210'))
    assert.ok(!/complaint/i.test(stored))
  })

  it('excludes every record flagged sensitive', () => {
    const row = insertHistory({ sensitive: 1 })
    ingestHistoricalResolutions(db, {})
    const doc = db
      .prepare('SELECT id FROM kb_documents WHERE source_file = ?')
      .get(`grievance_history:${row.grievance_id}`)
    assert.equal(doc, undefined, 'a sensitive record must never be loaded')
  })

  it('excludes every record flagged identity_hiding', () => {
    const row = insertHistory({ identity_hiding: 1 })
    ingestHistoricalResolutions(db, {})
    const doc = db
      .prepare('SELECT id FROM kb_documents WHERE source_file = ?')
      .get(`grievance_history:${row.grievance_id}`)
    assert.equal(doc, undefined, 'an identity-hidden record must never be loaded')
  })

  it('skips a resolution containing PII, by name, rather than redacting it', () => {
    const row = insertHistory({
      resolution_text:
        'The officer resolved the matter and confirmed with the complainant on 9876543210 ' +
        'after a site visit to the affected lane in the ward.',
    })
    const summary = ingestHistoricalResolutions(db, {})

    assert.ok(summary.skipped[INGEST_SKIP_REASONS.PII_DETECTED] >= 1)
    const doc = db
      .prepare('SELECT id FROM kb_documents WHERE source_file = ?')
      .get(`grievance_history:${row.grievance_id}`)
    assert.equal(doc, undefined, 'nothing partial was stored')
  })

  it('skips an email address in a resolution', () => {
    const row = insertHistory({
      resolution_text:
        'Resolved after correspondence with the ward engineer at engineer@example.com ' +
        'and a joint inspection of the drainage line.',
    })
    ingestHistoricalResolutions(db, {})
    assert.equal(
      db.prepare('SELECT id FROM kb_documents WHERE source_file = ?').get(
        `grievance_history:${row.grievance_id}`,
      ),
      undefined,
    )
  })

  it('skips a record with no department, since it could not be scoped', () => {
    const row = insertHistory({ department_id: null })
    const summary = ingestHistoricalResolutions(db, {})
    assert.ok(summary.skipped[INGEST_SKIP_REASONS.MISSING_DEPARTMENT] >= 1)
    assert.equal(
      db.prepare('SELECT id FROM kb_documents WHERE source_file = ?').get(
        `grievance_history:${row.grievance_id}`,
      ),
      undefined,
    )
  })

  it('skips a resolution too short to retrieve', () => {
    const row = insertHistory({ resolution_text: 'Done.' })
    const summary = ingestHistoricalResolutions(db, {})
    assert.ok(summary.skipped[INGEST_SKIP_REASONS.TOO_SHORT] >= 1)
    assert.equal(
      db.prepare('SELECT id FROM kb_documents WHERE source_file = ?').get(
        `grievance_history:${row.grievance_id}`,
      ),
      undefined,
    )
  })

  it('re-running changes nothing and counts the records as unchanged', () => {
    insertHistory()
    ingestHistoricalResolutions(db, {})
    const before = db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get().n

    const second = ingestHistoricalResolutions(db, {})
    assert.ok(second.unchanged >= 1)
    assert.equal(second.documents, 0, 'nothing new was written')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get().n, before)
  })

  it('reports every skip reason by name', () => {
    const summary = ingestHistoricalResolutions(db, {})
    for (const reason of Object.values(INGEST_SKIP_REASONS)) {
      assert.ok(reason in summary.skipped, `${reason} must be counted`)
      assert.equal(typeof summary.skipped[reason], 'number')
    }
    assert.equal(typeof summary.considered, 'number')
  })
})

describe('RV-2: a document and its chunks commit together', () => {
  /**
   * Deterministic failure injection, in pure SQL: a trigger that aborts the
   * insert of one particular chunk. No production seam is added for it.
   */
  function failOnOrdinal(ordinal) {
    db.exec(`
      CREATE TRIGGER kb_inject_failure BEFORE INSERT ON kb_chunks
      WHEN new.ordinal = ${ordinal}
      BEGIN SELECT RAISE(ABORT, 'injected chunk failure'); END
    `)
    return () => db.exec('DROP TRIGGER kb_inject_failure')
  }

  it('rolls the document back when a chunk fails', () => {
    const sourceFile = uniqueSource('atomic')
    const text = LONG('drainage maintenance guidance for the ward', 400)
    const documentsBefore = db.prepare('SELECT COUNT(*) AS n FROM kb_documents').get().n
    const chunksBefore = db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get().n

    const undo = failOnOrdinal(1)
    try {
      assert.throws(
        () => ingestPublicText(db, { title: 'Atomic', sourceFile, text }),
        /injected chunk failure/,
      )
    } finally {
      undo()
    }

    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM kb_documents').get().n,
      documentsBefore,
      'the document row must have been rolled back',
    )
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get().n,
      chunksBefore,
      'and every chunk written before the failure',
    )
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM kb_documents WHERE source_file = ?').get(sourceFile).n,
      0,
    )
  })

  it('rolls back when the DOCUMENT insert itself fails, with no partial state', () => {
    // Same technique as failOnOrdinal, aimed at the first statement in the
    // savepoint. No production seam: the failure comes from a trigger on the
    // real table, so the code under test takes exactly its production path.
    const sourceFile = uniqueSource('docinsert')
    const text = LONG('streetlight replacement guidance for the ward', 400)
    const documentsBefore = db.prepare('SELECT COUNT(*) AS n FROM kb_documents').get().n
    const chunksBefore = db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get().n

    db.exec(`
      CREATE TRIGGER kb_inject_document_failure BEFORE INSERT ON kb_documents
      WHEN new.source_file = '${sourceFile}'
      BEGIN SELECT RAISE(ABORT, 'injected document failure'); END
    `)
    try {
      assert.throws(
        () => ingestPublicText(db, { title: 'DocInsert', sourceFile, text }),
        /injected document failure/,
      )
    } finally {
      db.exec('DROP TRIGGER kb_inject_document_failure')
    }

    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kb_documents').get().n, documentsBefore)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kb_chunks').get().n, chunksBefore)
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM kb_documents WHERE source_file = ?').get(sourceFile).n,
      0,
      'nothing was left for the SHA-256 check to find on a retry',
    )

    const retry = ingestPublicText(db, { title: 'DocInsert', sourceFile, text })
    assert.equal(retry.outcome, INGEST_OUTCOMES.INGESTED)
    assert.equal(retry.version, 1)
    assert.equal(
      db.prepare('SELECT chunk_count FROM kb_documents WHERE id = ?').get(retry.documentId)
        .chunk_count,
      db.prepare('SELECT COUNT(*) AS n FROM kb_chunks WHERE document_id = ?').get(retry.documentId).n,
    )
  })

  it('a retry after a failure ingests the COMPLETE document', () => {
    // The failure mode this guards: a partial document would be found by the
    // SHA-256 check and reported UNCHANGED for ever, so the missing chunks
    // could never be written.
    const sourceFile = uniqueSource('retry')
    const text = LONG('waterlogging remediation steps for the ward office', 400)

    const undo = failOnOrdinal(1)
    try {
      assert.throws(() => ingestPublicText(db, { title: 'Retry', sourceFile, text }))
    } finally {
      undo()
    }

    const result = ingestPublicText(db, { title: 'Retry', sourceFile, text })
    assert.equal(result.outcome, INGEST_OUTCOMES.INGESTED, 'not UNCHANGED - nothing was stored')
    assert.equal(result.version, 1, 'and it is still version 1')
    assert.ok(result.chunksWritten > 1)

    const chunks = listDocumentChunks(db, result.documentId)
    assert.equal(chunks.length, result.chunksWritten)
    chunks.forEach((chunk, index) => assert.equal(chunk.ordinal, index))
  })

  it('chunk_count always equals the number of persisted chunks', () => {
    const rows = db
      .prepare(
        `SELECT d.id, d.chunk_count, COUNT(c.id) AS actual
         FROM kb_documents d LEFT JOIN kb_chunks c ON c.document_id = d.id
         GROUP BY d.id`,
      )
      .all()
    assert.ok(rows.length > 0, 'there are documents to check')
    for (const row of rows) {
      assert.equal(row.chunk_count, row.actual, `document ${row.id} disagrees with its chunks`)
    }
  })

  it('nests safely inside a transaction the caller already owns', () => {
    // A SAVEPOINT, not BEGIN: a bulk importer wrapping many documents must
    // neither hit a nested-BEGIN error nor have its transaction released here.
    db.exec('BEGIN')
    let committed = false
    try {
      const result = ingestPublicText(db, {
        title: 'Nested',
        sourceFile: uniqueSource('nested'),
        text: 'A document ingested inside a transaction the caller already opened.',
      })
      assert.equal(result.outcome, INGEST_OUTCOMES.INGESTED)
      db.exec('COMMIT')
      committed = true
    } finally {
      if (!committed) db.exec('ROLLBACK')
    }

    // The caller's transaction was still open after ingestion, and its commit
    // is what made the row durable.
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM kb_documents WHERE title = 'Nested'").get().n,
      1,
    )
  })

  it('the caller can still roll back its own transaction afterwards', () => {
    const sourceFile = uniqueSource('callerRollback')
    db.exec('BEGIN')
    ingestPublicText(db, {
      title: 'Discarded',
      sourceFile,
      text: 'This document is ingested and then discarded by the caller.',
    })
    db.exec('ROLLBACK')

    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM kb_documents WHERE source_file = ?').get(sourceFile).n,
      0,
      'releasing the savepoint must not have committed anything on its own',
    )
  })
})

describe('RV-4 / RV-5: the chunking contract is what the documentation says', () => {
  it('no chunk exceeds maxChars, and nothing is lost', () => {
    const text = LONG('sanitation', 500)
    const chunks = chunkText(text, { maxChars: 180 })
    for (const chunk of chunks) assert.ok(chunk.length <= 180)
    assert.equal(
      chunks.join(' ').replace(/\n\n/g, ' ').split(/\s+/).length,
      text.split(/\s+/).length,
      'every word survives',
    )
  })

  it('a short section between long ones is KEPT, not discarded', () => {
    // Documented behaviour: there is no minimum chunk length, and source text
    // is never dropped to make the output tidier.
    const text = ['a'.repeat(150), 'b'.repeat(10), 'c'.repeat(150)].join('\n\n')
    const chunks = chunkText(text, { maxChars: 160 })
    assert.deepEqual(chunks.map((c) => c.length), [150, 10, 150])
    assert.ok(chunks.some((c) => c.length < MIN_CHUNK_CHARS), 'short sections are retained')
    assert.ok(chunks.includes('b'.repeat(10)), 'the short section is present verbatim')
  })

  it('exposes no overlap option, and ignores one if passed', () => {
    // The claim that `overlapChars` existed was false; it is gone from the
    // documentation, and passing it must change nothing.
    const text = LONG('alpha beta gamma', 400)
    assert.deepEqual(
      chunkText(text, { maxChars: 200, overlapChars: 100 }),
      chunkText(text, { maxChars: 200 }),
    )
  })

  it('ignores an unusable maxChars rather than producing tiny chunks', () => {
    const text = LONG('roads', 400)
    for (const bad of [0, -5, 1.5, 10, '200', null]) {
      const chunks = chunkText(text, { maxChars: bad })
      for (const chunk of chunks) assert.ok(chunk.length <= DEFAULT_MAX_CHARS)
    }
  })
})

describe('RV-6: truncation is reported, never implied', () => {
  it('reports no truncation when everything eligible was considered', () => {
    const summary = ingestHistoricalResolutions(db, {})
    assert.equal(summary.truncated, false)
    assert.equal(summary.notConsidered, 0)
    assert.equal(summary.considered, summary.eligibleTotal)
  })

  it('reports truncation, with counts, when the limit excludes records', () => {
    insertHistory()
    insertHistory()
    insertHistory()

    const total = db
      .prepare(
        `SELECT COUNT(*) AS n FROM grievance_history
         WHERE COALESCE(sensitive,0)=0 AND COALESCE(identity_hiding,0)=0
           AND resolution_text IS NOT NULL AND TRIM(resolution_text) <> ''`,
      )
      .get().n
    assert.ok(total >= 3, 'arrange: there are several eligible records')

    const summary = ingestHistoricalResolutions(db, { limit: 2 })
    assert.equal(summary.limit, 2)
    assert.equal(summary.considered, 2)
    assert.equal(summary.eligibleTotal, total)
    assert.equal(summary.truncated, true)
    assert.equal(summary.notConsidered, total - 2)
  })

  it('the exact-limit case is not reported as truncated', () => {
    const total = db
      .prepare(
        `SELECT COUNT(*) AS n FROM grievance_history
         WHERE COALESCE(sensitive,0)=0 AND COALESCE(identity_hiding,0)=0
           AND resolution_text IS NOT NULL AND TRIM(resolution_text) <> ''`,
      )
      .get().n

    const summary = ingestHistoricalResolutions(db, { limit: total })
    assert.equal(summary.considered, total)
    assert.equal(summary.truncated, false, 'exactly at the limit is complete, not truncated')
    assert.equal(summary.notConsidered, 0)
  })
})

describe('tier separation', () => {
  it('Tier A and Tier B chunks are distinguishable in SQL', () => {
    const a = db.prepare('SELECT COUNT(*) AS n FROM kb_chunks WHERE tier = ?').get(TIERS.PUBLIC).n
    const b = db.prepare('SELECT COUNT(*) AS n FROM kb_chunks WHERE tier = ?').get(TIERS.OFFICER).n
    assert.ok(a > 0, 'the fixtures created public chunks')
    assert.ok(b > 0, 'and officer chunks')

    const mislabelled = db
      .prepare(
        `SELECT COUNT(*) AS n FROM kb_chunks c
         JOIN kb_documents d ON d.id = c.document_id
         WHERE c.tier <> d.tier`,
      )
      .get().n
    assert.equal(mislabelled, 0, 'a chunk never disagrees with its document about tier')
  })

  it('no Tier B chunk originates from anything but grievance history', () => {
    const rows = db
      .prepare(
        `SELECT DISTINCT d.source_type FROM kb_documents d WHERE d.tier = ?`,
      )
      .all(TIERS.OFFICER)
    assert.deepEqual(rows.map((r) => r.source_type), [SOURCE_TYPES.GRIEVANCE_HISTORY])
  })
})

describe('ingestion is entirely offline', () => {
  it('made no outbound request of any kind', () => {
    assert.deepEqual(outbound, [], `ingestion contacted: ${outbound.join(', ')}`)
  })
})
