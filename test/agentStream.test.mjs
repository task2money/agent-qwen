import test from 'node:test';
import assert from 'node:assert/strict';

import { AgentStreamParser } from '../src/agentStream.mjs';

function feed(parser, obj) {
  parser.pushLine(JSON.stringify(obj));
}

test('parser captures init, assistant text, tool call and result', () => {
  const p = new AgentStreamParser();
  feed(p, { type: 'system', subtype: 'init', session_id: 's1', model: 'qwen3-coder', cwd: '/w' });
  feed(p, {
    type: 'assistant',
    session_id: 's1',
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Reading files' },
        { type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 'a.js' } },
      ],
    },
  });
  feed(p, {
    type: 'user',
    session_id: 's1',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'file-body', is_error: false }],
    },
  });
  feed(p, {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'done',
    duration_ms: 12,
    num_turns: 2,
    usage: { input_tokens: 1, output_tokens: 2 },
  });

  assert.equal(p.sessionId, 's1');
  assert.equal(p.model, 'qwen3-coder');
  assert.equal(p.result, 'done');
  assert.equal(p.isError, false);
  assert.equal(p.turns, 2);

  const steps = p.steps();
  assert.equal(steps.length, 2);
  assert.equal(steps[0].type, 'assistant_text');
  assert.equal(steps[0].text, 'Reading files');
  assert.equal(steps[1].type, 'tool_call');
  assert.equal(steps[1].tool_name, 'read_file');
  assert.equal(steps[1].status, 'completed');
  assert.equal(steps[1].output, 'file-body');
  assert.equal(steps[1].step_number, 2);
});

test('parser marks failed tool results', () => {
  const p = new AgentStreamParser();
  feed(p, {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 't1', name: 'shell', input: { command: 'false' } }] },
  });
  feed(p, {
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'exit 1', is_error: true }] },
  });
  const [step] = p.steps();
  assert.equal(step.status, 'error');
  assert.equal(step.output, 'exit 1');
});

test('parser records result error', () => {
  const p = new AgentStreamParser();
  feed(p, {
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    error: { message: 'boom' },
    duration_ms: 3,
  });
  assert.equal(p.isError, true);
  assert.match(p.errorMessage, /boom/);
});

test('parser ignores partial stream events and junk lines', () => {
  const p = new AgentStreamParser();
  p.pushLine('not json');
  feed(p, { type: 'stream_event', event: { type: 'content_block_delta', delta: { text: 'x' } } });
  assert.equal(p.steps().length, 0);
  assert.equal(p.isError, false);
});

test('parser collects all assistant text into output', () => {
  const p = new AgentStreamParser();
  feed(p, { type: 'assistant', message: { content: [{ type: 'text', text: 'one' }] } });
  feed(p, { type: 'assistant', message: { content: [{ type: 'text', text: 'two' }] } });
  assert.equal(p.assistantText(), 'one\n\ntwo');
});
