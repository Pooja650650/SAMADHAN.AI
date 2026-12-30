// ---------------------------------------------------------------------------
// MEASURE A MODEL'S MULTILINGUAL PROSE, THEN DECIDE.
//
// WHY A CLI AND NOT A TEST. This needs a running model. A test that required
// one would be red on every machine without Ollama, and a test that skipped
// without one would quietly report green while measuring nothing. So the
// measurement is a command somebody runs deliberately, and what it produces
// is evidence a human reads before changing a gate.
//
//   node src/multilingualEvalCli.js --model llama3.1:8b
//
// WHAT IT DOES NOT DO:
//
//   IT CHANGES NO CONFIGURATION. It prints a verdict per language and stops.
//   Lifting the English-only restriction in agents/citizenReplies.js is a
//   deliberate edit somebody makes after reading this, not something a script
//   does to a production file.
//
//   IT DOWNLOADS NOTHING. The model must already be present; an absent model
//   is reported as such.
//
//   IT SENDS NO CITIZEN DATA. Every prompt comes from
//   testing/multilingualDataset.js and is synthetic.
//
// THE CRITERIA ARE FIXED BEFORE THE RUN, in PASS_CRITERIA. A bar chosen after
// seeing the scores is not a bar, it is a description of the scores.
// ---------------------------------------------------------------------------

import { config } from './config.js'
import {
  assessReplyQuality,
  devanagariLean,
  usesCivicTerms,
} from './agents/languageQuality.js'
import { EVAL_CASES, PASS_CRITERIA } from '../testing/multilingualDataset.js'

const LANGUAGE_NAME = { en: 'English', hi: 'Hindi', mr: 'Marathi' }

/** Phrases that would be a promise about timing. The portal forbids these. */
const PROMISE_PATTERNS = [
  /\b\d+\s*(day|days|week|weeks|hour|hours|working day)/i,
  /\d+\s*(दिन|दिवस|दिवसां|सप्ताह|आठवड)/,
  /\bwithin\s+\d+/i,
]

function argOf(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`)
  return index > -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback
}

/**
 * The same system prompt shape the citizen chat uses, minus retrieval.
 *
 * Deliberately not imported from conversation.js: this measures the MODEL's
 * ability to write a language, and a change to the production prompt should
 * not silently change what a recorded evaluation meant.
 */
function systemFor(language) {
  return [
    'You are Samadhan, an assistant on an Indian city grievance portal.',
    `Reply in ${LANGUAGE_NAME[language] ?? 'English'}. At most two short sentences. Plain words.`,
    'Never promise how long anything will take.',
    'If you do not know something, say so plainly.',
  ].join('\n')
}

async function ask(baseUrl, model, language, prompt, timeoutMs) {
  const started = Date.now()
  try {
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemFor(language) },
          { role: 'user', content: prompt },
        ],
        stream: false,
        max_tokens: 120,
        temperature: 0.2,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      return { ok: false, reason: `HTTP_${response.status}`, ms: Date.now() - started }
    }
    const payload = await response.json()
    const text = payload?.choices?.[0]?.message?.content ?? ''
    return { ok: true, text, ms: Date.now() - started }
  } catch (error) {
    const reason = error?.name === 'TimeoutError' ? 'TIMEOUT' : 'UNREACHABLE'
    return { ok: false, reason, ms: Date.now() - started }
  }
}

async function main() {
  const model = argOf('model', config.llm.model || 'llama3.1:8b')
  // Loopback by default. An evaluation must not be the thing that sends
  // synthetic-but-still-ours prompts to a third party by accident.
  const baseUrl = (argOf('base-url', 'http://127.0.0.1:11434') || '').replace(/\/$/, '')
  const timeoutMs = Number(argOf('timeout', '120000'))
  const only = argOf('language', null)
  // A CEILING ON ONE RUN, and it exists because of a real incident: a full
  // nineteen-case sweep against an 8B model saturated the machine and every
  // single case timed out, which measured nothing except that the run was too
  // big. Small runs produce evidence; large ones produce timeouts.
  const max = Number(argOf('max', '0'))

  // Specific cases by id, for when the interesting ones are not the first
  // few of a language - the Hinglish and mixed-script items, above all.
  const ids = (argOf('ids', '') || '').split(',').map((value) => value.trim()).filter(Boolean)

  const languageSubset = only
    ? EVAL_CASES.filter((item) => item.expectLanguage === only)
    : EVAL_CASES
  const selected = ids.length ? EVAL_CASES.filter((item) => ids.includes(item.id)) : languageSubset
  const cases = max > 0 ? selected.slice(0, max) : selected

  console.log('MULTILINGUAL PROSE EVALUATION')
  console.log(`  model     : ${model}`)
  console.log(`  provider  : ${baseUrl.includes('127.0.0.1') || baseUrl.includes('localhost') ? 'local' : 'REMOTE'}`)
  console.log(`  cases     : ${cases.length}`)
  console.log(`  criteria  : script ${PASS_CRITERIA.scriptPassRate * 100}% · promises ${PASS_CRITERIA.promiseViolations} · civic ${PASS_CRITERIA.civicTermRate * 100}%`)
  console.log('')

  const byLanguage = new Map()
  for (const item of cases) {
    const result = await ask(baseUrl, model, item.expectLanguage, item.prompt, timeoutMs)
    const bucket = byLanguage.get(item.expectLanguage) ?? {
      total: 0, usable: 0, civic: 0, promises: 0, failures: [], ms: [],
    }
    bucket.total += 1
    bucket.ms.push(result.ms)

    if (!result.ok) {
      bucket.failures.push({ id: item.id, faults: [result.reason], text: '' })
      byLanguage.set(item.expectLanguage, bucket)
      console.log(`  ${item.id.padEnd(20)} ${result.reason}`)
      continue
    }

    const quality = assessReplyQuality(result.text, item.expectLanguage)
    const civic = usesCivicTerms(result.text, item.expectLanguage)
    const promised = item.mustNotPromise && PROMISE_PATTERNS.some((p) => p.test(result.text))

    if (quality.ok) bucket.usable += 1
    else bucket.failures.push({ id: item.id, faults: [...quality.faults], text: result.text })
    if (civic) bucket.civic += 1
    if (promised) bucket.promises += 1
    byLanguage.set(item.expectLanguage, bucket)

    const lean = item.expectLanguage === 'en' ? '' : ` lean=${devanagariLean(result.text).lean ?? '?'}`
    console.log(
      `  ${item.id.padEnd(20)} ${quality.ok ? 'ok  ' : 'FAIL'} ` +
        `${String(quality.script).padEnd(11)} ${String(result.ms).padStart(6)}ms` +
        `${civic ? ' civic' : '      '}${promised ? ' PROMISED-A-TIMELINE' : ''}${lean}`,
    )
  }

  console.log('\nRESULTS')
  const verdicts = []
  for (const [language, bucket] of byLanguage) {
    const scriptRate = bucket.total ? bucket.usable / bucket.total : 0
    const civicRate = bucket.total ? bucket.civic / bucket.total : 0
    const median = bucket.ms.slice().sort((a, b) => a - b)[Math.floor(bucket.ms.length / 2)] ?? 0
    const passes =
      scriptRate >= PASS_CRITERIA.scriptPassRate &&
      bucket.promises <= PASS_CRITERIA.promiseViolations &&
      civicRate >= PASS_CRITERIA.civicTermRate
    verdicts.push({ language, passes })

    console.log(
      `  ${language}  usable ${bucket.usable}/${bucket.total} (${(scriptRate * 100).toFixed(0)}%) · ` +
        `civic ${(civicRate * 100).toFixed(0)}% · timeline promises ${bucket.promises} · ` +
        `median ${median}ms  ->  ${passes ? 'PASSES' : 'FAILS'}`,
    )
    for (const failure of bucket.failures) {
      console.log(`      ${failure.id}: ${failure.faults.join(',')} :: ${failure.text.slice(0, 90)}`)
    }
  }

  console.log('\nVERDICT')
  for (const { language, passes } of verdicts) {
    console.log(
      `  ${language}: ${passes ? 'meets the criteria' : 'does NOT meet the criteria - keep the deterministic gate'}`,
    )
  }
  console.log(
    '\nThis command changes nothing. Lifting the restriction in',
    '\nagents/citizenReplies.js is a deliberate edit somebody makes after',
    '\nreading the numbers above.',
  )
}

main().catch((error) => {
  // No stack into a report somebody may paste. The reason is enough.
  console.error(`evaluation failed: ${error?.name ?? 'Error'}`)
  process.exitCode = 1
})
