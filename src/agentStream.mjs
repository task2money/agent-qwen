/**
 * Turn qwen-code `--output-format stream-json` lines into job steps.
 *
 * Message shapes (packages/cli/src/nonInteractive/types.ts upstream):
 *   {type:"system", subtype:"init", session_id, model, cwd, tools}
 *   {type:"assistant", message:{content:[{type:"text"},{type:"tool_use",id,name,input}]}}
 *   {type:"user", message:{content:[{type:"tool_result",tool_use_id,content,is_error}]}}
 *   {type:"result", subtype:"success"|"error_*", is_error, result, duration_ms, num_turns, usage}
 *   {type:"stream_event", ...} partial deltas — ignored for steps
 */

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (typeof c === 'string' ? c : c && typeof c === 'object' && c.type === 'text' ? c.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export class AgentStreamParser {
  constructor() {
    this.sessionId = '';
    this.model = '';
    this.result = '';
    this.isError = false;
    this.errorMessage = '';
    this.turns = 0;
    this.durationMs = 0;
    this.usage = null;
    this._steps = [];
    this._assistantTexts = [];
    this._toolIndex = new Map();
    this._seq = 0;
    this.rawLines = 0;
  }

  pushLine(line) {
    const text = String(line || '').trim();
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    this.rawLines += 1;
    this._handle(msg);
  }

  _nextStep(fields) {
    this._seq += 1;
    const step = { step_number: this._seq, ...fields };
    this._steps.push(step);
    return step;
  }

  _handle(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.session_id && typeof msg.session_id === 'string') this.sessionId = msg.session_id;
    switch (msg.type) {
      case 'system':
        if (msg.model) this.model = String(msg.model);
        return;
      case 'assistant':
        this._handleAssistant(msg);
        return;
      case 'user':
        this._handleToolResults(msg);
        return;
      case 'result':
        this._handleResult(msg);
        return;
      default:
        /* stream_event / control frames are not steps */
    }
  }

  _handleAssistant(msg) {
    const content = msg?.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && String(block.text || '').trim()) {
        const text = String(block.text);
        this._assistantTexts.push(text);
        this._nextStep({ type: 'assistant_text', text, status: 'completed' });
      } else if (block.type === 'tool_use') {
        const step = this._nextStep({
          type: 'tool_call',
          tool_name: String(block.name || 'tool'),
          tool_use_id: String(block.id || ''),
          input: block.input,
          status: 'running',
        });
        if (block.id) this._toolIndex.set(String(block.id), step);
      }
    }
  }

  _handleToolResults(msg) {
    const content = msg?.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || block.type !== 'tool_result') continue;
      const step = this._toolIndex.get(String(block.tool_use_id || ''));
      if (!step) continue;
      step.status = block.is_error ? 'error' : 'completed';
      step.output = textOfContent(block.content);
    }
  }

  _handleResult(msg) {
    this.isError = Boolean(msg.is_error);
    if (typeof msg.result === 'string') this.result = msg.result;
    if (Number.isFinite(Number(msg.num_turns))) this.turns = Number(msg.num_turns);
    if (Number.isFinite(Number(msg.duration_ms))) this.durationMs = Number(msg.duration_ms);
    if (msg.usage && typeof msg.usage === 'object') this.usage = msg.usage;
    if (msg.error && typeof msg.error === 'object' && msg.error.message) {
      this.errorMessage = String(msg.error.message);
    }
    if (this.isError && !this.errorMessage) {
      this.errorMessage = this.result || String(msg.subtype || 'agent failed');
    }
    if (!this.result && !this.isError && typeof msg.subtype === 'string') {
      this.result = msg.subtype;
    }
  }

  steps() {
    return this._steps;
  }

  assistantText() {
    return this._assistantTexts.join('\n\n');
  }
}
