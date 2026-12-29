import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

// ---------------------------------------------------------------------------
// Pure vector utilities. NO DATABASE, NO NETWORK, NO FIXTURE.
//
// data/embeddings.js imports nothing at all, so this suite needs no isolation
// helper and opens nothing. That is the point of keeping the arithmetic
// separate from the storage: it can be tested exhaustively and cheaply.
// ---------------------------------------------------------------------------

import {
  EmbeddingError,
  MIN_NORM,
  cosineSimilarity,
  decodeVector,
  encodeVector,
  norm,
  rrfFuse,
  toVector,
} from '../src/data/embeddings.js'

describe('encode/decode: exact Float32 round-trip', () => {
  it('returns the same values it was given', () => {
    const original = [0.1, -0.25, 1, 0, 1e-8, -3.5]
    const decoded = decodeVector(encodeVector(original), original.length)

    assert.equal(decoded.length, original.length)
    for (let i = 0; i < original.length; i += 1) {
      // Float32 precision: the stored value is the float32 nearest the input.
      assert.ok(
        Math.abs(decoded[i] - Math.fround(original[i])) < 1e-12,
        `element ${i}: ${decoded[i]} vs ${Math.fround(original[i])}`,
      )
    }
  })

  it('a Float32Array round-trips bit for bit', () => {
    const original = Float32Array.from([0.5, -0.5, 0.125, 2])
    const decoded = decodeVector(encodeVector(original), original.length)
    assert.deepEqual([...decoded], [...original])
  })

  it('uses exactly four bytes per dimension', () => {
    assert.equal(encodeVector(new Array(768).fill(0.1)).byteLength, 768 * 4)
    assert.equal(encodeVector([1]).byteLength, 4)
  })

  it('does not alias the caller’s memory', () => {
    const source = Float32Array.from([1, 2, 3])
    const encoded = encodeVector(source)
    source[0] = 99
    assert.deepEqual([...decodeVector(encoded, 3)], [1, 2, 3])
  })

  it('accepts an ArrayBuffer and a typed-array view', () => {
    const encoded = encodeVector([1, 2, 3])
    assert.deepEqual([...decodeVector(encoded.buffer, 3)], [1, 2, 3])
    assert.deepEqual([...decodeVector(encoded, 3)], [1, 2, 3])
  })
})

describe('encode/decode: malformed input is refused, never repaired', () => {
  it('rejects a blob of the wrong size', () => {
    const encoded = encodeVector([1, 2, 3])
    assert.throws(() => decodeVector(encoded, 4), /blob is 12 bytes/)
    assert.throws(() => decodeVector(encoded, 2), /blob is 12 bytes/)
  })

  it('rejects a blob whose length is not a multiple of four', () => {
    assert.throws(() => decodeVector(new Uint8Array(7), 2), /blob is 7 bytes/)
  })

  it('rejects a non-blob', () => {
    for (const bad of [null, undefined, 'abc', 42, {}, []]) {
      assert.throws(() => decodeVector(bad, 3), EmbeddingError)
    }
  })

  it('rejects an absent or nonsensical expected dimension', () => {
    const encoded = encodeVector([1, 2, 3])
    for (const bad of [undefined, 0, -1, 1.5, '3', null]) {
      assert.throws(() => decodeVector(encoded, bad), /expectedDimension/)
    }
  })

  it('rejects a blob carrying NaN or Infinity', () => {
    // Built deliberately, the way a corrupted row would look.
    const poisoned = new Float32Array([1, Number.NaN, 3])
    const bytes = new Uint8Array(poisoned.buffer)
    assert.throws(() => decodeVector(bytes, 3), /not finite|malformed/)

    const infinite = new Float32Array([1, Number.POSITIVE_INFINITY, 3])
    assert.throws(() => decodeVector(new Uint8Array(infinite.buffer), 3), /not finite|malformed/)
  })

  it('rejects NaN and Infinity at encode time', () => {
    // The array branch reports "must be a finite number"; the Float32Array
    // branch reports "is not finite". Both name finiteness, and both name the
    // offending index.
    assert.throws(() => encodeVector([1, Number.NaN]), /vector\[1\].*finite/)
    assert.throws(() => encodeVector([1, Number.POSITIVE_INFINITY]), /vector\[1\].*finite/)
    assert.throws(() => encodeVector(Float32Array.from([1, Number.NaN])), /vector\[1\].*not finite/)
  })

  it('rejects an empty vector and a non-numeric element', () => {
    assert.throws(() => encodeVector([]), /must not be empty/)
    assert.throws(() => encodeVector(['1', 2]), /finite number/)
    assert.throws(() => toVector('nope'), /Float32Array or an array/)
  })
})

describe('cosineSimilarity: known values', () => {
  it('identical vectors score exactly 1', () => {
    assert.equal(cosineSimilarity([1, 2, 3], [1, 2, 3]), 1)
    assert.equal(cosineSimilarity([0.3, 0.4], [0.3, 0.4]), 1)
  })

  it('orthogonal vectors score 0', () => {
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0)
    assert.equal(cosineSimilarity([0, 1, 0], [0, 0, 1]), 0)
  })

  it('opposite vectors score -1', () => {
    // Exact only where the arithmetic is exactly representable.
    assert.equal(cosineSimilarity([1, 0], [-1, 0]), -1)

    // [1,2] vs [-1,-2] involves a sqrt, so it lands a few ulps short of -1.
    // That is float arithmetic, not an error: assert the tolerance rather
    // than pretend the computation is exact.
    const value = cosineSimilarity([1, 2], [-1, -2])
    assert.ok(Math.abs(value + 1) < 1e-9, `expected about -1, got ${value}`)
    assert.ok(value >= -1, 'and it must never leave the valid range')
  })

  it('a worked example: [1,1] vs [1,0] is 1/sqrt(2)', () => {
    const value = cosineSimilarity([1, 1], [1, 0])
    assert.ok(Math.abs(value - 1 / Math.SQRT2) < 1e-6, `got ${value}`)
  })

  it('a worked example: [3,4] vs [4,3] is 24/25', () => {
    const value = cosineSimilarity([3, 4], [4, 3])
    assert.ok(Math.abs(value - 24 / 25) < 1e-6, `got ${value}`)
  })

  it('is scale-invariant and symmetric', () => {
    const a = [1, 2, 3]
    const b = [4, 5, 6]
    const scaled = [10, 20, 30]
    assert.ok(Math.abs(cosineSimilarity(a, b) - cosineSimilarity(scaled, b)) < 1e-6)
    assert.ok(Math.abs(cosineSimilarity(a, b) - cosineSimilarity(b, a)) < 1e-9)
  })

  it('never leaves [-1, 1]', () => {
    assert.ok(cosineSimilarity([1e20, 1e20], [1e20, 1e20]) <= 1)
    assert.ok(cosineSimilarity([1e20, 1e20], [-1e20, -1e20]) >= -1)
  })

  it('survives a decode round-trip', () => {
    const a = [0.11, 0.22, 0.33, 0.44]
    const decoded = decodeVector(encodeVector(a), 4)
    assert.ok(Math.abs(cosineSimilarity(a, decoded) - 1) < 1e-6)
  })
})

describe('cosineSimilarity: undefined cases are refused', () => {
  it('rejects a zero vector on either side', () => {
    assert.throws(() => cosineSimilarity([0, 0], [1, 1]), /zero-norm/)
    assert.throws(() => cosineSimilarity([1, 1], [0, 0]), /zero-norm/)
    assert.throws(() => cosineSimilarity([0, 0], [0, 0]), /zero-norm/)
  })

  it('rejects a vector whose norm is below the floor', () => {
    const tiny = [MIN_NORM / 10, 0]
    assert.throws(() => cosineSimilarity(tiny, [1, 0]), /zero-norm/)
  })

  it('rejects a dimension mismatch', () => {
    assert.throws(() => cosineSimilarity([1, 2], [1, 2, 3]), /dimension mismatch/)
    assert.throws(() => cosineSimilarity([1, 2, 3], [1, 2]), /vectorA has 3, vectorB has 2/)
  })

  it('rejects NaN and Infinity', () => {
    assert.throws(() => cosineSimilarity([1, Number.NaN], [1, 1]), EmbeddingError)
    assert.throws(() => cosineSimilarity([1, 1], [1, Number.POSITIVE_INFINITY]), EmbeddingError)
  })

  it('norm() agrees with the hand calculation', () => {
    assert.equal(norm([3, 4]), 5)
    assert.ok(Math.abs(norm([1, 1]) - Math.SQRT2) < 1e-6)
  })
})

describe('rrfFuse: deterministic fusion', () => {
  const ids = (rows) => rows.map((row) => row.id)

  it('ranks an item appearing high in both lists first', () => {
    const lexical = ['a', 'b', 'c']
    const semantic = ['b', 'a', 'd']
    assert.deepEqual(ids(rrfFuse([lexical, semantic])), ['a', 'b', 'c', 'd'])
  })

  it('accepts objects carrying an id as well as bare ids', () => {
    const asObjects = [{ id: 'x' }, { id: 'y' }]
    const asBare = ['y', 'x']
    assert.deepEqual(ids(rrfFuse([asObjects, asBare])), ['x', 'y'])
  })

  it('scores exactly 1/(k+rank), summed across lists', () => {
    const [first] = rrfFuse([['a'], ['a']], { k: 60 })
    assert.ok(Math.abs(first.score - 2 / 61) < 1e-12, `got ${first.score}`)
    assert.equal(first.lists, 2)
    assert.equal(first.bestRank, 1)
  })

  it('honours k', () => {
    const [low] = rrfFuse([['a']], { k: 1 })
    const [high] = rrfFuse([['a']], { k: 1000 })
    assert.ok(low.score > high.score, 'a smaller k gives rank 1 more weight')
  })

  it('counts a duplicate id WITHIN one list only once, at its best rank', () => {
    // Repeating an id must not let one list inflate a result.
    const once = rrfFuse([['a', 'b']])
    const repeated = rrfFuse([['a', 'b', 'a', 'a']])
    assert.deepEqual(ids(once), ids(repeated))
    assert.equal(repeated[0].score, once[0].score)
    assert.equal(repeated[0].lists, 1)
  })

  it('an id in several lists accumulates from each', () => {
    const fused = rrfFuse([['a'], ['a'], ['a']])
    assert.equal(fused[0].lists, 3)
    assert.ok(Math.abs(fused[0].score - 3 / 61) < 1e-12)
  })

  it('breaks ties deterministically and repeatably', () => {
    // 'b' and 'c' are both rank 1 in one list: equal score, equal best rank,
    // so the id decides - and decides the same way every time.
    const run = () => ids(rrfFuse([['b'], ['c']]))
    assert.deepEqual(run(), ['b', 'c'])
    for (let i = 0; i < 20; i += 1) assert.deepEqual(run(), ['b', 'c'])
  })

  it('prefers the better best-rank when scores are equal', () => {
    const fused = rrfFuse([['z', 'y'], ['y', 'z']])
    // Identical scores; 'y' and 'z' both reach rank 1 once, so the id breaks
    // the tie. Numbers behave the same way.
    assert.deepEqual(ids(fused), ['y', 'z'])
  })

  it('handles numeric ids without stringly ordering surprises in the score', () => {
    const fused = rrfFuse([[10, 2], [2, 10]])
    assert.equal(fused.length, 2)
    assert.ok(Math.abs(fused[0].score - fused[1].score) < 1e-12)
  })

  it('respects limit', () => {
    assert.equal(rrfFuse([['a', 'b', 'c', 'd']], { limit: 2 }).length, 2)
    assert.equal(rrfFuse([['a', 'b', 'c', 'd']]).length, 4)
  })

  it('an empty input fuses to nothing', () => {
    assert.deepEqual(rrfFuse([]), [])
    assert.deepEqual(rrfFuse([[], []]), [])
  })

  it('rejects malformed input rather than guessing', () => {
    assert.throws(() => rrfFuse('nope'), /rankedLists must be an array/)
    assert.throws(() => rrfFuse([['a'], 'nope']), /each ranked list must be an array/)
    assert.throws(() => rrfFuse([[{ noId: 1 }]]), /no usable id/)
    assert.throws(() => rrfFuse([[null]]), /no usable id/)
    for (const bad of [0, -1, Number.NaN, 'x']) {
      assert.throws(() => rrfFuse([['a']], { k: bad }), /k must be a positive/)
    }
  })
})
