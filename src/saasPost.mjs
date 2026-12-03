import fs from 'node:fs';
import path from 'node:path';

import { redactObject, logWarn } from './jsonLog.mjs';
import { reqLogsDir } from './paths.mjs';

export class SaasHttpError extends Error {
  constructor(message, { status = 0, payload = null, url = '' } = {}) {
    super(message);
    this.name = 'SaasHttpError';
    this.status = status;
    this.payload = payload;
    this.url = url;
  }
}

function appendReqLog(file, line) {
  try {
    fs.appendFileSync(path.join(reqLogsDir(), file || 'outbound.log'), `${new Date().toISOString()} | ${line}\n`);
  } catch {
    /* best effort */
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * POST JSON to a SaaS endpoint.
 * @param {string} url
 * @param {object} body
 * @param {number} [timeoutSec]
 * @param {{reqLogFile?:string, attempts?:number, tag?:string}} [opts]
 */
export async function postJson(url, body, timeoutSec = 15, opts = {}) {
  const attempts = Math.max(1, Number(opts.attempts) || 3);
  const timeoutMs = Math.max(500, Math.round(Number(timeoutSec || 15) * 1000));
  let lastErr = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (!res.ok) {
        const detail = data && typeof data === 'object' ? data.detail || data.message || data.error : text;
        const err = new SaasHttpError(`POST ${url} -> HTTP ${res.status}: ${String(detail || '').slice(0, 500)}`, {
          status: res.status,
          payload: data,
          url,
        });
        if (res.status >= 500 && attempt < attempts) {
          lastErr = err;
          await sleep(300 * attempt);
          continue;
        }
        throw err;
      }
      appendReqLog(opts.reqLogFile, `POST ${url} -> ${res.status} ${JSON.stringify(redactObject(data || {})).slice(0, 600)}`);
      return data;
    } catch (e) {
      if (e instanceof SaasHttpError) throw e;
      lastErr = e;
      const transient = e?.name === 'AbortError' || /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND/i.test(String(e?.message || e));
      appendReqLog(opts.reqLogFile, `POST ${url} -> error attempt=${attempt}/${attempts} ${String(e?.message || e).slice(0, 300)}`);
      if (!transient || attempt >= attempts) break;
      await sleep(300 * attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  logWarn('saas_post_failed', { url, detail: String(lastErr?.message || lastErr).slice(0, 500) });
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}
