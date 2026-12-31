/**
 * SAMADHAN agent registry — DESCRIPTIVE METADATA ONLY.
 *
 * WHAT THIS IS. A frozen, declarative description of the components that
 * actually run inside this server, plus the one that is planned and does not
 * exist yet. It is a map of the territory, never the territory itself.
 *
 * WHAT THIS IS NOT, and must never become:
 *   - an execution engine. There are no function references, no `run` method,
 *     no callbacks, no dynamic import, no scheduler and no queue.
 *   - a source of truth. Every value here mirrors something that already
 *     exists in code. If the two ever disagree the CODE is right and this file
 *     is a bug; the tests in agentRegistry.test.js exist to make that
 *     disagreement fail loudly instead of rotting quietly.
 *   - a switch. `conditional` DESCRIBES isLlmEnabled(); it does not consult it
 *     and nothing may ever read it to decide whether an agent runs.
 *
 * THIS FILE HAS NO IMPORTS, DELIBERATELY. Importing it cannot open a database,
 * make a network call, read an environment variable or pull in a module with
 * side effects. That property is asserted by test, not merely intended.
 *
 * NAMES ARE LOAD-BEARING. `name` is the exact string written to the
 * `agent_runs.agent` column by the recording call sites, because
 * agentRunCounts() groups by that free text. A name that drifts from the
 * literal silently reports zero runs, so the tests compare these names against
 * the labels scanned out of the production source.
 *
 * ESCALATION IS MORE LOAD-BEARING STILL. 'Escalation Agent' is not only a
 * label: escalationClock.js binds it as ESCALATION_ACTOR and repository.js
 * filters timeline events by it, so per-level escalation idempotency depends
 * on that exact string. This registry DESCRIBES it. AGENT_NAMES.escalation in
 * constants.js remains its only source of truth.
 */

/**
 * Shape of an execution path.
 *
 * An agent may have more than one implementation of the same logical job -
 * triage is classified either by the rule engine or by a model - and those are
 * paths of ONE agent, not separate agents. They share a roster identity
 * because they share the `agent_runs` label.
 *
 * @typedef  {object}  ExecutionPath
 * @property {string}  id          stable within the agent
 * @property {string}  module      repository-relative path, from server/
 * @property {string}  entryPoint  exported function name in that module
 * @property {'sync'|'async'} mode
 * @property {boolean} externalIo  true when the path performs network I/O
 * @property {boolean} default     true for the path taken when nothing else applies
 * @property {string|null} conditional  plain-language note on when the path is taken
 * @property {boolean} deterministic
 *        Whether the COMPLETE returned value repeats for identical arguments.
 *        This is a deliberately strict reading: several agents stamp
 *        `new Date().toISOString()` into the event they return, so their
 *        decision logic is reproducible but their output is not, and the
 *        output is what callers persist. Claiming otherwise would be false.
 * @property {string|null} deterministicWhen
 *        When determinism holds only under a condition, that condition in
 *        plain language. Null when the answer needs no qualification.
 */

/**
 * Shape of an entry.
 *
 * For an executable entry, `module`, `entryPoint`, `mode` and `externalIo`
 * summarise the DEFAULT path, except that `externalIo` is true when ANY path
 * performs network I/O and `mode` is 'mixed' when the paths disagree. The
 * per-path values remain authoritative; the summary exists so a reader does
 * not have to open the array to learn the common case.
 *
 * For a planned entry every execution field is null and `executionPaths` is
 * empty, so nothing can mistake it for something that can be invoked.
 *
 * @typedef  {object} AgentEntry
 * @property {string} id
 * @property {string} name        exact agent_runs label, or the intended one when planned
 * @property {string} description
 * @property {'executable'|'planned'} status
 * @property {string|null} module
 * @property {string|null} entryPoint
 * @property {'sync'|'async'|'mixed'|null} mode
 * @property {boolean|null} externalIo
 * @property {boolean|null} deterministic
 *        True only when EVERY execution path is unconditionally deterministic.
 *        A path that is deterministic only under a condition makes the agent
 *        `false` here, with the condition recorded in `deterministicWhen`, so
 *        a reader can never mistake a qualified yes for an unqualified one.
 * @property {string|null} deterministicWhen
 * @property {ReadonlyArray<ExecutionPath>} executionPaths
 * @property {ReadonlyArray<string>} triggers  grounded in real call sites
 * @property {ReadonlyArray<string>} invokedFrom  file:line of those call sites
 */

const path = (entry) =>
  Object.freeze({
    ...entry,
    executionPaths: Object.freeze((entry.executionPaths ?? []).map((p) => Object.freeze({ ...p }))),
    triggers: Object.freeze([...(entry.triggers ?? [])]),
    invokedFrom: Object.freeze([...(entry.invokedFrom ?? [])]),
  })

/** @type {ReadonlyArray<AgentEntry>} */
export const AGENT_REGISTRY = Object.freeze([
  path({
    id: 'triage',
    name: 'Triage Agent',
    description:
      'Classifies a complaint into category, priority, sentiment and tags. One logical agent ' +
      'with two interchangeable implementations: the deterministic rule engine, and an ' +
      'optional model that falls back to the rule engine on any failure.',
    status: 'executable',
    module: 'src/agents/triage.js',
    entryPoint: 'triageWithRules',
    // 'mixed' because the two paths differ: the rule engine is synchronous and
    // offline, the model path is asynchronous and calls out over HTTP.
    mode: 'mixed',
    // True because ONE path can reach the network, even though the default cannot.
    externalIo: true,
    // The rule engine reproduces its output exactly; a model does not, and one
    // non-deterministic path is enough to deny the claim for the agent.
    deterministic: false,
    deterministicWhen: null,
    executionPaths: [
      {
        id: 'rules',
        module: 'src/agents/triage.js',
        entryPoint: 'triageWithRules',
        mode: 'sync',
        externalIo: false,
        default: true,
        conditional: null,
        // triageWithRules returns the classification only; the timestamped
        // event is built separately by buildTriageEvent, so this really does
        // repeat exactly for identical input.
        deterministic: true,
        deterministicWhen: null,
      },
      {
        id: 'llm',
        module: 'src/llm.js',
        entryPoint: 'triageWithLlm',
        mode: 'async',
        externalIo: true,
        default: false,
        // DESCRIPTION, NOT A SWITCH. llm.js decides this; the registry only says so.
        conditional: 'isLlmEnabled() in src/llm.js, which requires the model credentials',
        // A remote model. Never executed by the tests, and never assumed stable.
        deterministic: false,
        deterministicWhen: null,
      },
    ],
    triggers: ['intake', 're-triage'],
    invokedFrom: ['src/agents/pipeline.js:411', 'src/agents/pipeline.js:654'],
  }),

  path({
    id: 'routing',
    name: 'Routing Agent',
    description:
      'Chooses the department and the least-loaded officer for a classified complaint. ' +
      'Pure: the officer workload is passed in, never read from inside the agent.',
    status: 'executable',
    module: 'src/agents/routing.js',
    entryPoint: 'routeGrievance',
    mode: 'sync',
    externalIo: false,
    // NOT deterministic by the strict reading above: the department and officer
    // it chooses are reproducible, but the returned event carries
    // `at: new Date().toISOString()` (routing.js), so the value a caller
    // persists differs between two identical calls.
    deterministic: false,
    deterministicWhen: null,
    executionPaths: [
      {
        id: 'rules',
        module: 'src/agents/routing.js',
        entryPoint: 'routeGrievance',
        mode: 'sync',
        externalIo: false,
        default: true,
        conditional: null,
        deterministic: false,
        deterministicWhen: null,
      },
    ],
    triggers: ['intake', 're-triage'],
    invokedFrom: ['src/agents/pipeline.js:521', 'src/agents/pipeline.js:665'],
  }),

  path({
    id: 'escalation',
    name: 'Escalation Agent',
    description:
      'Builds the timeline event for a case the dual clock says is due. The event actor is ' +
      'this exact name, and escalationClock.js and repository.js filter on it, so per-level ' +
      'escalation idempotency depends on the string. Source of truth: AGENT_NAMES.escalation.',
    status: 'executable',
    module: 'src/agents/escalation.js',
    entryPoint: 'buildEscalationEvent',
    mode: 'sync',
    externalIo: false,
    // Qualified, and therefore recorded as false. buildEscalationEvent takes
    // `now = Date.now()`: given an explicit `now` it reproduces its output
    // exactly, but on the default parameter it reads the wall clock and two
    // identical calls differ. The sweep always passes `now`, so the production
    // path is reproducible - but the function itself is not unconditionally so,
    // and a qualified yes must not read as an unqualified one.
    deterministic: false,
    deterministicWhen:
      'the `now` argument is supplied explicitly, as the escalation sweep does; ' +
      'on the default parameter it reads the wall clock',
    executionPaths: [
      {
        id: 'rules',
        module: 'src/agents/escalation.js',
        entryPoint: 'buildEscalationEvent',
        mode: 'sync',
        externalIo: false,
        default: true,
        conditional: null,
        deterministic: false,
        deterministicWhen:
          'the `now` argument is supplied explicitly, as the escalation sweep does; ' +
          'on the default parameter it reads the wall clock',
      },
    ],
    triggers: ['escalation-sweep'],
    invokedFrom: ['src/agents/pipeline.js:1836'],
  }),

  path({
    id: 'ownership-ladder',
    name: 'Ownership Escalation Agent',
    description:
      'Moves a case up the chain of command - duty officer, supervisor, senior officer - on a ' +
      'citizen dispute or a missed owner deadline, and flags it for a person when there is no ' +
      'rung left. It notifies the new owner and records the move, but never rewrites the ' +
      "case's status, its original deadline or the duty officer it was assigned to.",
    status: 'executable',
    // THE DECISION MODULE, not the one that writes.
    //
    // The same split this registry already records for the Escalation Agent,
    // which names agents/escalation.js while pipeline.js performs the
    // persistence. agents/ownershipEscalation.js is the acting half: it reads
    // the case, calls assessOwnership below, writes the timeline event and
    // notifies the new owner. Naming it here instead would make this entry
    // un-executable in a unit test - it imports repository.js - and would
    // describe the plumbing rather than the judgement.
    module: 'src/policy/ownershipLadder.js',
    entryPoint: 'assessOwnership',
    mode: 'sync',
    // The decision touches nothing. Its caller writes; it does not.
    externalIo: false,
    // The DECISION is pure and fully reproducible (policy/ownershipLadder.js
    // takes an injected clock and reads its own prior state from the
    // timeline). This wrapper defaults `now` to the wall clock when a caller
    // supplies none, so the unqualified answer is no.
    deterministic: false,
    // WORDED FOR THE READER, NOT FOR THE SOURCE.
    //
    // The admin agents endpoint strips anything that looks like internal
    // detail before showing this - backticks, bare identifiers, names in
    // camel case - and replaces each with "an internal parameter". The first
    // version of this sentence named the option in backticks and reached an
    // administrator as "the internal parameter option is supplied", which
    // told them nothing. It says the same thing in plain words instead, so
    // the sanitiser has nothing to remove and the published text is the text
    // written here.
    deterministicWhen:
      'a clock is supplied by the caller, as both the escalation sweep and the citizen ' +
      'reopen route do; with no clock supplied it reads the time of day',
    executionPaths: [
      {
        id: 'rules',
        module: 'src/policy/ownershipLadder.js',
        entryPoint: 'assessOwnership',
        mode: 'sync',
        externalIo: false,
        default: true,
        conditional: null,
        // The same strict reading buildEscalationEvent is given. Supply a
        // clock and this is exactly reproducible - it reads its own prior
        // state from the timeline it is handed and nothing else. Omit one and
        // it falls back to the time of day, so the unconditional answer has
        // to be no. Plain wording for the same reason as above.
        deterministic: false,
        deterministicWhen:
          'a clock is supplied by the caller, as both call sites do; ' +
          'with no clock supplied it reads the time of day',
      },
    ],
    triggers: ['citizen-dispute', 'escalation-sweep'],
    // See below: the ladder and the follow-up agent are the two halves of
    // "what happens when nothing happens", and are read together.
    // The one place the decision is asked for. Its own two callers - the
    // citizen reopen route and the escalation sweep - reach it through
    // escalateOwnership in that file.
    invokedFrom: ['src/agents/ownershipEscalation.js:198'],
  }),

  path({
    id: 'task-ownership-ladder',
    name: 'Task Escalation Agent',
    description:
      'Moves ONE department task up the chain of command when the officer holding it misses ' +
      'their window, on a complaint that was split across several departments. Each task ' +
      'climbs on its own deadline and its own history, so one slow department never drags ' +
      'the others up with it. It tells the officers of that task’s department and nobody ' +
      'else, and it never rewrites the task’s original deadline or the complaint’s ' +
      'status, owner or deadline.',
    status: 'executable',
    // THE DECISION MODULE, as with the ownership ladder above.
    // agents/taskOwnershipEscalation.js is the acting half; naming it here
    // would make this entry un-executable in a unit test, because it reads the
    // database.
    module: 'src/policy/taskEscalation.js',
    entryPoint: 'assessTaskOwnership',
    mode: 'sync',
    externalIo: false,
    deterministic: false,
    deterministicWhen:
      'a clock is supplied by the caller, as the escalation sweep does; ' +
      'with no clock supplied it reads the time of day',
    executionPaths: [
      {
        id: 'rules',
        module: 'src/policy/taskEscalation.js',
        entryPoint: 'assessTaskOwnership',
        mode: 'sync',
        externalIo: false,
        default: true,
        conditional: null,
        deterministic: false,
        deterministicWhen:
          'a clock is supplied by the caller, as the escalation sweep does; ' +
          'with no clock supplied it reads the time of day',
      },
    ],
    triggers: ['escalation-sweep'],
    invokedFrom: ['src/agents/taskOwnershipEscalation.js:149'],
  }),

  path({
    id: 'citizen-follow-up',
    name: 'Citizen Follow-up Agent',
    description:
      'Chases a citizen who has not supplied required details, up to two reminders, then asks ' +
      'a person to look instead. Urgent cases reach a person sooner. It never closes, resolves ' +
      'or downgrades a complaint: silence is not agreement that a problem is fixed, so a ' +
      'citizen who never replies keeps an open complaint at its original priority and deadline.',
    status: 'executable',
    // THE DECISION MODULE, as with the ownership ladder above.
    // agents/silenceFollowUp.js is the acting half; naming it here would make
    // this entry un-executable in a unit test, because it reads the database.
    module: 'src/policy/citizenSilence.js',
    entryPoint: 'assessCitizenSilence',
    mode: 'sync',
    externalIo: false,
    deterministic: false,
    deterministicWhen:
      'a clock is supplied by the caller, as the follow-up sweep does; ' +
      'with no clock supplied it reads the time of day',
    executionPaths: [
      {
        id: 'rules',
        module: 'src/policy/citizenSilence.js',
        entryPoint: 'assessCitizenSilence',
        mode: 'sync',
        externalIo: false,
        default: true,
        conditional: null,
        deterministic: false,
        deterministicWhen:
          'a clock is supplied by the caller, as the follow-up sweep does; ' +
          'with no clock supplied it reads the time of day',
      },
    ],
    triggers: ['escalation-sweep'],
    invokedFrom: ['src/agents/silenceFollowUp.js:167'],
  }),

  path({
    id: 'resolution',
    name: 'Resolution Agent',
    description:
      'Drafts a citizen-facing update for an officer to review. A draft only: it never ' +
      'resolves, closes or rejects anything, and an officer remains the approver.',
    status: 'executable',
    module: 'src/agents/resolution.js',
    entryPoint: 'draftResolution',
    mode: 'sync',
    externalIo: false,
    // Same strict reading as routing: the drafted text is reproducible, but the
    // returned event carries `at: new Date().toISOString()` (resolution.js).
    deterministic: false,
    deterministicWhen: null,
    executionPaths: [
      {
        id: 'rules',
        module: 'src/agents/resolution.js',
        entryPoint: 'draftResolution',
        mode: 'sync',
        externalIo: false,
        default: true,
        conditional: null,
        deterministic: false,
        deterministicWhen: null,
      },
    ],
    triggers: ['officer-resolution-draft'],
    invokedFrom: ['src/routes/grievances.js:433'],
  }),

  path({
    id: 'policy-gate',
    name: 'Policy Gate',
    description:
      'The deterministic rule engine that decides ALLOW / REVIEW / BLOCK and whether a case ' +
      'needs human review. Not a standalone pipeline step: it is evaluated inside ' +
      'assessGrievance, the NOTIFY gate and the escalation clock. Its agent_runs row is ' +
      'written on one path only - when audit persistence fails - so a low run count is ' +
      'expected and is not evidence that the gate did not run.',
    status: 'executable',
    module: 'src/policy/gate.js',
    entryPoint: 'evaluatePolicy',
    mode: 'sync',
    externalIo: false,
    // No clock, no randomness, no I/O, and no timestamp in the result: identical
    // input yields an identical value. The only unqualified `true` here, which
    // is the point - a deterministic gate is what makes decisions auditable.
    deterministic: true,
    deterministicWhen: null,
    executionPaths: [
      {
        id: 'rules',
        module: 'src/policy/gate.js',
        entryPoint: 'evaluatePolicy',
        mode: 'sync',
        externalIo: false,
        default: true,
        conditional: null,
        deterministic: true,
        deterministicWhen: null,
      },
    ],
    triggers: ['assessment', 'notification', 'escalation-clock', 'duplicate-observation'],
    invokedFrom: [
      'src/agents/assessment.js:118',
      'src/notifyPolicy.js:93',
      'src/policy/escalationClock.js:277',
      'src/duplicatePolicy.js:144',
    ],
  }),

  path({
    id: 'insights',
    name: 'Insights Agent',
    description:
      'PLANNED. No implementation exists: there is no src/agents/insights.js and no code ' +
      'path records an Insights Agent run. Listed so the roadmap is visible without the ' +
      'roster implying a capability the system does not have.',
    status: 'planned',
    module: null,
    entryPoint: null,
    mode: null,
    externalIo: null,
    deterministic: null,
    deterministicWhen: null,
    executionPaths: [],
    triggers: [],
    invokedFrom: [],
  }),
])

/**
 * Components deliberately NOT registered, recorded so the omissions read as
 * decisions rather than oversights:
 *
 *   - runIntake / runReTriage / runEscalationSweep (src/agents/pipeline.js)
 *     orchestrators, not agents. They sequence agents and own every database
 *     write; registering them would blur the one boundary this file relies on.
 *   - detectCategory, detectPriority, detectSentiment, buildTags, chooseOfficer,
 *     ASSESSABLE_ACTIONS - internal helpers with a single caller inside their
 *     own module.
 *   - needsEscalation (src/agents/escalation.js) - retired. Zero call sites in
 *     production; the dual clock in escalationClock.js decides eligibility.
 *   - slaState (src/agents/escalation.js) - a read-only projection used by the
 *     analytics route, not an agent that acts on a case.
 */
export const NOT_REGISTERED_NOTE = Object.freeze({
  orchestrators: Object.freeze(['runIntake', 'runReTriage', 'runEscalationSweep']),
  internalHelpers: Object.freeze([
    'detectCategory',
    'detectPriority',
    'detectSentiment',
    'buildTags',
    'chooseOfficer',
    'ASSESSABLE_ACTIONS',
  ]),
  retired: Object.freeze(['needsEscalation']),
  projections: Object.freeze(['slaState']),
})
