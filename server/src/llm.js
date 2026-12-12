import { config } from './config.js'
import {
  DEPARTMENT_BY_CATEGORY,
  PRIORITY_VALUES,
  SLA_BY_PRIORITY,
} from './constants.js'

// Optional bridge to any OpenAI-compatible chat-completions endpoint.
// Set LLM_API_KEY (and optionally LLM_BASE_URL / LLM_MODEL) in server/.env.
// With no key the app stays fully local and deterministic.

export function isLlmEnabled() {
  return Boolean(config.llm.apiKey)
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

  const response = await fetch(`${config.llm.baseUrl}/chat/completions`, {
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

  if (!response.ok) {
    throw new Error(`LLM request failed with status ${response.status}`)
  }

  const data = await response.json()
  const parsed = extractJson(data.choices?.[0]?.message?.content ?? '')
  if (!parsed) throw new Error('LLM returned no usable JSON')

  const category = DEPARTMENT_BY_CATEGORY[parsed.category] ? parsed.category : input.category
  const priority = PRIORITY_VALUES.includes(parsed.priority) ? parsed.priority : input.priority ?? 'medium'
  const sentiment = ['angry', 'frustrated', 'neutral'].includes(parsed.sentiment)
    ? parsed.sentiment
    : 'neutral'
  const confidence = Math.min(99, Math.max(50, Number(parsed.confidence) || 85))

  return {
    category,
    department: DEPARTMENT_BY_CATEGORY[category] ?? 'Unassigned',
    priority,
    sentiment,
    tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 5).map(String) : [category],
    aiSummary: String(parsed.summary ?? '').slice(0, 600),
    aiConfidence: confidence,
    source: 'llm',
    slaHours: SLA_BY_PRIORITY[priority] ?? 48,
  }
}
