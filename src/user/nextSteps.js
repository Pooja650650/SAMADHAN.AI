// ---------------------------------------------------------------------------
// What to offer under an assistant reply - decided from what the SERVER said,
// never from guesswork about the text.
//
// The chat endpoint reports, for each reply, an `intent`, a `topic` (for the
// six information topics) and a `source`. That is the only structured thing it
// says about an answer, so it is the only thing used here. The department
// names and day counts inside an answer are written into its prose by the
// server; nothing here reads them back out, and nothing here invents one.
//
// What is offered is a LINK TO SOMETHING THAT ALREADY EXISTS in the portal:
// the registration form and the citizen's own complaint list. Nothing is filed,
// sent or changed by showing them.
// ---------------------------------------------------------------------------

/** The actions a reply may offer. Each maps to an existing portal screen. */
export const NEXT_ACTIONS = Object.freeze({
  register: Object.freeze({ id: 'register', to: '/user/new', labelKey: 'chat.next.register' }),
  complaints: Object.freeze({ id: 'complaints', to: '/user/complaints', labelKey: 'chat.next.complaints' }),
})

const BY_TOPIC = Object.freeze({
  // Photographs are added to a complaint that already exists.
  EVIDENCE_INFORMATION: ['complaints'],
  // Reopening is done from the complaint itself.
  RESOLUTION_DISPUTE: ['complaints'],
  STATUS_MEANING: ['complaints'],
  // These ask "what is the problem?" - the form is one optional way to answer.
  DEPARTMENT_INFORMATION: ['register'],
  SLA_INFORMATION: ['register'],
  // A refusal to answer something unrelated has nothing to offer.
  OUT_OF_SCOPE: [],
})

/**
 * The next-step actions to show under one assistant reply.
 *
 * @param {{topic?: string|null, intent?: string|null, source?: string|null}} reply
 * @returns {Array<{id:string,to:string,labelKey:string}>}
 */
export function nextStepsFor(reply) {
  const topic = reply?.topic
  if (typeof topic === 'string' && Object.hasOwn(BY_TOPIC, topic)) {
    return BY_TOPIC[topic].map((id) => NEXT_ACTIONS[id])
  }
  // Written how-to answers (how to file, how to track) have no topic; they are
  // the 'assistant-guidance' source.
  if (reply?.source === 'assistant-guidance') {
    return [NEXT_ACTIONS.register, NEXT_ACTIONS.complaints]
  }
  return []
}
