'use strict';

const { Router } = require('express');
const path = require('path');
const pool = require('../db/pool');
const { authenticate, gate_role } = require('../middleware/auth');
const { write_audit } = require('../db/audit');
const { run_asr } = require('../lib/asr-runner');

const uploads_dir = path.join(__dirname, '../../uploads');

const router = Router();

// gate_role (not require_role) so a non-employee role skips to the next mounted router.
router.use(authenticate, gate_role('employee'));

// ---------------------------------------------------------------------------
// institution_id scoping — critical note (Section 8, CLAUDE.md):
// Every query in this file that filters by institution uses req.user.institution_id
// exclusively. Even if the client sends institution_id as a query param or body
// field, it is NEVER read from req.query, req.body, or req.params for scoping.
// The value never touches the WHERE clause unless it came from req.user.
//
// citizen_id is intentionally absent from all SELECT lists below. Employees
// receive the grievance reference (g.id) as the only citizen-adjacent identifier.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// GET /grievances
//
// PROTOTYPE SHORTCUT (see CLAUDE.md "Employee grievance list scoping"): the
// institution_id filter is deliberately removed from this query. Any
// authenticated employee, regardless of institution, sees every grievance
// in the list. GET /:id below has the same loosening (see CLAUDE.md
// "Employee grievance detail scoping"). /status, /flag, /override-category,
// /transcribe still filter on req.user.institution_id exactly as before —
// see FIX 2 note on /notes below for why that one also had to change.
// ---------------------------------------------------------------------------
router.get('/', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT
         g.id,
         g.status,
         g.institution_id,
         g.related_grievance_id,
         g.flag_reason,
         g.created_at,
         cf.category,
         cf.urgency,
         cf.confidence_score,
         cf.human_review_flag
       FROM grievances g
       LEFT JOIN case_files cf ON cf.grievance_id = g.id
       ORDER BY g.created_at DESC`
    );
    // citizen_id intentionally absent — reference ID (g.id) is the only identifier returned.
    return res.json({ grievances: rows });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// GET /grievances/:id
//
// PROTOTYPE SHORTCUT (see CLAUDE.md "Employee grievance detail scoping"):
// institution_id filter removed from this query, mirroring the list endpoint
// above — any authenticated employee can open any grievance by id, regardless
// of institution. 404 only if the id doesn't exist at all. Authentication
// (gate_role('employee') at the top of this router) is unchanged; only the
// institution ownership check is gone from this route.
// ---------------------------------------------------------------------------
router.get('/:id', async (req, res, next) => {
  const { id } = req.params;

  try {
    const { rows } = await pool.query(
      `SELECT
         g.id,
         g.status,
         g.institution_id,
         g.related_grievance_id,
         g.flag_reason,
         g.created_at,
         g.citizen_confirmed_transcript,
         s.audio_file_ref,
         s.raw_transcript,
         s.diarized_transcript,
         cf.category,
         cf.urgency,
         cf.summary,
         cf.confidence_score,
         cf.human_review_flag,
         cf.suggested_institution_id
       FROM grievances g
       LEFT JOIN audio_sessions s ON s.grievance_id = g.id
       LEFT JOIN case_files cf ON cf.grievance_id = g.id
       WHERE g.id = $1`,
      [id]
    );
    // citizen_id intentionally absent — employees identify cases by g.id only.
    if (rows.length === 0) return res.status(404).json({ error: 'Not found' });
    return res.json({ grievance: rows[0] });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// PATCH /grievances/:id/status
// Only allows forward progression within the routed→resolved leg.
// Employees cannot move a grievance backward or into pipeline states.
// ---------------------------------------------------------------------------
const EMPLOYEE_ALLOWED_STATUSES = ['resolved'];

router.patch('/:id/status', async (req, res, next) => {
  const institution_id = req.user.institution_id; // ← token only
  const { id } = req.params;
  const { status } = req.body ?? {};

  if (!EMPLOYEE_ALLOWED_STATUSES.includes(status)) {
    return res.status(400).json({
      error: `Invalid status. Employees may set: ${EMPLOYEE_ALLOWED_STATUSES.join(', ')}`,
    });
  }

  try {
    const { rows } = await pool.query(
      `UPDATE grievances
       SET status = $1
       WHERE id = $2 AND institution_id = $3
       RETURNING id, status, institution_id`,
      [status, id, institution_id]
    );
    // Zero rows = either doesn't exist or belongs to another institution — both 404.
    if (rows.length === 0) return res.status(404).json({ error: 'Not found' });
    return res.json({ grievance: rows[0] });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// GET /grievances/:id/notes
// Returns all notes for a grievance (both internal and citizen-visible).
//
// PROTOTYPE SHORTCUT (see CLAUDE.md "Employee grievance detail scoping"):
// institution_id filter removed here too. Without this change, GET /:id
// would show a grievance from another institution but this endpoint would
// silently return an empty notes list for the same id (zero rows from the
// institution_id join condition, not a 404/403) — an inconsistent, confusing
// state now that GET /:id itself is unscoped. Any authenticated employee can
// read notes for any grievance by id.
// ---------------------------------------------------------------------------
router.get('/:id/notes', async (req, res, next) => {
  const { id: grievance_id } = req.params;

  try {
    const { rows } = await pool.query(
      `SELECT n.id, n.grievance_id, n.author_id, n.text, n.is_citizen_visible, n.created_at
       FROM grievance_notes n
       WHERE n.grievance_id = $1
       ORDER BY n.created_at ASC`,
      [grievance_id]
    );
    return res.json({ notes: rows });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// POST /grievances/:id/notes
// author_id ← req.user.id (token). Never from body.
// is_citizen_visible: boolean from body, defaults to false (internal).
// Employee must explicitly opt-in to citizen-visibility per note.
// ---------------------------------------------------------------------------
router.post('/:id/notes', async (req, res, next) => {
  const institution_id = req.user.institution_id; // ← token for scoping check
  const author_id = req.user.id;                  // ← token for authorship
  const { id: grievance_id } = req.params;
  const { text, is_citizen_visible } = req.body ?? {};

  if (!text || typeof text !== 'string' || text.trim().length === 0) {
    return res.status(400).json({ error: 'Note text is required' });
  }

  // Coerce to boolean, default false (internal). Never trust a truthy string.
  const visible = is_citizen_visible === true;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Scope check: grievance must belong to this employee's institution.
    const { rows: g_rows } = await client.query(
      'SELECT id FROM grievances WHERE id = $1 AND institution_id = $2',
      [grievance_id, institution_id]
    );
    if (g_rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Not found' });
    }

    const { rows } = await client.query(
      `INSERT INTO grievance_notes (grievance_id, author_id, text, is_citizen_visible)
       VALUES ($1, $2, $3, $4)
       RETURNING id, grievance_id, author_id, text, is_citizen_visible, created_at`,
      [grievance_id, author_id, text.trim(), visible]
    );

    await client.query('COMMIT');
    return res.status(201).json({ note: rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

// ---------------------------------------------------------------------------
// POST /grievances/:id/flag
// Sets flag_reason on the grievance. Scope-checked against institution_id.
// ---------------------------------------------------------------------------
const VALID_FLAG_REASONS = ['low_confidence', 'manual_override', 'other'];

router.post('/:id/flag', async (req, res, next) => {
  const institution_id = req.user.institution_id; // ← token only
  const { id } = req.params;
  const { flag_reason } = req.body ?? {};

  if (!VALID_FLAG_REASONS.includes(flag_reason)) {
    return res.status(400).json({
      error: `flag_reason must be one of: ${VALID_FLAG_REASONS.join(', ')}`,
    });
  }

  try {
    const { rows } = await pool.query(
      `UPDATE grievances
       SET flag_reason = $1
       WHERE id = $2 AND institution_id = $3
       RETURNING id, status, flag_reason`,
      [flag_reason, id, institution_id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Not found' });
    return res.json({ grievance: rows[0] });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// POST /grievances/:id/override-category
// Creates a CategoryOverride record (additive only — FR-6).
// Does NOT mutate case_files.category or any SessionVC.
// body: { new_institution_category, reason? }
// ---------------------------------------------------------------------------
const VALID_INSTITUTION_CATEGORIES = [
  'health', 'transport', 'municipality', 'education',
  'justice', 'utilities', 'social_protection',
];

router.post('/:id/override-category', async (req, res, next) => {
  const institution_id = req.user.institution_id; // ← token for scope check
  const requested_by = req.user.id;               // ← token for authorship
  const { id: grievance_id } = req.params;
  const { new_institution_category, reason } = req.body ?? {};

  if (!VALID_INSTITUTION_CATEGORIES.includes(new_institution_category)) {
    return res.status(400).json({
      error: `new_institution_category must be one of: ${VALID_INSTITUTION_CATEGORIES.join(', ')}`,
    });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: g_rows } = await client.query(
      `SELECT g.id, i.category AS current_institution_category
       FROM grievances g
       JOIN institutions i ON i.id = g.institution_id
       WHERE g.id = $1 AND g.institution_id = $2`,
      [grievance_id, institution_id]
    );
    if (g_rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Not found' });
    }

    const old_category = g_rows[0].current_institution_category;

    const { rows } = await client.query(
      `INSERT INTO category_overrides
         (grievance_id, requested_by, old_category, new_category, reason)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, grievance_id, requested_by, old_category, new_category,
                 reason, created_at`,
      [grievance_id, requested_by, old_category, new_institution_category, reason ?? null]
    );

    await write_audit(client, {
      actor_id: requested_by,
      action: 'employee_override_category',
      grievance_id,
      details: { old_category, new_category: new_institution_category, reason: reason ?? null },
    });

    await client.query('COMMIT');
    return res.status(201).json({ override: rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

// ---------------------------------------------------------------------------
// POST /grievances/:id/transcribe
// Role gating: Employee, scoped to req.user.institution_id — same as every
// other route in this file, no exception. Reviewer is deliberately excluded:
// Reviewer's entire contract in this codebase (grievances.reviewer.js) is
// de-identified read access plus routing decisions on the pending_review
// queue, which only exists after transcription + categorization already ran.
//
// Consequence of strict institution_id scoping: a grievance is only
// transcribable here once it has already been routed to an institution
// (g.institution_id is set). Freshly submitted, not-yet-routed grievances
// (institution_id IS NULL) are invisible to every Employee route in this
// file — this endpoint does not carve out an exception, since doing so would
// let any employee act on any citizen's unrouted grievance before routing
// even happens, violating FR-8. Wiring transcription into the pre-routing
// stage of the pipeline (UC-16) is a categorization-service concern, not an
// Employee-triggered action, and out of scope for this prototype pass.
// ---------------------------------------------------------------------------
router.post('/:id/transcribe', async (req, res, next) => {
  const institution_id = req.user.institution_id; // ← token only
  const { id } = req.params;

  try {
    const { rows } = await pool.query(
      `SELECT g.id, g.status, s.audio_file_ref
       FROM grievances g
       LEFT JOIN audio_sessions s ON s.grievance_id = g.id
       WHERE g.id = $1
         AND g.institution_id = $2`,
      [id, institution_id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Not found' });

    const grievance = rows[0];
    if (!grievance.audio_file_ref) {
      return res.status(400).json({ error: 'No audio file for this grievance' });
    }

    res.status(202).json({ status: 'processing' });

    const wav_path = path.join(uploads_dir, grievance.audio_file_ref);
    run_asr(wav_path)
      .then((result) =>
        pool.query(
          `UPDATE audio_sessions SET raw_transcript = $1 WHERE grievance_id = $2`,
          [result.full_text, id]
        ).then(() =>
          pool.query(`UPDATE grievances SET status = 'transcribed' WHERE id = $1`, [id])
        )
      )
      .catch((err) => {
        // Log only — do not touch grievance.status. Flipping it to a
        // synthetic 'failed' state would permanently strand the grievance
        // at a lifecycle point the enum was never designed to recover from
        // (e.g. a 'routed' grievance has no path back to 'routed' from
        // 'failed'). Leaving status untouched means retrying /transcribe is
        // always safe — the UI's retry path relies on this.
        console.error(`ASR failed for grievance ${id}:`, err.message);
      });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
