import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Building2,
  CheckCircle2,
  Eye,
  EyeOff,
  Mail,
  RefreshCw,
  Pencil,
  ShieldCheck,
  TriangleAlert,
  UserPlus,
  Users,
} from 'lucide-react'
import PageHeader from '../components/PageHeader'
import ConfirmDialog from '../components/ConfirmDialog'
import EmptyState from '../components/EmptyState'
import { api } from '../api/client'
import { formatDateTime } from '../utils/format'

// ---------------------------------------------------------------------------
// Officer accounts: who can decide, and how one is created.
//
// WHY THIS SCREEN EXISTS. The API to create an officer has been complete and
// hardened for some time - POST /api/officers, admin-only, with its own
// validation and a 409 on a duplicate address. The API client even carried
// wrappers for it. What was missing was any way to reach it: no route, no
// screen, no link. An administrator's only option was the browser console.
//
// THE ROLE IS NOT A FIELD ON THIS FORM, AND CANNOT BE.
// The server sets role: OFFICER as a literal and never reads a role from the
// request body. This form does not send one, and adding one would change
// nothing - which is the point. The same is true of the department: it is sent
// as data, but the server checks it against the real department list and
// refuses an unknown value.
//
// WHAT THIS SCREEN DELIBERATELY DOES NOT DO.
//   * No deactivation. The users table has no active column; offering a toggle
//     would mean a schema migration and a session-invalidation design, neither
//     of which has been approved.
//   * No password display, logging or storage. The value is held in component
//     state only long enough to be posted, and cleared on success.
//   * No password reset for an existing officer. There is no endpoint for it.
// ---------------------------------------------------------------------------

const MIN_PASSWORD = 8

const EMPTY_FORM = {
  name: '',
  email: '',
  password: '',
  confirm: '',
  departmentId: '',
}

export default function OfficerManagement() {
  const [officers, setOfficers] = useState([])
  const [rosterState, setRosterState] = useState('loading')
  const [rosterError, setRosterError] = useState('')

  const [departments, setDepartments] = useState([])
  const [departmentsState, setDepartmentsState] = useState('loading')

  const [form, setForm] = useState(EMPTY_FORM)
  const [fieldErrors, setFieldErrors] = useState({})
  const [submitError, setSubmitError] = useState('')
  const [created, setCreated] = useState(null)
  const [submitting, setSubmitting] = useState(false)
  const [showPassword, setShowPassword] = useState(false)

  // ---------------------------------------------------------------------
  // EDITING, NOT DELETING.
  //
  // An admin needs to fix a mistyped address and to move an officer between
  // departments. Deleting an account is a different and far heavier thing -
  // it is not offered here, deliberately.
  //
  // `editing` holds the officer being edited, so the form can show who it is
  // about; `editForm` holds the values being typed.
  // ---------------------------------------------------------------------
  const [editing, setEditing] = useState(null)
  const [editForm, setEditForm] = useState({ name: '', email: '', departmentId: '' })
  const [editError, setEditError] = useState('')
  const [editSaving, setEditSaving] = useState(false)
  const [editNotice, setEditNotice] = useState(null)
  const [pendingTransfer, setPendingTransfer] = useState(null)

  const loadOfficers = useCallback((announce = false) => {
    if (announce) {
      setRosterState('loading')
      setRosterError('')
    }
    return api
      .listOfficers()
      .then((data) => {
        setOfficers(Array.isArray(data) ? data : [])
        setRosterState('ready')
      })
      .catch((caught) => {
        setOfficers([])
        setRosterError(caught?.message ?? 'The officer roster could not be loaded.')
        setRosterState('failed')
      })
  }, [])

  /** Open the editor on one officer, prefilled with what they have now. */
  const startEditing = useCallback((officer) => {
    setEditing(officer)
    setEditForm({
      name: officer.name ?? '',
      email: officer.email ?? '',
      departmentId: officer.departmentId ?? '',
    })
    setEditError('')
    setEditNotice(null)
  }, [])

  const cancelEditing = useCallback(() => {
    setEditing(null)
    setEditError('')
  }, [])

  /**
   * Save the edit.
   *
   * ONLY WHAT CHANGED IS SENT. An unchanged email is left out of the request
   * entirely, so re-saving a form cannot collide with the officer's own
   * address and the server is never asked to re-validate a value nobody
   * touched.
   *
   * THE SERVER DECIDES. A duplicate address and an unknown department are both
   * refused there, against the official directory, and the sentence that comes
   * back is shown as-is - a second copy of those rules in the browser would be
   * the weaker of the two and would eventually disagree.
   */
  const saveEdit = useCallback(async () => {
    if (!editing) return
    const payload = {}
    if (editForm.name.trim() !== (editing.name ?? '')) payload.name = editForm.name.trim()
    if (editForm.email.trim().toLowerCase() !== (editing.email ?? '').toLowerCase()) {
      payload.email = editForm.email.trim()
    }
    if (editForm.departmentId !== (editing.departmentId ?? '')) {
      payload.departmentId = editForm.departmentId
    }

    if (Object.keys(payload).length === 0) {
      setEditError('Nothing has changed yet.')
      return
    }

    setEditSaving(true)
    setEditError('')
    try {
      const updated = await api.updateOfficer(editing.id, payload)
      setEditNotice({
        tone: 'success',
        text: `${updated?.name ?? editing.name}'s details were updated.`,
      })
      setEditing(null)
      await loadOfficers()
    } catch (caught) {
      setEditError(caught?.message ?? 'The officer could not be updated.')
    } finally {
      setEditSaving(false)
      setPendingTransfer(null)
    }
  }, [editing, editForm, loadOfficers])

  /**
   * Submitting the editor.
   *
   * A DEPARTMENT CHANGE IS CONFIRMED FIRST, and a name or email change is not.
   * Moving an officer changes which cases they can open - immediately, on
   * their next request - so it deserves to be read back before it happens.
   * Correcting a spelling does not.
   */
  const submitEdit = useCallback(
    (event) => {
      event.preventDefault()
      if (!editing) return
      if (editForm.departmentId !== (editing.departmentId ?? '')) {
        setPendingTransfer({ officer: editing, to: editForm.departmentId })
        return
      }
      saveEdit()
    },
    [editing, editForm, saveEdit],
  )

  const loadDepartments = useCallback((announce = false) => {
    if (announce) setDepartmentsState('loading')
    return api
      .listDepartments()
      .then((data) => {
        setDepartments(Array.isArray(data) ? data : [])
        setDepartmentsState('ready')
      })
      .catch(() => {
        setDepartments([])
        setDepartmentsState('failed')
      })
  }, [])

  useEffect(() => {
    loadOfficers()
    loadDepartments()
  }, [loadOfficers, loadDepartments])

  const departmentName = useMemo(() => {
    const byId = new Map(departments.map((row) => [row.departmentId, row.department]))
    return (id) => byId.get(id) ?? null
  }, [departments])

  function handleChange(event) {
    const { name, value } = event.target
    setForm((current) => ({ ...current, [name]: value }))
    setFieldErrors((current) => ({ ...current, [name]: undefined }))
    setSubmitError('')
  }

  /** Client-side checks only. The server validates everything again. */
  function validate(values) {
    const errors = {}
    if (!values.name.trim()) errors.name = 'Enter the officer’s full name.'
    if (!values.email.trim()) errors.email = 'Enter an email address.'
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email.trim()))
      errors.email = 'That does not look like an email address.'
    if (!values.password) errors.password = 'Choose a password.'
    else if (values.password.length < MIN_PASSWORD)
      errors.password = `Use at least ${MIN_PASSWORD} characters.`
    if (!values.confirm) errors.confirm = 'Type the password again.'
    else if (values.confirm !== values.password) errors.confirm = 'The two passwords do not match.'
    if (!values.departmentId) errors.departmentId = 'Choose the officer’s department.'
    return errors
  }

  async function handleSubmit(event) {
    event.preventDefault()
    setSubmitError('')
    setCreated(null)

    const errors = validate(form)
    setFieldErrors(errors)
    if (Object.keys(errors).length > 0) return

    setSubmitting(true)
    try {
      // The password is sent and never kept: no logging, no local storage, and
      // the state below is cleared as soon as the server accepts it.
      const officer = await api.createOfficer({
        name: form.name.trim(),
        email: form.email.trim(),
        password: form.password,
        departmentId: form.departmentId,
      })
      setForm(EMPTY_FORM)
      setShowPassword(false)
      setCreated(officer)
      await loadOfficers()
    } catch (caught) {
      // The server's own message is shown. 409 and 400 both arrive here with
      // text written for a person; nothing is re-worded and no stack is shown.
      setSubmitError(caught?.message ?? 'The officer could not be created.')
      if (caught?.status === 409) setFieldErrors({ email: caught.message })
    } finally {
      setSubmitting(false)
    }
  }

  const departmentsUnavailable = departmentsState === 'failed'

  return (
    <div className="page-stack">
      <PageHeader
        title="Officer accounts"
        subtitle="Officers decide duplicates and approve drafted resolutions in their own department."
      >
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => {
            loadOfficers(true)
            loadDepartments(true)
          }}
          disabled={rosterState === 'loading'}
        >
          <RefreshCw size={14} aria-hidden="true" />
          {rosterState === 'loading' ? 'Refreshing…' : 'Refresh'}
        </button>
      </PageHeader>

      <div className="officer-admin-grid">
        <section className="card" aria-labelledby="add-officer-heading">
          <div className="card-header">
            <div>
              <h2 className="card-title" id="add-officer-heading">
                <UserPlus size={16} aria-hidden="true" /> Add an officer
              </h2>
              <p className="card-subtitle">
                The account is created but not signed in. The officer signs in themselves with the
                password you set here.
              </p>
            </div>
          </div>

          <div className="card-body">
            {created && (
              <div className="form-success" role="status" aria-live="polite">
                <CheckCircle2 size={16} aria-hidden="true" />
                <div>
                  <strong>{created.name} can now sign in.</strong>
                  <p>
                    {created.email} · {departmentName(created.departmentId) ?? created.departmentId}
                  </p>
                  <p className="muted-text">
                    Give them the password you chose. It is not stored anywhere in this screen and
                    cannot be shown again.
                  </p>
                </div>
              </div>
            )}

            {submitError && !fieldErrors.email && (
              <div className="form-error" role="alert">
                <TriangleAlert size={14} aria-hidden="true" /> {submitError}
              </div>
            )}

            <form className="auth-form" onSubmit={handleSubmit} noValidate>
              <div className="form-field">
                <label htmlFor="officer-name">Full name</label>
                <input
                  id="officer-name"
                  name="name"
                  type="text"
                  autoComplete="off"
                  value={form.name}
                  onChange={handleChange}
                  aria-invalid={Boolean(fieldErrors.name)}
                  aria-describedby={fieldErrors.name ? 'officer-name-error' : undefined}
                  placeholder="Asha Pawar"
                />
                {fieldErrors.name && (
                  <p className="field-error" id="officer-name-error">
                    {fieldErrors.name}
                  </p>
                )}
              </div>

              <div className="form-field">
                <label htmlFor="officer-email">Email address</label>
                <div className="auth-input">
                  <Mail size={15} aria-hidden="true" />
                  <input
                    id="officer-email"
                    name="email"
                    type="email"
                    autoComplete="off"
                    value={form.email}
                    onChange={handleChange}
                    aria-invalid={Boolean(fieldErrors.email)}
                    aria-describedby={fieldErrors.email ? 'officer-email-error' : undefined}
                    placeholder="officer@department.example"
                  />
                </div>
                {fieldErrors.email && (
                  <p className="field-error" id="officer-email-error">
                    {fieldErrors.email}
                  </p>
                )}
              </div>

              <div className="form-field">
                <label htmlFor="officer-department">Department</label>
                <select
                  id="officer-department"
                  name="departmentId"
                  value={form.departmentId}
                  onChange={handleChange}
                  aria-invalid={Boolean(fieldErrors.departmentId)}
                  aria-describedby={
                    fieldErrors.departmentId
                      ? 'officer-department-error'
                      : 'officer-department-hint'
                  }
                  disabled={departmentsState === 'loading' || departmentsUnavailable}
                >
                  <option value="">
                    {departmentsState === 'loading'
                      ? 'Loading departments…'
                      : departmentsUnavailable
                        ? 'Departments unavailable'
                        : 'Select a department'}
                  </option>
                  {departments.map((row) => (
                    <option key={row.departmentId} value={row.departmentId}>
                      {row.departmentId} — {row.department}
                    </option>
                  ))}
                </select>
                {fieldErrors.departmentId ? (
                  <p className="field-error" id="officer-department-error">
                    {fieldErrors.departmentId}
                  </p>
                ) : (
                  <p className="field-hint" id="officer-department-hint">
                    An officer can only act on cases in this department.
                  </p>
                )}
                {departmentsUnavailable && (
                  <p className="field-error">
                    The department list could not be loaded.{' '}
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => loadDepartments(true)}
                    >
                      Try again
                    </button>
                  </p>
                )}
              </div>

              <div className="form-field">
                <label htmlFor="officer-password">Password</label>
                <div className="auth-input">
                  <input
                    id="officer-password"
                    name="password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={form.password}
                    onChange={handleChange}
                    aria-invalid={Boolean(fieldErrors.password)}
                    aria-describedby={
                      fieldErrors.password ? 'officer-password-error' : 'officer-password-hint'
                    }
                  />
                  <button
                    type="button"
                    className="auth-eye"
                    onClick={() => setShowPassword((value) => !value)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    aria-pressed={showPassword}
                  >
                    {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
                {fieldErrors.password ? (
                  <p className="field-error" id="officer-password-error">
                    {fieldErrors.password}
                  </p>
                ) : (
                  <p className="field-hint" id="officer-password-hint">
                    At least {MIN_PASSWORD} characters. The server applies the same rule.
                  </p>
                )}
              </div>

              <div className="form-field">
                <label htmlFor="officer-confirm">Confirm password</label>
                <input
                  id="officer-confirm"
                  name="confirm"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={form.confirm}
                  onChange={handleChange}
                  aria-invalid={Boolean(fieldErrors.confirm)}
                  aria-describedby={fieldErrors.confirm ? 'officer-confirm-error' : undefined}
                />
                {fieldErrors.confirm && (
                  <p className="field-error" id="officer-confirm-error">
                    {fieldErrors.confirm}
                  </p>
                )}
              </div>

              <button type="submit" className="btn btn-primary auth-submit" disabled={submitting}>
                {submitting ? 'Creating…' : 'Create officer account'}
                {!submitting && <UserPlus size={15} aria-hidden="true" />}
              </button>
            </form>
          </div>
        </section>

        <section className="card" aria-labelledby="roster-heading">
          <div className="card-header">
            <div>
              <h2 className="card-title" id="roster-heading">
                <Users size={16} aria-hidden="true" /> Current officers
              </h2>
              <p className="card-subtitle">
                {rosterState === 'ready'
                  ? `${officers.length} account${officers.length === 1 ? '' : 's'} with the officer role`
                  : 'Accounts with the officer role'}
              </p>
            </div>
          </div>

          <div className="card-body">
            {rosterState === 'loading' && (
              <p className="muted-text" role="status" aria-live="polite">
                Loading the roster…
              </p>
            )}

            {rosterState === 'failed' && (
              <div className="form-error" role="alert">
                <TriangleAlert size={14} aria-hidden="true" /> {rosterError}{' '}
                <button type="button" className="link-button" onClick={() => loadOfficers(true)}>
                  Try again
                </button>
              </div>
            )}

            {rosterState === 'ready' && officers.length === 0 && (
              <EmptyState
                icon={ShieldCheck}
                title="No officer accounts yet"
                description="Create one with the form beside this list. Until then, no one can approve a drafted resolution."
              />
            )}

            {rosterState === 'ready' && officers.length > 0 && (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">Officer</th>
                      <th scope="col">Department</th>
                      <th scope="col">Created</th>
                      <th scope="col" aria-label="Actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {officers.map((officer) => (
                      <tr key={officer.id}>
                        <td>
                          <div className="cell-title">{officer.name}</div>
                          <div className="cell-sub">{officer.email}</div>
                        </td>
                        <td className="cell-muted">
                          <span className="pill pill-soft">
                            <Building2 size={12} aria-hidden="true" />
                            {officer.departmentId ?? 'None'}
                          </span>
                          {departmentName(officer.departmentId) && (
                            <div className="cell-sub">{departmentName(officer.departmentId)}</div>
                          )}
                        </td>
                        <td className="cell-muted">
                          {officer.createdAt ? formatDateTime(officer.createdAt) : 'Unknown'}
                        </td>
                        <td>
                          {/*
                            btn-secondary + btn-sm, which is what index.css
                            actually defines. Editing is an ordinary action and
                            is styled as one - there is no destructive action
                            on this screen.
                          */}
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => startEditing(officer)}
                          >
                            <Pencil size={13} aria-hidden="true" /> Edit
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/*
              The outcome of the last edit, kept beside the roster it
              describes rather than announced and lost.
            */}
            {editNotice && (
              <div className="form-success" role="status" aria-live="polite">
                <ShieldCheck size={14} aria-hidden="true" /> {editNotice.text}
              </div>
            )}

            {/*
              THE EDITOR, INLINE AND UNDER THE ROSTER IT BELONGS TO. A separate
              modal would hide the table the admin is comparing against, and
              this screen already keeps its create form in view beside the list.
            */}
            {editing && (
              // auth-form is the class the create form beside this one uses;
              // an invented class name renders an unstyled form.
              <form className="auth-form" onSubmit={submitEdit} aria-label="Edit officer">
                <h3 className="card-title">Editing {editing.name}</h3>
                <p className="card-subtitle">
                  The password, the account id and the officer role cannot be changed here.
                </p>

                <div className="form-field">
                  <label htmlFor="edit-officer-name">Full name</label>
                  <input
                    id="edit-officer-name"
                    value={editForm.name}
                    maxLength={120}
                    onChange={(event) =>
                      setEditForm((current) => ({ ...current, name: event.target.value }))
                    }
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="edit-officer-email">Email</label>
                  <input
                    id="edit-officer-email"
                    type="email"
                    value={editForm.email}
                    maxLength={160}
                    onChange={(event) =>
                      setEditForm((current) => ({ ...current, email: event.target.value }))
                    }
                  />
                  <p className="field-hint">This is the address they sign in with.</p>
                </div>

                <div className="form-field">
                  <label htmlFor="edit-officer-department">Department</label>
                  {/*
                    THE SAME LIST THE CREATE FORM USES, loaded from the official
                    department directory - never a list typed into this file.
                    The server validates the id again on arrival.
                  */}
                  <select
                    id="edit-officer-department"
                    value={editForm.departmentId}
                    disabled={departmentsState === 'loading' || departmentsUnavailable}
                    onChange={(event) =>
                      setEditForm((current) => ({ ...current, departmentId: event.target.value }))
                    }
                  >
                    <option value="">
                      {departmentsState === 'loading'
                        ? 'Loading departments…'
                        : departmentsUnavailable
                          ? 'Departments unavailable'
                          : 'Select a department'}
                    </option>
                    {departments.map((row) => (
                      <option key={row.departmentId} value={row.departmentId}>
                        {row.departmentId} — {row.department}
                      </option>
                    ))}
                  </select>
                  <p className="field-hint">
                    Moving an officer changes which cases they can open. No complaint is moved.
                  </p>
                </div>

                {editError && (
                  <p className="field-error" role="alert">
                    {editError}
                  </p>
                )}

                <div className="form-field">
                  <button
                    type="submit"
                    className="btn btn-primary auth-submit"
                    disabled={editSaving}
                  >
                    {editSaving ? 'Saving…' : 'Save changes'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary auth-submit"
                    onClick={cancelEditing}
                    disabled={editSaving}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </div>
        </section>
      </div>

      {/*
        A DEPARTMENT CHANGE IS READ BACK BEFORE IT HAPPENS.
        It is not destructive - no complaint moves, and nothing in the record
        of what this officer has already decided changes - but it does change
        WHICH CASES THEY CAN OPEN, from their very next request. That is worth
        a sentence and a second press.
      */}
      <ConfirmDialog
        open={Boolean(pendingTransfer)}
        busy={editSaving}
        title={`Move ${pendingTransfer?.officer?.name ?? 'this officer'} to another department?`}
        consequence={
          'From their next request they will see the new department’s cases and will no longer ' +
          'be able to open the old department’s. No complaint is moved or closed, and every ' +
          'decision they have already recorded keeps the department it was made in.'
        }
        detail={
          pendingTransfer
            ? [
                pendingTransfer.officer.name,
                pendingTransfer.officer.email,
                `From: ${
                  departmentName(pendingTransfer.officer.departmentId) ??
                  pendingTransfer.officer.departmentId ??
                  'No department'
                }`,
                `To: ${departmentName(pendingTransfer.to) ?? pendingTransfer.to ?? 'No department'}`,
              ].join('\n')
            : null
        }
        confirmLabel="Move officer"
        cancelLabel="Keep department"
        tone="primary"
        onCancel={() => setPendingTransfer(null)}
        onConfirm={saveEdit}
      />
    </div>
  )
}
