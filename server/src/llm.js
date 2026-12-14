import { config } from './config.js'
import {
  DEPARTMENT_BY_CATEGORY,
  PRIORITY_VALUES,
  SLA_BY_PRIORITY,
} from './constants.js'
import { readTokenUsage } from './observability/redact.js'

// Optional bridge to any OpenAI-compatible chat-completions endpoint.
// Set LLM_API_KEY (and optionally LLM_BASE_URL / LLM_MODEL) in server/.env.
// With no key the app stays fully local and deterministic.

export function isLlmEnabled() {
  return Boolean(config.llm.apiKey)
}

// Own-property lookup only. A plain DEPARTMENT_BY_CATEGORY[value] read also
// reaches INHERITED members of Object.prototype, so a model persuaded to answer
// with a category of 'constructor' or '__proto__' both passed the validity test
// below and produced a function as the department. See the same fix in
// agents/triage.js and repository.js.
function isKnownCategory(value) {
  return Object.hasOwn(DEPARTMENT_BY_CATEGORY, value)
}

function extractJson(content) {
  const cleaned = content
    .trim()
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/, '')
    .trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start === -1 || end === -1) return null
  return JSON.parse(cleaned.slice(start, end + 1))
}

/**
 * Call the model and report what happened, for observability.
 *
 * Returns the triage result plus a `telemetry` object describing the call:
 * real elapsed milliseconds, the model name, and whatever token counts the
 * provider actually reported. Nothing is estimated and nothing is invented -
 * a provider that reports no usage yields no usage.
 *
 * The prompt and the model's response are deliberately NOT returned here and
 * are never traced: they contain the citizen's complaint text and location.
 *
 * @returns {Promise<object|null>} triage result with a non-enumerated
 *          `telemetry` property, or null when no model is configured
 */
export async function triageWithLlm(input) {
  if (!isLlmEnabled()) return null

  const systemPrompt =
    'You triage municipal civic grievances. Reply with a single JSON object and no prose. ' +
    'Keys: category (Infrastructure, Water Supply, Sanitation, Electricity, Public Safety), ' +
    'priority (critical, high, medium, low), sentiment (angry, frustrated, neutral), ' +
    'confidence (integer 0-100), summary (2 sentences), tags (array of up to 5 short strings).'

  const userPrompt = [
    `Title: ${input.title}`,
    `Description: ${input.description}`,
    `Location: ${input.location}`,
    `Citizen-selected category: ${input.category || 'not specified'}`,
    `Citizen-selected priority: ${input.priority || 'not specified'}`,
  ].join('\n')

  // Measured around the real network call, so the latency reported later is
  // the time the model actually took - not a guess.
  const startedAt = Date.now()

  let response
  try {
    response = await fetch(`${config.llm.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.llm.apiKey}`,
      },
      body: JSON.stringify({
        model: config.llm.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    // Annotated for the error CATEGORY only; the message itself is never
    // traced, because a provider error can quote the request body back.
    error.latencyMs = Date.now() - startedAt
    throw error
  }

  if (!response.ok) {
    const error = new Error(`LLM request failed with status ${response.status}`)
    error.status = response.status
    error.latencyMs = Date.now() - startedAt
    throw error
  }

  const data = await response.json()
  const latencyMs = Date.now() - startedAt

  const parsed = extractJson(data.choices?.[0]?.message?.content ?? '')
  if (!parsed) {
    const error = new Error('LLM returned no usable JSON')
    error.latencyMs = latencyMs
    throw error
  }

  // Provider-reported counts only. readTokenUsage returns {} when the provider
  // sent nothing usable, and never substitutes a zero.
  const usage = readTokenUsage(data.usage)

  const category = isKnownCategory(parsed.category) ? parsed.category : input.category
  const priority = PRIORITY_VALUES.includes(parsed.priority) ? parsed.priority : input.priority ?? 'medium'
  const sentiment = ['angry', 'frustrated', 'neutral'].includes(parsed.sentiment)
    ? parsed.sentiment
    : 'neutral'
  const confidence = Math.min(99, Math.max(50, Number(parsed.confidence) || 85))

  return {
    category,
    department: isKnownCategory(category) ? DEPARTMENT_BY_CATEGORY[category] : 'Unassigned',
    priority,
    sentiment,
    tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 5).map(String) : [category],
    aiSummary: String(parsed.summary ?? '').slice(0, 600),
    aiConfidence: confidence,
    source: 'llm',
    slaHours: SLA_BY_PRIORITY[priority] ?? 48,
    // Observability only. Carries no prompt, no completion and no citizen
    // data; every field here is already shaped for the trace allowlist.
    telemetry: Object.freeze({
      model: config.llm.model,
      latencyMs,
      ...usage,
    }),
  }
}
