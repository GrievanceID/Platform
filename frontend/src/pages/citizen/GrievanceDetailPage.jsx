import { useEffect, useRef, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Card, StatusBadge, Button, StatusTimeline } from '../../components/ui';
import { useAuth } from '../../context/AuthContext';
import { api_request } from '../../api/client';
import styles from './GrievanceDetailPage.module.css';

export function GrievanceDetailPage() {
  const { id } = useParams();
  const { token } = useAuth();
  const navigate = useNavigate();
  const { t, i18n } = useTranslation();

  const [grievance, set_grievance] = useState(null);
  const [institution, set_institution] = useState(null);
  const [notes, set_notes] = useState([]);
  const [loading, set_loading] = useState(true);
  const [error, set_error] = useState('');

  // Audio playback via object URL — <audio src> cannot send auth headers,
  // so we fetch the file as a blob with Bearer token and create a local URL.
  // Mirrors EmployeeSessionDetailPage.jsx's pattern.
  const [audio_url, set_audio_url] = useState(null);
  const [audio_loading, set_audio_loading] = useState(false);
  const [audio_error, set_audio_error] = useState(false);

  // Transcription trigger + poll state (same pattern as EmployeeCasePage).
  // transcribe_error: the POST to /transcribe itself failed (real error, retry makes sense).
  // transcribe_timeout: polling gave up before a transcript showed up — CPU
  // inference can legitimately take longer than the poll window, so this is
  // NOT treated as a failure. The transcript is still being written to the DB;
  // a manual refresh (or reopening the page) will pick it up once it lands.
  const [transcribing, set_transcribing] = useState(false);
  const [transcribe_error, set_transcribe_error] = useState(false);
  const [transcribe_timeout, set_transcribe_timeout] = useState(false);
  const [confirming, set_confirming] = useState(false);
  const [confirm_error, set_confirm_error] = useState(false);
  const poll_ref = useRef(null);

  function stop_polling() {
    if (poll_ref.current) {
      clearInterval(poll_ref.current);
      poll_ref.current = null;
    }
  }

  // Backend no longer flips grievance.status to 'failed' on ASR failure (see
  // asr-runner.js / grievances.citizen.js — failure is logged server-side
  // only, status is left untouched so a stuck grievance is always retryable).
  // So there is no status value to poll for on failure; instead we cap the
  // number of polls. CPU inference on short clips can take ~3-5 minutes, so
  // the cap is generous (6 minutes) and, on expiry, does NOT claim failure —
  // it just stops polling and tells the citizen to check back / refresh.
  const MAX_TRANSCRIBE_POLLS = 36; // 36 * 10s = 6 minutes
  const poll_count_ref = useRef(0);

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
      // leave the timeout notice up — the citizen can retry the button again
    }
  }

  async function handle_confirm_transcript() {
    set_confirm_error(false);
    set_confirming(true);
    try {
      const { data } = await api_request(`/grievances/${id}/confirm-transcript`, {
        method: 'PATCH',
        token,
      });
      set_grievance((prev) => ({
        ...prev,
        citizen_confirmed_transcript: data.grievance.citizen_confirmed_transcript,
      }));
    } catch {
      set_confirm_error(true);
    } finally {
      set_confirming(false);
    }
  }

  useEffect(() => stop_polling, []);

  useEffect(() => {
    let cancelled = false;
    async function fetch_all() {
      set_loading(true);
      set_error('');
      try {
        const { data } = await api_request(`/grievances/${id}`, { token });
        if (cancelled) return;
        set_grievance(data.grievance);
        // Citizen-visible notes are returned in the same response (filtered server-side)
        set_notes(data.notes ?? []);

        if (data.grievance?.audio_file_ref) {
          set_audio_loading(true);
          try {
            const res = await fetch(`/api/grievances/${id}/audio`, {
              headers: { Authorization: `Bearer ${token}` },
            });
            if (!res.ok) throw new Error('audio fetch failed');
            const blob = await res.blob();
            if (!cancelled) {
              set_audio_url(URL.createObjectURL(blob));
            }
          } catch {
            if (!cancelled) set_audio_error(true);
          } finally {
            if (!cancelled) set_audio_loading(false);
          }
        }

        if (data.grievance?.institution_id) {
          try {
            const { data: inst_data } = await api_request('/institutions', { token });
            const match = (inst_data.institutions ?? []).find(
              (inst) => inst.id === data.grievance.institution_id
            );
            if (!cancelled) set_institution(match ?? null);
          } catch {
            // institution name lookup is best-effort
          }
        }
      } catch (err) {
        if (!cancelled) {
          set_error(
            err.status === 404
              ? t('citizen.detail_not_found')
              : (err.message ?? t('citizen.detail_error'))
          );
        }
      } finally {
        if (!cancelled) set_loading(false);
      }
    }
    fetch_all();
    return () => {
      cancelled = true;
      // Revoke object URL when component unmounts to free memory.
      set_audio_url((prev) => { if (prev) URL.revokeObjectURL(prev); return null; });
    };
  }, [id, token]);

  return (
    <div className={styles.page}>
      <div className={styles.back_row}>
        <button type="button" className={styles.back_btn}
          onClick={() => navigate('/grievances/mine')}>
          ← {t('citizen.detail_back')}
        </button>
      </div>

      {loading && <p className={styles.loading} aria-live="polite">…</p>}
      {error && <div className={styles.error_banner} role="alert">{error}</div>}

      {!loading && !error && grievance && (
        <div className={styles.sections}>
          <div className={styles.title_row}>
            <h1 className={styles.page_title}>
              {t('citizen.detail_title')}
              <span className={styles.ref}>{grievance.id.slice(0, 8).toUpperCase()}</span>
            </h1>
            <StatusBadge status={grievance.status} />
          </div>

          {/* ── Info ── */}
          <Card title={t('citizen.detail_section_info')}>
            <dl className={styles.fields}>
              <div className={styles.field}>
                <dt>{t('citizen.detail_ref')}</dt>
                <dd><span className={styles.mono}>{grievance.id.slice(0, 8).toUpperCase()}</span></dd>
              </div>
              <div className={styles.field}>
                <dt>{t('citizen.detail_submitted')}</dt>
                <dd>{format_date(grievance.created_at, i18n.language)}</dd>
              </div>
              <div className={styles.field}>
                <dt>{t('citizen.detail_category')}</dt>
                <dd>{grievance.category ?? <span className={styles.muted}>—</span>}</dd>
              </div>
              {grievance.urgency && (
                <div className={styles.field}>
                  <dt>{t('citizen.detail_urgency')}</dt>
                  <dd>{grievance.urgency}</dd>
                </div>
              )}
            </dl>

            {grievance.summary && (
              <div className={styles.summary_block}>
                <p className={styles.summary_label}>{t('citizen.detail_summary_label')}</p>
                <p className={styles.summary_text}>{grievance.summary}</p>
              </div>
            )}

            {grievance.related_grievance_id && (
              <div className={styles.related_block}>
                <button
                  type="button"
                  className={styles.link_btn}
                  onClick={() => navigate(`/grievances/${grievance.related_grievance_id}`)}
                >
                  → {grievance.related_grievance_id.slice(0, 8).toUpperCase()}
                </button>
              </div>
            )}
          </Card>

          {/* ── Timeline ── */}
          <Card title={t('citizen.detail_section_timeline')}>
            <StatusTimeline currentStatus={grievance.status} t={t} />
          </Card>

          {/* ── Routing ── */}
          <Card title={t('citizen.detail_section_routing')}>
            {grievance.institution_id ? (
              <p className={styles.institution_name}>
                {institution?.name ?? grievance.institution_id}
              </p>
            ) : (
              <p className={styles.muted_italic}>{t('citizen.detail_institution_pending')}</p>
            )}
          </Card>

          {/* ── Audio ── */}
          {grievance.audio_file_ref && (
            <Card title={t('citizen.detail_section_audio')}>
              {audio_loading && <p className={styles.audio_loading}>…</p>}
              {!audio_loading && audio_error && (
                <p className={styles.muted_italic}>{t('citizen.detail_transcript_pending')}</p>
              )}
              {!audio_loading && !audio_error && audio_url && (
                <audio className={styles.audio_player} controls src={audio_url} />
              )}
            </Card>
          )}

          {/* ── Transcript ── */}
          <Card title={t('citizen.detail_section_transcript')}>
            {grievance.audio_file_ref && !grievance.raw_transcript && transcribing && (
              <p className={styles.transcribe_status}>
                <span className={styles.transcribe_spinner} aria-hidden="true" />
                {t('transcribe.in_progress')}
              </p>
            )}

            {grievance.audio_file_ref
              && !grievance.raw_transcript
              && !grievance.citizen_confirmed_transcript
              && !transcribing
              && transcribe_timeout && (
              <div className={styles.transcribe_row}>
                <p className={styles.transcribe_status}>{t('transcribe.timeout_msg')}</p>
                <Button variant="secondary" size="sm" onClick={handle_manual_refresh}>
                  {t('transcribe.refresh_btn')}
                </Button>
              </div>
            )}

            {grievance.audio_file_ref
              && !grievance.raw_transcript
              && !grievance.citizen_confirmed_transcript
              && !transcribing
              && !transcribe_timeout && (
              <div className={styles.transcribe_row}>
                <Button variant="secondary" size="sm" onClick={handle_transcribe}>
                  {transcribe_error ? t('transcribe.retry_btn') : t('transcribe.btn_label')}
                </Button>
                {transcribe_error && (
                  <p className={styles.transcribe_error} role="alert">{t('transcribe.failed')}</p>
                )}
              </div>
            )}

            {grievance.raw_transcript ? (
              <div className={styles.transcript_block}>
                <p className={styles.transcript_section_label}>
                  {t('citizen.detail_transcript_raw_label')}
                </p>
                <p className={`${styles.transcript_text} ${styles.transcript_rtl}`} dir="rtl">
                  {grievance.raw_transcript}
                </p>
                {grievance.diarized_transcript && (
                  <>
                    <p className={`${styles.transcript_section_label} ${styles.mt}`}>
                      {t('citizen.detail_transcript_diarized_label')}
                    </p>
                    <p className={`${styles.transcript_text} ${styles.transcript_rtl}`} dir="rtl">
                      {grievance.diarized_transcript}
                    </p>
                  </>
                )}

                {grievance.citizen_confirmed_transcript ? (
                  <span className={styles.confirmed_badge}>
                    {t('transcribe.confirmed_badge')}
                  </span>
                ) : (
                  <div className={styles.transcribe_row}>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={confirming}
                      onClick={handle_confirm_transcript}
                    >
                      {confirming ? t('transcribe.confirming') : t('transcribe.confirm_btn')}
                    </Button>
                    {confirm_error && (
                      <p className={styles.transcribe_error} role="alert">{t('transcribe.confirm_err')}</p>
                    )}
                  </div>
                )}
              </div>
            ) : (
              !grievance.audio_file_ref && (
                <p className={styles.transcript_placeholder}>
                  {t('citizen.detail_transcript_pending')}
                </p>
              )
            )}
          </Card>

          {/* ── Institution notes (citizen-visible only, filtered server-side) ── */}
          {notes.length > 0 && (
            <Card title={t('citizen.detail_section_notes')}>
              <ul className={styles.notes_list}>
                {notes.map((note) => (
                  <li key={note.id} className={styles.note_item}>
                    <p className={styles.note_date}>{format_date(note.created_at, i18n.language)}</p>
                    <p className={styles.note_text}>{note.text}</p>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {/* ── Follow-up CTA (only for resolved) ── */}
          {grievance.status === 'resolved' && (
            <div className={styles.followup_row}>
              <p className={styles.followup_hint}>{t('citizen.detail_followup_hint')}</p>
              <Button variant="secondary" size="sm" onClick={() => navigate('/grievances/new')}>
                {t('citizen.detail_followup_btn')}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function format_date(iso, lang) {
  if (!iso) return '—';
  const locale = lang === 'ar' ? 'ar-MA' : 'fr-FR';
  return new Date(iso).toLocaleDateString(locale, {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}
