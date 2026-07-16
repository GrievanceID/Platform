/* eslint-disable camelcase */

// Adds a 'failed' status to grievance_status and live_session_status so ASR
// transcription failures have a terminal state distinct from the pre-transcription
// state, allowing the frontend to show a retry option instead of an infinite
// "processing" spinner.

exports.up = (pgm) => {
  pgm.addTypeValue('grievance_status', 'failed');
  pgm.addTypeValue('live_session_status', 'failed');
};

exports.down = () => {
  // Postgres does not support removing an enum value; down is a no-op.
};
