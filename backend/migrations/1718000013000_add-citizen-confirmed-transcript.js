/* eslint-disable camelcase */

// Adds citizen_confirmed_transcript to grievances so the citizen can confirm
// (read-only, never edit) the ASR transcript of their own submission before
// an employee treats it as final.

exports.up = (pgm) => {
  pgm.sql(
    'ALTER TABLE grievances ADD COLUMN IF NOT EXISTS citizen_confirmed_transcript BOOLEAN NOT NULL DEFAULT FALSE'
  );
};

exports.down = (pgm) => {
  pgm.dropColumn('grievances', 'citizen_confirmed_transcript');
};
