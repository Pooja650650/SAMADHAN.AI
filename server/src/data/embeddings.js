// ---------------------------------------------------------------------------
// Vector arithmetic and storage encoding. PURE.
//
// This module imports NOTHING - no database, no config, no node builtin - and
// makes no network request. Every function is a total function of its
// arguments, which is what makes the whole of it testable without a fixture
// and safe to call from anywhere.
//
// STORAGE FORMAT
//   Float32, little-endian, no header. A d-dimensional vector is exactly
//   4*d bytes, so a 768-dimension embedding is 3072 bytes and the dimension is
//   recoverable from the length alone. The dimension is ALSO stored in its own
//   column, and decode requires the caller to state what it expects, because a
//   silently mis-sized vector produces a plausible wrong number rather than an
//   error - the worst failure mode available here.
//
// WHY FLOAT32 AND NOT FLOAT64
//   Half the bytes for a difference far below the noise floor of any embedding
//   model. Cosine similarity between two float32 vectors agrees with the
//   float64 computation to ~1e-7, while the models themselves are not
//   reproducible to better than ~1e-3 between runs.
//
// WHAT IS REJECTED, AND WHY NOTHING IS COERCED
//   A NaN propagates through a dot product and makes every comparison false
//   without raising anything. An Infinity makes a norm infinite and every
//   similarity zero. A zero vector has no direction, so cosine is undefined -
//   returning 0 for it would claim "orthogonal", which is a statement the data
//   does not support. All three are refused by name instead of being repaired,
//   because a repaired vector is a wrong answer that looks like a right one.
// ---------------------------------------------------------------------------

export class EmbeddingError extends Error {
  constructor(message) {
    super(message)
    this.name = 'EmbeddingError'
  }
}

const BYTES_PER_FLOAT = 4

/** Smallest norm treated as non-zero. Below this, direction is meaningless. */
export const MIN_NORM = 1e-12

/**
 * Validate a dimension argument.
 * @returns {number}
 */
function requireDimension(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new EmbeddingError(`${label} must be a positive integer; received ${String(value)}`)
  }
  return value
}

/**
 * A Float32Array of validated finite numbers.
 *
 * Accepts a Float32Array (copied, never aliased) or an ordinary array of
 * numbers. Anything else, or any non-finite element, is refused.
 */
export function toVector(values, label = 'vector') {
  if (values instanceof Float32Array) {
    for (let i = 0; i < values.length; i += 1) {
      if (!Number.isFinite(values[i])) {
        throw new EmbeddingError(`${label}[${i}] is not finite`)
      }
    }
    if (values.length === 0) throw new EmbeddingError(`${label} must not be empty`)
    return Float32Array.from(values)
  }

  if (!Array.isArray(values)) {
    throw new EmbeddingError(`${label} must be a Float32Array or an array of numbers`)
  }
  if (values.length === 0) throw new EmbeddingError(`${label} must not be empty`)

  const out = new Float32Array(values.length)
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new EmbeddingError(`${label}[${i}] must be a finite number; received ${String(value)}`)
    }
    out[i] = value
  }
  return out
}

/**
 * Encode a vector for storage in a BLOB column.
 *
 * @param {Float32Array|number[]} values
 * @returns {Uint8Array} exactly 4 * length bytes
 */
export function encodeVector(values) {
  const vector = toVector(values, 'vector')
  // A fresh buffer, so the result never aliases a caller's memory and cannot
  // be mutated behind the database's back.
  return new Uint8Array(vector.buffer.slice(0), 0, vector.length * BYTES_PER_FLOAT)
}

/**
 * Decode a stored BLOB back into a vector.
 *
 * `expectedDimension` is REQUIRED. A blob of the wrong size is a corrupted or
 * mismatched row, and guessing its dimension from its length would silently
 * accept a vector from a different model.
 *
 * @param {Uint8Array|ArrayBuffer|{buffer: ArrayBuffer}} blob
 * @param {number} expectedDimension
 * @returns {Float32Array}
 */
export function decodeVector(blob, expectedDimension) {
  const dimension = requireDimension(expectedDimension, 'expectedDimension')

  let bytes
  if (blob instanceof Uint8Array) {
    bytes = blob
  } else if (blob instanceof ArrayBuffer) {
    bytes = new Uint8Array(blob)
  } else if (ArrayBuffer.isView(blob)) {
    bytes = new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength)
  } else {
    throw new EmbeddingError('blob must be a Uint8Array, ArrayBuffer or typed-array view')
  }

  const expectedBytes = dimension * BYTES_PER_FLOAT
  if (bytes.byteLength !== expectedBytes) {
    throw new EmbeddingError(
      `blob is ${bytes.byteLength} bytes; a ${dimension}-dimension vector is ${expectedBytes}`,
    )
  }

  // Copied rather than viewed: a view would share the database buffer, and
  // byteOffset need not be 4-aligned, which Float32Array requires.
  const copy = new Uint8Array(expectedBytes)
  copy.set(bytes)
  const vector = new Float32Array(copy.buffer)

  for (let i = 0; i < vector.length; i += 1) {
    if (!Number.isFinite(vector[i])) {
      throw new EmbeddingError(`decoded vector[${i}] is not finite; the blob is malformed`)
    }
  }
  return vector
}

/** Euclidean norm. Throws on a non-finite element. */
export function norm(values) {
  const vector = toVector(values, 'vector')
  let total = 0
  for (let i = 0; i < vector.length; i += 1) total += vector[i] * vector[i]
  return Math.sqrt(total)
}

/**
 * Cosine similarity, in [-1, 1].
 *
 * Refuses a dimension mismatch and refuses a zero-norm vector: cosine is
 * undefined without a direction, and returning 0 would assert orthogonality
 * that was never measured.
 */
export function cosineSimilarity(a, b) {
  const left = toVector(a, 'vectorA')
  const right = toVector(b, 'vectorB')

  if (left.length !== right.length) {
    throw new EmbeddingError(
      `dimension mismatch: vectorA has ${left.length}, vectorB has ${right.length}`,
    )
  }

  let dot = 0
  let leftSquared = 0
  let rightSquared = 0
  for (let i = 0; i < left.length; i += 1) {
    dot += left[i] * right[i]
    leftSquared += left[i] * left[i]
    rightSquared += right[i] * right[i]
  }

  // Compared as SQUARED norms against the squared floor, so the guard needs no
  // square root of its own.
  const floorSquared = MIN_NORM * MIN_NORM
  if (leftSquared < floorSquared || rightSquared < floorSquared) {
    throw new EmbeddingError('cosine similarity is undefined for a zero-norm vector')
  }

  // ONE square root, of the PRODUCT - not the product of two square roots.
  //
  // sqrt(a) * sqrt(b) rounds twice and then multiplies, which leaves an
  // identical pair a ulp short of 1: cosineSimilarity(v, v) returned
  // 0.9999999999999998, so a caller testing `>= 1` would be told that a vector
  // is not identical to itself. sqrt(a * b) rounds once, and for a === b it is
  // sqrt(a*a) === a exactly, so the identical case is exactly 1.
  const value = dot / Math.sqrt(leftSquared * rightSquared)
  // Floating point can push an identical pair a hair past 1.
  if (value > 1) return 1
  if (value < -1) return -1
  return value
}

/**
 * Reciprocal Rank Fusion over several ranked lists.
 *
 * score(id) = sum over lists of 1 / (k + rank), rank being 1-based.
 *
 * WHY RRF RATHER THAN SCORE BLENDING. BM25 relevance and cosine similarity are
 * not on the same scale and not even on the same KIND of scale - one is
 * unbounded and corpus-dependent, the other bounded and corpus-independent.
 * Any weighted sum of the two needs a normalisation constant nobody can
 * justify. RRF reads only the ORDER, so it needs no such constant.
 *
 * DETERMINISM. Ties are broken by, in order: higher score, then lower best
 * rank, then the id compared as a string. Two runs over the same input produce
 * the same sequence, which is what makes the result testable at all.
 *
 * Duplicate ids WITHIN one list are scored once, at their best (lowest) rank;
 * counting them twice would let one list inflate a result by repeating it.
 *
 * @param {Array<Array<{id: string|number}|string|number>>} rankedLists
 * @param {object} [options]
 * @param {number} [options.k=60] rank damping; larger flattens the curve
 * @param {number} [options.limit] cap on returned rows
 * @returns {Array<{id: string|number, score: number, bestRank: number, lists: number}>}
 */
export function rrfFuse(rankedLists, options = {}) {
  if (!Array.isArray(rankedLists)) {
    throw new EmbeddingError('rankedLists must be an array of ranked lists')
  }

  const k = options.k === undefined ? 60 : options.k
  if (!Number.isFinite(k) || k <= 0) {
    throw new EmbeddingError(`k must be a positive finite number; received ${String(k)}`)
  }
  if (options.limit !== undefined) requireDimension(options.limit, 'limit')

  /** @type {Map<string, {id: unknown, score: number, bestRank: number, lists: number}>} */
  const fused = new Map()

  for (const list of rankedLists) {
    if (!Array.isArray(list)) {
      throw new EmbeddingError('each ranked list must be an array')
    }

    // Best rank per id WITHIN this list, so a repeated id contributes once.
    const bestInList = new Map()
    for (let position = 0; position < list.length; position += 1) {
      const entry = list[position]
      const id =
        entry !== null && typeof entry === 'object' && 'id' in entry ? entry.id : entry
      if (typeof id !== 'string' && typeof id !== 'number') {
        throw new EmbeddingError(
          `ranked entry at position ${position} has no usable id; received ${String(id)}`,
        )
      }
      const key = String(id)
      const rank = position + 1
      const existing = bestInList.get(key)
      if (existing === undefined || rank < existing.rank) bestInList.set(key, { id, rank })
    }

    for (const [key, { id, rank }] of bestInList) {
      const current = fused.get(key)
      const contribution = 1 / (k + rank)
      if (current === undefined) {
        fused.set(key, { id, score: contribution, bestRank: rank, lists: 1 })
      } else {
        current.score += contribution
        current.lists += 1
        if (rank < current.bestRank) current.bestRank = rank
      }
    }
  }

  const rows = [...fused.values()]
  rows.sort(
    (left, right) =>
      right.score - left.score ||
      left.bestRank - right.bestRank ||
      (String(left.id) < String(right.id) ? -1 : String(left.id) > String(right.id) ? 1 : 0),
  )

  return options.limit === undefined ? rows : rows.slice(0, options.limit)
}
