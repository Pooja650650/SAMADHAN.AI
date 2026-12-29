import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

// ---------------------------------------------------------------------------
// The admin's officer-account screen, read as source.
//
// There is no DOM in this suite and no browser: these are STATIC assertions,
// in the style every other *Ui.test.js here uses. They cannot prove the screen
// looks right. What they can prove is that the screen EDITS and does not
// DELETE, that the department list comes from the directory rather than from a
// list typed into the component, and that a transfer is read back before it
// happens - which is the part that would matter if it were wrong.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const read = (relative) => fs.readFileSync(path.join(repoRoot, relative), 'utf8')

const page = read('src/pages/OfficerManagement.jsx')
const client = read('src/api/client.js')

describe('officer management: NO DELETION IS OFFERED HERE', () => {
  it('THE ADMIN DASHBOARD EXPOSES NO ACCOUNT DELETION', () => {
    assert.ok(!/api\.deleteOfficer/.test(page), 'the page must not call the delete endpoint')
    assert.ok(!/Remove permanently/i.test(page))
    assert.ok(!/Trash2/.test(page), 'and must not even import the icon for it')
  })

  it('and no destructive call of any kind remains on this screen', () => {
    const deletes = page.match(/api\.delete[A-Za-z]*\(/g) ?? []
    assert.deepEqual(deletes, [], 'no delete wrapper may be called from this page')
    assert.ok(!/method:\s*'DELETE'/.test(page))
  })
})

describe('officer management: the client wrapper', () => {
  it('PATCHes the officer endpoint, with the id encoded', () => {
    assert.match(client, /updateOfficer:\s*\(id,\s*payload\)\s*=>/)
    assert.match(client, /\/officers\/\$\{encodeURIComponent\(id\)\}/)
    assert.match(client, /method:\s*'PATCH'/)
  })
})

describe('officer management: the edit action', () => {
  it('EVERY OFFICER ROW OFFERS IT', () => {
    assert.match(page, /startEditing\(officer\)/)
    assert.match(page, /Edit/)
  })

  it('the editor is prefilled from the officer it was opened on', () => {
    const starter = page.slice(page.indexOf('const startEditing'), page.indexOf('const cancelEditing'))
    assert.match(starter, /name:\s*officer\.name/)
    assert.match(starter, /email:\s*officer\.email/)
    assert.match(starter, /departmentId:\s*officer\.departmentId/)
  })

  it('EDITS NAME, EMAIL AND DEPARTMENT, AND NOTHING ELSE', () => {
    const save = page.slice(page.indexOf('const saveEdit'), page.indexOf('const submitEdit'))
    assert.match(save, /payload\.name/)
    assert.match(save, /payload\.email/)
    assert.match(save, /payload\.departmentId/)
    // The three things the server will not read either way.
    assert.ok(!/payload\.role/.test(save))
    assert.ok(!/payload\.password/.test(save))
    assert.ok(!/payload\.id\b/.test(save))
  })

  it('and sends only what actually changed', () => {
    const save = page.slice(page.indexOf('const saveEdit'), page.indexOf('const submitEdit'))
    // Re-saving an unchanged email must not be sent, or it would collide with
    // the officer's own address.
    assert.match(save, /!==\s*\(editing\.email/)
    assert.match(save, /Object\.keys\(payload\)\.length === 0/)
  })
})

describe('officer management: the department list is the official one', () => {
  it('COMES FROM THE DIRECTORY, NOT FROM A LIST IN THIS FILE', () => {
    const editor = page.slice(page.indexOf('aria-label="Edit officer"'))
    assert.match(editor, /departments\.map\(\(row\)\s*=>/)
    assert.match(editor, /row\.departmentId/)
    assert.match(editor, /row\.department\b/)
  })

  it('and no department id or name is hardcoded anywhere on the page', () => {
    assert.ok(!/'D0\d\d?'/.test(page), 'no literal department id')
    assert.ok(!/Public Works|Water Board|Municipal Sanitation/.test(page))
  })
})

describe('officer management: a transfer is confirmed, a spelling fix is not', () => {
  it('A DEPARTMENT CHANGE OPENS A CONFIRMATION FIRST', () => {
    const submit = page.slice(page.indexOf('const submitEdit'), page.indexOf('const loadDepartments'))
    assert.match(submit, /editForm\.departmentId !== \(editing\.departmentId/)
    assert.match(submit, /setPendingTransfer/)
  })

  it('and a name-only change saves without one', () => {
    const submit = page.slice(page.indexOf('const submitEdit'), page.indexOf('const loadDepartments'))
    assert.match(submit, /saveEdit\(\)/)
  })

  it('THE DIALOG SAYS WHAT A TRANSFER DOES AND DOES NOT DO', () => {
    const dialog = page.slice(page.indexOf('<ConfirmDialog'))
    assert.match(dialog, /pendingTransfer/)
    // The promise this whole feature rests on.
    assert.match(dialog, /No complaint is moved/i)
    assert.match(dialog, /decision/i)
    // And the real consequence, stated.
    assert.match(dialog, /no longer/i)
  })

  it('it names both the officer and both departments', () => {
    const dialog = page.slice(page.indexOf('<ConfirmDialog'))
    assert.match(dialog, /pendingTransfer\.officer\.name/)
    assert.match(dialog, /pendingTransfer\.officer\.email/)
    assert.match(dialog, /From:/)
    assert.match(dialog, /To:/)
  })

  it('and it is not styled as a destructive action, because it is not one', () => {
    const dialog = page.slice(page.indexOf('<ConfirmDialog'))
    assert.match(dialog, /tone="primary"/)
    assert.ok(!/tone="danger"/.test(dialog))
  })
})

describe('officer management: what happens after', () => {
  it('a success reloads the roster, so the table matches the database', () => {
    const save = page.slice(page.indexOf('const saveEdit'), page.indexOf('const submitEdit'))
    assert.match(save, /await api\.updateOfficer\(editing\.id, payload\)/)
    assert.match(save, /await loadOfficers\(\)/)
  })

  it("A REFUSAL IS SHOWN TO THE ADMIN, NOT SWALLOWED", () => {
    const save = page.slice(page.indexOf('const saveEdit'), page.indexOf('const submitEdit'))
    assert.match(save, /catch/)
    // The server's own sentence - which is what explains a 409 duplicate email
    // or an unknown department - rather than a generic replacement.
    assert.match(save, /caught\?\.message/)
    assert.match(save, /setEditError/)
  })

  it('and the form reports that it is working, so it cannot be submitted twice', () => {
    assert.match(page, /disabled=\{editSaving\}/)
    assert.match(page, /busy=\{editSaving\}/)
  })
})

describe('officer management: creation and listing are untouched', () => {
  it('the create form still posts through the same wrapper', () => {
    assert.match(page, /api\.createOfficer\(/)
    assert.match(client, /createOfficer:\s*\(payload\)\s*=>/)
  })

  it('and the roster still loads through listOfficers', () => {
    assert.match(page, /api\s*\n?\s*\.listOfficers\(\)/)
  })
})
