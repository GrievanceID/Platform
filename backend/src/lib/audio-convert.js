'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

// Converts an uploaded audio file (any container/codec multer accepted — WebM/Opus
// from MediaRecorder, WAV, MP3, etc.) to 16kHz mono PCM16 WAV, which is what the
// ASR pipeline (run_combined_whisperx.py) expects on --input.
//
// Strategy: multer already wrote the raw upload to uploads/tmp/<filename> (see the
// diskStorage destination in each route). We run ffmpeg from that temp path to a
// final uploads/<uuid>.wav path, then delete the temp file. Only the .wav path is
// ever stored in the database.
async function convert_to_wav(input_path, uploads_dir) {
  const wav_filename = `${path.basename(input_path, path.extname(input_path))}.wav`;
  const output_path = path.join(uploads_dir, wav_filename);

  await new Promise((resolve, reject) => {
    execFile('ffmpeg', [
      '-i', input_path,
      '-ar', '16000',
      '-ac', '1',
      '-c:a', 'pcm_s16le',
      '-y',
      output_path,
    ], (error, _stdout, stderr) => {
      if (error) reject(new Error(`ffmpeg failed: ${stderr}`));
      else resolve();
    });
  });

  fs.unlink(input_path, () => {}); // best-effort cleanup of the raw temp upload

  return wav_filename;
}

module.exports = { convert_to_wav };
