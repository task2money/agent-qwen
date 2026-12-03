import { spawn } from 'node:child_process';

import { AgentStreamParser } from './agentStream.mjs';
import { qwenCodeBin, qwenMaxWallTime } from './config.mjs';
import { logWarn } from './jsonLog.mjs';

export function buildQwenArgs({ prompt, maxWallTime = '' }) {
  const args = [
    '-p',
    String(prompt || ''),
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    '--approval-mode=yolo',
  ];
  if (maxWallTime) args.push('--max-wall-time', String(maxWallTime));
  return args;
}

/**
 * Run qwen-code headless in cwd and stream normalized steps.
 * @param {{prompt:string, cwd:string, env?:object, onStep?:(step:object)=>void, onStderr?:(chunk:string)=>void}} opts
 */
export function runQwenJob({ prompt, cwd, env = {}, onStep, onStderr }) {
  const args = buildQwenArgs({ prompt, maxWallTime: qwenMaxWallTime() });
  const parser = new AgentStreamParser();
  const startedAt = Date.now();
  const childEnv = {
    ...process.env,
    ...env,
    QWEN_CODE_UNATTENDED_RETRY: process.env.QWEN_CODE_UNATTENDED_RETRY || '1',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  };
  const child = spawn(qwenCodeBin(), args, {
    cwd,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let buffered = '';
  let emitted = 0;
  const emitNewSteps = () => {
    const steps = parser.steps();
    while (emitted < steps.length) {
      const step = steps[emitted];
      emitted += 1;
      if (typeof onStep === 'function') {
        try {
          onStep(step);
        } catch (e) {
          logWarn('job_step_callback_failed', { detail: String(e?.message || e) });
        }
      }
    }
  };

  child.stdout.on('data', (buf) => {
    buffered += buf.toString('utf8');
    if (buffered.length > 64 * 1024 * 1024) {
      buffered = buffered.slice(-8 * 1024 * 1024);
      logWarn('qwen_stdout_buffer_truncated', {});
    }
    let idx;
    while ((idx = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, idx);
      buffered = buffered.slice(idx + 1);
      parser.pushLine(line);
      emitNewSteps();
    }
  });
  if (typeof onStderr === 'function') {
    child.stderr.on('data', (buf) => {
      try {
        onStderr(buf.toString('utf8'));
      } catch {
        /* ignore */
      }
    });
  } else {
    child.stderr.resume();
  }

  const done = new Promise((resolve) => {
    child.on('error', (e) => {
      parser.isError = true;
      parser.errorMessage = String(e?.message || e);
      resolve({ exitCode: -1, parser, durationMs: Date.now() - startedAt });
    });
    child.on('close', (code, signal) => {
      if (buffered.trim()) {
        parser.pushLine(buffered);
        emitNewSteps();
      }
      resolve({ exitCode: code == null ? -1 : code, signal: signal || '', parser, durationMs: Date.now() - startedAt });
    });
  });

  return { child, done, parser };
}

/** Run a plain shell command as a "shell" job. */
export function runShellJob({ command, cwd, onStep }) {
  const startedAt = Date.now();
  const child = spawn('/bin/bash', ['-lc', String(command || '')], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const step = { step_number: 1, type: 'shell', command: String(command || ''), status: 'running', output: '' };
  if (typeof onStep === 'function') onStep({ ...step });
  child.stdout.on('data', (b) => {
    stdout += b.toString('utf8');
  });
  child.stderr.on('data', (b) => {
    stderr += b.toString('utf8');
  });
  const done = new Promise((resolve) => {
    child.on('error', (e) => resolve({ exitCode: -1, stdout, stderr: `${stderr}\n${e.message}`, durationMs: Date.now() - startedAt }));
    child.on('close', (code) => resolve({ exitCode: code == null ? -1 : code, stdout, stderr, durationMs: Date.now() - startedAt }));
  });
  return {
    child,
    done,
    step: () => ({ ...step, output: `${stdout}${stderr}`.slice(-200000), status: 'completed' }),
  };
}
