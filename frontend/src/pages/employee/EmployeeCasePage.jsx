import { useEffect, useRef, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Card, Button, StatusBadge, ReportIssueModal } from '../../components/ui';
import { useAuth } from '../../context/AuthContext';
import { api_request } from '../../api/client';
import styles from './EmployeeCasePage.module.css';

function BackArrow() {
  return (
    <svg className={styles.back_arrow} width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path d="M9 2L4 7l5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function EmployeeCasePage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { token } = useAuth();
  const { t, i18n } = useTranslation();

  const [grievance, set_grievance] = useState(null);
  const [notes, set_notes] = useState([]);
  const [loading, set_loading] = useState(true);
  const [error, set_error] = useState('');

  // Flag/report state
  const [show_flag_modal, set_show_flag_modal] = useState(false);

  // Status action
  const [resolving, set_resolving] = useState(false);
  const [resolve_msg, set_resolve_msg] = useState('');
  const [resolve_err, set_resolve_err] = useState('');

  // Note form
  const [note_text, set_note_text] = useState('');
  const [note_visible, set_note_visible] = useState(false);
  const [note_submitting, set_note_submitting] = useState(false);
  const [note_err, set_note_err] = useState('');
  const [notes_loading, set_notes_loading] = useState(false);

  // Transcription trigger + poll state. Grievances have no dedicated
  // "processing" status value, so the in-progress state is tracked
  // client-side. Backend no longer flips grievance.status to 'failed' on ASR
  // failure (see asr-runner.js / grievances.employee.js — failure is logged
  // server-side only, status is left untouched so a stuck grievance is always
  // retryable). So there is no status value to poll for on failure; instead
  // we cap the number of polls. CPU inference on short clips can take ~3-5
  // minutes, so the cap is generous (6 minutes) and, on expiry, does NOT
  // claim failure — transcribe_timeout just stops polling and tells the
  // employee to check back / refresh; transcribe_error is reserved for the
  // POST to /transcribe itself failing.
  const [transcribing, set_transcribing] = useState(false);
  const [transcribe_error, set_transcribe_error] = useState(false);
  const [transcribe_timeout, set_transcribe_timeout] = useState(false);
  const poll_ref = useRef(null);
  const poll_count_ref = useRef(0);
  const MAX_TRANSCRIBE_POLLS = 36; // 36 * 10s = 6 minutes

  function stop_polling() {
    if (poll_ref.current) {
      clearInterval(poll_ref.current);
      poll_ref.current = null;
    }
  }

  function start_polling() {
    stop_polling();
    poll_count_ref.current = 0;
    poll_ref.current = setInterval(async () => {
      try {
        const { data } = await api_request(`/grievances/${id}`, { token });
        set_grievance(data.grievance);
        if (data.grievance?.raw_transcript || data.grievance?.diarized_transcript) {
          set_transcribing(false);
          stop_polling();
          return;
        }
      } catch {
        // transient poll failure — keep polling, the next tick may succeed
      }

      poll_count_ref.current += 1;
      if (poll_count_ref.current >= MAX_TRANSCRIBE_POLLS) {
        set_transcribing(false);
        set_transcribe_timeout(true);
        stop_polling();
      }
    }, 10000);
  }

  async function handle_transcribe() {
    set_transcribe_error(false);
    set_transcribe_timeout(false);
    set_transcribing(true);
    try {
      await api_request(`/grievances/${id}/transcribe`, { method: 'POST', token });
      start_polling();
    } catch {
      set_transcribing(false);
      set_transcribe_error(true);
    }
  }

  async function handle_manual_refresh() {
    try {
      const { data } = await api_request(`/grievances/${id}`, { token });
      set_grievance(data.grievance);
      if (data.grievance?.raw_transcript || data.grievance?.diarized_transcript) {
        set_transcribe_timeout(false);
      }
    } catch {
      // leave the timeout notice up — the employee can retry the button again
    }
  }

  useEffect(() => stop_polling, []);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    Promise.all([
      api_request(`/grievances/${id}`, { token }),
      api_request(`/grievances/${id}/notes`, { token }),
    ])
      .then(([g_res, n_res]) => {
        if (!cancelled) {
          set_grievance(g_res.data.grievance);
          set_notes(n_res.data.notes ?? []);
          set_loading(false);
        }
      })
      .catch(() => {
        if (!cancelled) { set_error(t('employee.case_error')); set_loading(false); }
      });
    return () => { cancelled = true; };
  }, [id, token]);

  const locale = i18n.language === 'ar' ? 'ar-MA' : 'fr-FR';
  function fmt_date(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleDateString(locale, {
      day: '2-digit', month: 'long', year: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });
  }

  async function handle_resolve() {
    set_resolve_err('');
    set_resolving(true);
    try {
      const { data } = await api_request(`/grievances/${id}/status`, {
        method: 'PATCH',
        token,
        body: { status: 'resolved' },
      });
      set_grievance((prev) => ({ ...prev, status: data.grievance.status }));
      set_resolve_msg(t('employee.case_resolved_msg'));
    } catch (err) {
      set_resolve_err(t('employee.case_resolve_err'));
    } finally {
      set_resolving(false);
    }
  }

  async function handle_note_submit(e) {
    e.preventDefault();
    if (!note_text.trim()) return;
    set_note_err('');
    set_note_submitting(true);
    try {
      const { data } = await api_request(`/grievances/${id}/notes`, {
        method: 'POST',
        token,
        body: { text: note_text.trim(), is_citizen_visible: note_visible },
      });
      set_notes((prev) => [...prev, data.note]);
      set_note_text('');
      set_note_visible(false);
    } catch {
      set_note_err(t('employee.case_note_err'));
    } finally {
      set_note_submitting(false);
    }
  }

  const g = grievance;
  const already_resolved = g?.status === 'resolved';

  return (
    <div className={styles.page}>
      <div className={styles.back_row}>
        <button type="button" className={styles.back_btn} onClick={() => navigate('/employee/dashboard')}>
          <BackArrow />
          {t('employee.case_back')}
        </button>
      </div>

      {show_flag_modal && (
        <ReportIssueModal
          token={token}
          grievance_id={id}
          onClose={() => set_show_flag_modal(false)}
        />
      )}

      {loading && <p className={styles.loading}>{t('employee.case_loading')}</p>}
      {error && <p className={styles.error_msg} role="alert">{error}</p>}

      {!loading && !error && g && (
        <div className={styles.sections}>

          {/* ── Case header ── */}
          <div className={styles.case_header}>
            <div className={styles.case_header_left}>
              <h1 className={styles.case_title}>
                {t('employee.case_title')}
                <span className={styles.case_ref}>{g.id.slice(0, 8).toUpperCase()}</span>
              </h1>
              <StatusBadge status={g.status} />
            </div>
            <button
              type="button"
              className={styles.flag_link}
              onClick={() => set_show_flag_modal(true)}
            >
              {t('flag.btn_label')}
            </button>
          </div>

          {/* ── Info card ── */}
          <Card>
            <dl className={styles.fields}>
              <div className={styles.field}>
                <dt>{t('employee.case_submitted_label')}</dt>
                <dd>{fmt_date(g.created_at)}</dd>
              </div>
              <div className={styles.field}>
                <dt>{t('employee.case_category_label')}</dt>
                <dd>{g.category ?? '—'}</dd>
              </div>
              {g.urgency && (
                <div className={styles.field}>
                  <dt>{t('employee.case_urgency_label')}</dt>
                  <dd>
                    <span className={`${styles.urgency_chip} ${styles[`urgency_${g.urgency}`]}`}>
                      {g.urgency}
                    </span>
                  </dd>
                </div>
              )}
              {g.summary && (
                <div className={`${styles.field} ${styles.field_full}`}>
                  <dt>{t('citizen.detail_summary_label')}</dt>
                  <dd className={styles.summary}>{g.summary}</dd>
                </div>
              )}
            </dl>
          </Card>

          {/* ── Transcript ──
              State machine (FIX 4):
              - no audio at all             → "No audio submitted"
              - audio, no transcript yet    → Transcribe button / spinner while polling
              - transcript, not confirmed   → text + "Pending citizen confirmation"
              - transcript, confirmed       → text + "✓ Citizen confirmed" badge, no button
          */}
          <Card title={t('employee.case_section_transcript')}>
            {!g.audio_file_ref && (
              <p className={styles.muted_italic}>{t('employee.case_no_audio')}</p>
            )}

            {g.audio_file_ref && !g.raw_transcript && !g.diarized_transcript && transcribing && (
              <p className={styles.transcribe_status}>
                <span className={styles.transcribe_spinner} aria-hidden="true" />
                {t('transcribe.in_progress')}
              </p>
            )}

            {g.audio_file_ref && !g.raw_transcript && !g.diarized_transcript
              && !transcribing && transcribe_timeout && (
              <div className={styles.transcribe_row}>
                <p className={styles.transcribe_status}>{t('transcribe.timeout_msg')}</p>
                <Button variant="secondary" size="sm" onClick={handle_manual_refresh}>
                  {t('transcribe.refresh_btn')}
                </Button>
              </div>
            )}

            {g.audio_file_ref && !g.raw_transcript && !g.diarized_transcript
              && !transcribing && !transcribe_timeout && (
              <div className={styles.transcribe_row}>
                <Button variant="secondary" size="sm" onClick={handle_transcribe}>
                  {transcribe_error ? t('transcribe.retry_btn') : t('transcribe.btn_label')}
                </Button>
                {transcribe_error && (
                  <p className={styles.action_error} role="alert">{t('transcribe.failed')}</p>
                )}
              </div>
            )}

            {(g.raw_transcript || g.diarized_transcript) && (
              <>
                <pre className={`${styles.transcript} ${styles.transcript_rtl}`} dir="rtl">
                  {g.diarized_transcript ?? g.raw_transcript}
                </pre>
                {g.citizen_confirmed_transcript ? (
                  <span className={styles.confirmed_badge}>
                    {t('transcribe.confirmed_badge')}
                  </span>
                ) : (
                  <p className={styles.pending_confirmation_note}>
                    {t('transcribe.pending_confirmation_note')}
                  </p>
                )}
              </>
            )}
          </Card>

          {/* ── Status action ── */}
          <Card title={t('employee.case_section_status')}>
            {already_resolved ? (
              <p className={styles.resolved_note}>{t('employee.case_already_resolved')}</p>
            ) : (
              <div className={styles.action_area}>
                {resolve_msg && <p className={styles.success_msg}>{resolve_msg}</p>}
                {resolve_err && <p className={styles.action_error} role="alert">{resolve_err}</p>}
                {!resolve_msg && (
                  <Button
                    type="button"
                    variant="primary"
                    disabled={resolving}
                    onClick={handle_resolve}
                  >
                    {resolving ? t('employee.case_resolving') : t('employee.case_resolve_btn')}
                  </Button>
                )}
              </div>
            )}
          </Card>

          {/* ── Notes ── */}
          <Card title={t('employee.case_section_notes')}>
            {/* Existing notes */}
            {notes.length === 0 ? (
              <p className={styles.notes_empty}>{t('employee.case_notes_empty')}</p>
            ) : (
              <ul className={styles.notes_list}>
                {notes.map((note) => (
                  <li key={note.id} className={styles.note_item}>
                    <div className={styles.note_header}>
                      <span className={styles.note_date}>{fmt_date(note.created_at)}</span>
                      <span className={`${styles.visibility_badge} ${note.is_citizen_visible ? styles.badge_public : styles.badge_internal}`}>
                        {note.is_citizen_visible
                          ? t('employee.case_note_public_badge')
                          : t('employee.case_note_internal_badge')}
                      </span>
                    </div>
                    <p className={styles.note_text}>{note.text}</p>
                  </li>
                ))}
              </ul>
            )}

            {/* Add note form */}
            <form onSubmit={handle_note_submit} className={styles.note_form} noValidate>
              <textarea
                className={styles.note_textarea}
                rows={3}
                value={note_text}
                onChange={(e) => set_note_text(e.target.value)}
                placeholder={t('employee.case_note_placeholder')}
                disabled={note_submitting}
              />

              {/* Visibility toggle — internal is default, citizen-visible requires explicit opt-in */}
              <label className={styles.visibility_toggle}>
                <input
                  type="checkbox"
                  className={styles.visibility_checkbox}
                  checked={note_visible}
                  onChange={(e) => set_note_visible(e.target.checked)}
                  disabled={note_submitting}
                />
                {t('employee.case_note_visible_label')}
              </label>

              {note_err && <p className={styles.note_err} role="alert">{note_err}</p>}

              <div className={styles.note_actions}>
                <Button
                  type="submit"
                  variant="secondary"
                  size="sm"
                  disabled={note_submitting || !note_text.trim()}
                >
                  {note_submitting ? t('employee.case_note_submitting') : t('employee.case_note_submit')}
                </Button>
              </div>
            </form>
          </Card>

        </div>
      )}
    </div>
  );
}
