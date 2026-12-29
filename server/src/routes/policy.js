import { Router } from 'express'
import {
  POLICY_ACTIVATION_STATE,
  activatePolicyVersion,
  availableVersions,
  isPolicyVersionLabel,
  validatePolicyVersion,
} from '../data/policyActivation.js'
import { getActiveVersion, listVersions } from '../data/policyStore.js'
import { HttpError } from '../errors.js'
import { classifyError } from '../observability/redact.js'
import { revalidateOpenGrievances } from '../policy/answerIntake.js'

// ---------------------------------------------------------------------------
// LIVE POLICY ADMINISTRATION (HackFusion extension 01).
//
// Four routes, all ADMIN ONLY, enforced at the MOUNT in index.js rather than
// per route - the same discipline every other privileged router in this
// codebase follows, so no individual route can be reached by forgetting a
// guard.
//
//   GET  /api/policy/active            what is in force right now
//   GET  /api/policy/versions          what this database has activated, and
//                                      what is available on disk
//   GET  /api/policy/validate/:version a DRY RUN; writes nothing, anywhere
//   POST /api/policy/activate          the one write path
//
// FACTORY, NOT A MODULE-LEVEL ROUTER, for the reason routes/master.js gives:
// importing the db.js singleton here would open the live database at import
// time and make integration tests against a temporary database impossible.
// The handle and the lookup refresh are injected.
//
// THE LOOKUP SNAPSHOT IS REFRESHED ONLY AFTER A COMMIT. data/lookupStore.js
// states the rule - "the snapshot is replaced only after a load that actually
// COMMITTED" - and this router is the caller that must honour it. A refused
// activation leaves the in-process policy exactly as it was, so the gate, the
// SLA resolver and the escalation sweep keep acting on the version that is
// genuinely in the database.
//
// WHAT AN ERROR MAY SAY. File, line and cause. The four configuration files
// hold no citizen data, and nothing here reads a complaint, so a validation
// report cannot carry personal information. Absolute paths are never returned
// either: an error names 'V3/fields.csv', not the server's directory layout.
// ---------------------------------------------------------------------------

/** The shape of a version row for the API. Snake case stays in the database. */
function versionForApi(row, { active = false } = {}) {
  if (!row) return null
  return {
    version: row.version,
    status: row.status,
    active,
    // A short prefix only: enough to tell two snapshots apart in a UI, not an
    // invitation to treat it as a checksum to verify files against.
    fingerprintPrefix: String(row.fingerprint ?? '').slice(0, 12),
    counts: {
      categories: row.category_count,
      departments: row.department_count,
      localRules: row.local_rule_count,
      fields: row.field_count,
    },
    activatedAt: row.activated_at,
    supersededAt: row.superseded_at,
    notes: row.notes,
  }
}

export function createPolicyRouter({ db, policyDir, refreshLookups, getLookups }) {
  if (!db) throw new Error('createPolicyRouter requires a database handle')
  if (typeof refreshLookups !== 'function') {
    throw new Error('createPolicyRouter requires a refreshLookups function')
  }
  if (typeof getLookups !== 'function') {
    throw new Error('createPolicyRouter requires a getLookups function')
  }

  const router = Router()

  /** A version label from a request, or a 400 that does not echo a path. */
  const readVersion = (raw) => {
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (!isPolicyVersionLabel(value)) {
      throw new HttpError(400, 'A policy version looks like V2, V3 or V4.', {
        code: 'BAD_POLICY_VERSION',
      })
    }
    return value
  }

  // ---- what is in force ---------------------------------------------------
  router.get('/active', (req, res) => {
    const active = getActiveVersion(db)
    const lookups = getLookups()
    res.json({
      data: versionForApi(active, { active: true }),
      meta: {
        // NULL IS A REAL ANSWER, not a missing one. Before the first
        // activation the reference tables hold whatever the original
        // three-file V1 load put there - which is a legitimate state, and
        // saying "V1" here would invent a version this database never
        // recorded.
        hasActiveVersion: active !== null,
        lookupsReady: lookups.ready === true,
        lookupCounts: lookups.counts,
        policyDirConfigured: typeof policyDir === 'string' && policyDir !== '',
      },
    })
  })

  // ---- what exists --------------------------------------------------------
  router.get('/versions', (req, res) => {
    const active = getActiveVersion(db)
    const known = listVersions(db)
    const onDisk = availableVersions(policyDir)

    const byVersion = new Map(
      known.map((row) => [row.version, versionForApi(row, { active: row.status === 'active' })]),
    )

    // Everything this database knows, plus anything on disk it has never
    // activated. A folder that exists but has never been applied is exactly
    // what an operator is looking for when they open this screen.
    for (const version of onDisk) {
      if (!byVersion.has(version)) {
        byVersion.set(version, {
          version,
          status: 'available',
          active: false,
          fingerprintPrefix: null,
          counts: null,
          activatedAt: null,
          supersededAt: null,
          notes: null,
        })
      }
    }

    const data = [...byVersion.values()].map((entry) => ({
      ...entry,
      availableOnDisk: onDisk.includes(entry.version),
    }))
    data.sort((a, b) => Number(a.version.slice(1)) - Number(b.version.slice(1)))

    res.json({
      data,
      meta: {
        count: data.length,
        activeVersion: active?.version ?? null,
        availableOnDisk: onDisk,
      },
    })
  })

  // ---- the dry run --------------------------------------------------------
  //
  // GET, and genuinely read-only: no transaction, no audit row, no pointer
  // change. An operator may run it against a live server before deciding.
  router.get('/validate/:version', (req, res) => {
    const version = readVersion(req.params.version)
    const report = validatePolicyVersion(policyDir, version)

    res.json({
      data: {
        version,
        ok: report.ok,
        counts: report.counts,
        rules: report.rules,
        errors: report.errors,
        fingerprintPrefix: report.fingerprint ? report.fingerprint.slice(0, 12) : null,
      },
      meta: {
        // Stated plainly so nobody reads a dry run as an activation.
        applied: false,
        activeVersion: getActiveVersion(db)?.version ?? null,
        errorCount: report.errors.length,
      },
    })
  })

  // ---- the one write path -------------------------------------------------
  router.post('/activate', (req, res) => {
    const version = readVersion(req.body?.version)

    const result = activatePolicyVersion(db, {
      policyDir,
      version,
      activatedBy: req.user?.id ?? null,
    })

    if (!result.ok) {
      // 422, not 500: the request was well formed and the server worked
      // correctly - the SNAPSHOT is what is unacceptable. The previous policy
      // is named in the body so the operator knows what is still in force.
      throw new HttpError(422, `Policy version ${version} was refused and nothing was applied.`, {
        code: 'POLICY_ACTIVATION_REFUSED',
        version,
        reason: result.reason,
        activeVersion: result.previousVersion,
        errors: result.errors,
        rules: result.rules,
      })
    }

    // ONLY NOW. The transaction committed, so the in-process snapshot may
    // safely be rebuilt from the database.
    const lookups =
      result.state === POLICY_ACTIVATION_STATE.ACTIVATED ? refreshLookups() : getLookups()

    // --- re-evaluate the open cases (HackFusion extension 01) --------------
    //
    // "Re-evaluate open cases on activation, including overdue cases. Preserve
    // the original date, history, reference number and earlier decisions."
    //
    // AFTER THE REFRESH, NECESSARILY. The sweep judges answers against the
    // version that has just become active, so it has to run once the lookup
    // snapshot reflects it - otherwise it would re-apply the policy it just
    // replaced.
    //
    // ONLY ON A REAL ACTIVATION. A SKIPPED result wrote nothing and changed no
    // rule, so there is nothing to re-judge; re-running the sweep anyway would
    // append a history row to every open case each time an operator pressed
    // the button twice, which is the opposite of "applying the same update
    // twice should never create a second work order".
    //
    // IT CANNOT UNDO THE ACTIVATION. The policy transaction has already
    // committed. A failure here is reported in `meta` and leaves the new
    // version live, because the alternative - telling an operator the
    // activation failed when the rules are in force - would be a lie.
    let revalidation = null
    if (result.state === POLICY_ACTIVATION_STATE.ACTIVATED) {
      try {
        revalidation = revalidateOpenGrievances({
          at: new Date().toISOString(),
          lookups,
        })
      } catch (error) {
        revalidation = { failed: true, message: classifyError(error) }
      }
    }

    res.json({
      data: {
        version: result.version,
        state: result.state,
        // SKIPPED is a success, and it means nothing was written. Saying so
        // is the point: "a repeat import must not duplicate work orders or
        // cases", and here a repeat writes nothing at all.
        applied: result.state === POLICY_ACTIVATION_STATE.ACTIVATED,
        reason: result.reason,
        counts: result.counts,
        previousVersion: result.previousVersion,
        activatedAt: result.activatedAt,
        fingerprintPrefix: result.fingerprint ? result.fingerprint.slice(0, 12) : null,
      },
      meta: {
        lookupsReady: lookups.ready === true,
        lookupCounts: lookups.counts,
        rules: result.rules,
        // WHAT THE UPDATE DID TO WORK ALREADY IN PROGRESS. null on a SKIPPED
        // activation, because nothing was re-judged. `nowIncomplete` is the
        // number an operator actually cares about: open cases that owe a new
        // or newly-invalid answer and will be asked for it.
        revalidation,
      },
    })
  })

  return router
}
