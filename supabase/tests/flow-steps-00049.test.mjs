// Migration 00049 (save an email flow's steps in one transaction), run as real SQL in PGlite.
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyMigration, loadPGlite, openDatabase } from './pglite-harness.mjs'

const PGlite = await loadPGlite()
if (!PGlite) test('migration 00049 (skipped: PGlite is not installed)', { skip: true }, () => {})

if (PGlite) {
  const db = await openDatabase(PGlite)
  const SLUG = 'test_flow'
  await db.query(`INSERT INTO email_flows (slug, name, trigger, stream, status) VALUES ($1, 'Test flow', 'order_placed', 'transactional', 'draft')`, [SLUG])
  const step = (subject, extra = {}) => ({ id: null, delay_hours: 24, subject, preheader: null, blocks: [{ type: 'text', text: subject }], list_slug: null, exit_if: null, is_active: true, ...extra })
  const save = async (steps, slug = SLUG, expected = 'draft') => (await db.query(`SELECT * FROM email_flow_replace_steps($1, $2::jsonb, $3)`, [slug, JSON.stringify(steps), expected])).rows
  const current = async () => (await db.query(`SELECT id, step_order, subject, delay_hours, is_active FROM email_flow_steps WHERE flow_slug = $1 ORDER BY step_order`, [SLUG])).rows

  test('new steps are saved in the order given, numbered from 1', async () => {
    const saved = await save([step('Welcome'), step('Day 3'), step('Day 7')])
    assert.deepEqual(saved.map((s) => [s.step_order, s.subject]), [[1, 'Welcome'], [2, 'Day 3'], [3, 'Day 7']])
  })

  test('adding a step to a flow that already has steps works (this failed every time before)', async () => {
    const before = await current()
    const saved = await save([...before.map((s) => step(s.subject, { id: s.id })), step('Day 14')])
    assert.deepEqual(saved.map((s) => [s.step_order, s.subject]), [[1, 'Welcome'], [2, 'Day 3'], [3, 'Day 7'], [4, 'Day 14']])
    assert.deepEqual(saved.slice(0, 3).map((s) => s.id), before.map((s) => s.id), 'kept steps keep their ids, so sent emails stay linked')
  })

  test('steps can be reordered, edited and removed in one save', async () => {
    const [welcome, day3, day7, day14] = await current()
    const saved = await save([step('Day 7, moved first', { id: day7.id, delay_hours: 1 }), step('Welcome', { id: welcome.id, is_active: false }), step('Brand new')])
    assert.deepEqual(saved.map((s) => [s.step_order, s.subject, s.is_active]), [[1, 'Day 7, moved first', true], [2, 'Welcome', false], [3, 'Brand new', true]])
    assert.equal(saved[0].id, day7.id)
    assert.equal(saved[0].delay_hours, 1)
    const gone = (await db.query(`SELECT count(*)::int AS c FROM email_flow_steps WHERE id = ANY($1)`, [[day3.id, day14.id]])).rows[0].c
    assert.equal(gone, 0)
  })

  test('a save that fails partway changes nothing at all', async () => {
    const before = await current()
    const bad = [step('Fine'), step('Broken', { exit_if: 'not_a_real_rule' }), step('Never reached')]
    await assert.rejects(() => save(bad))
    assert.deepEqual(await current(), before, 'no step deleted, moved or added')
    await assert.rejects(() => save([step('Too long a wait', { delay_hours: -5 })]))
    assert.deepEqual(await current(), before)
  })

  test('an id from another flow, or one that does not exist, is treated as a new step, never as a way to edit elsewhere', async () => {
    await db.query(`INSERT INTO email_flows (slug, name, trigger, stream, status) VALUES ('other_flow', 'Other', 'order_placed', 'transactional', 'draft')`)
    const [other] = await save([step('Belongs to the other flow')], 'other_flow')
    const saved = await save([step('Mine', { id: other.id }), step('Ghost', { id: '00000000-0000-4000-8000-000000000000' })])
    assert.equal(saved.length, 2)
    assert.notEqual(saved[0].id, other.id)
    const untouched = (await db.query(`SELECT subject, flow_slug FROM email_flow_steps WHERE id = $1`, [other.id])).rows[0]
    assert.deepEqual(untouched, { subject: 'Belongs to the other flow', flow_slug: 'other_flow' })
  })

  test('an empty list clears the flow; an unknown flow or a non-list is refused', async () => {
    assert.deepEqual(await save([]), [])
    assert.deepEqual(await current(), [])
    await assert.rejects(() => save([step('x')], 'no_such_flow'), /not found/)
    await assert.rejects(() => db.query(`SELECT * FROM email_flow_replace_steps($1, $2::jsonb, 'draft')`, [SLUG, '{"not":"a list"}']), /JSON array/)
  })

  test('final check 8: steps are saved only if the flow is still in the status the save was checked under', async () => {
    await save([step('Welcome')])
    const flowRow = async () => (await db.query(`SELECT status, updated_at FROM email_flows WHERE slug = $1`, [SLUG])).rows[0]
    const before = (await flowRow()).updated_at
    await db.query(`UPDATE email_flows SET status = 'active' WHERE slug = $1`, [SLUG])
    // Checked as a draft (no live checks), but activated in the meantime: refused, whoever saves.
    await assert.rejects(() => save([step('Unchecked copy')], SLUG, 'draft'), (err) => err.code === '55000')
    assert.deepEqual((await current()).map((s) => s.subject), ['Welcome'], 'nothing changed')
    // Checked as live: saved.
    assert.deepEqual((await save([step('Checked live copy')], SLUG, 'active')).map((s) => s.subject), ['Checked live copy'])
    assert.ok((await flowRow()).updated_at > before, 'a save marks the flow changed, so an activation checked against older steps is refused')
    await db.query(`UPDATE email_flows SET status = 'draft' WHERE slug = $1`, [SLUG])
    await assert.rejects(() => save([step('x')], SLUG, 'active'), (err) => err.code === '55000', 'and the other way round')
  })

  test('only the service role may call it, and the migration can run again', async () => {
    await applyMigration(db, '00049_email_flow_steps_atomic.sql')
    const allowed = async (role) => (await db.query(`SELECT has_function_privilege($1, 'email_flow_replace_steps(text, jsonb, text)', 'EXECUTE') AS ok`, [role])).rows[0].ok
    assert.deepEqual([await allowed('service_role'), await allowed('anon'), await allowed('authenticated')], [true, false, false])
  })
}
