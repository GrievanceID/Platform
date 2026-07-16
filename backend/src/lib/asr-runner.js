'use strict';

const { spawn } = require('child_process');
const config = require('../config');

// Prototype shortcut (see CLAUDE.md "ASR integration"): spawns
// run_combined_whisperx.py directly as a child_process rather than calling
// the speech-processing FastAPI service over HTTP. To be replaced once that
// service exists.
//
// Resolves with the parsed { duration, segments, full_text } JSON payload,
// or rejects with an Error if the script exits non-zero or prints malformed JSON.
function run_asr(wav_path) {
  return new Promise((resolve, reject) => {
    if (!config.asr_python_path || !config.asr_script_path) {
      reject(new Error('ASR_PYTHON_PATH / ASR_SCRIPT_PATH not configured'));
      return;
    }

    const args = [config.asr_script_path, '--input', wav_path, '--output-json'];
    if (config.asr_model_path) {
      args.push('--model', config.asr_model_path);
    }

    // PYTHONIOENCODING / PYTHONUTF8 — belt-and-suspenders alongside the
    // sys.stdout/stderr UTF-8 rewrap in run_combined_whisperx.py, so Arabic
    // JSON output doesn't hit a UnicodeEncodeError under Windows' default
    // cp1252 console codepage.
    const python = spawn(config.asr_python_path, args, {
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });

    let output = '';
    let error_output = '';
    python.stdout.on('data', (data) => { output += data; });
    python.stderr.on('data', (data) => { error_output += data; });

    python.on('error', (err) => {
      reject(new Error(`Failed to spawn ASR process: ${err.message}`));
    });

    python.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`ASR process exited with code ${code}: ${error_output}`));
        return;
      }
      try {
        resolve(JSON.parse(output));
      } catch (e) {
        reject(new Error(`ASR JSON parse failed: ${e.message}`));
      }
    });
  });
}

module.exports = { run_asr };
