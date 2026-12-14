// Shared helpers: config, files, shell, a paid-call ledger with a hard cap, and Sol (OpenAI) JSON calls.
// Keys come only from the environment and are never logged.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

export const CFG = {
  root: process.env.VIDEO_ROOT || '/vs',
  model: process.env.VIDEO_MODEL || 'gpt-6.1-sol',
  openaiKey: process.env.OPENAI_API_KEY || '',
  openaiBase: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
  capUsd: num(process.env.CAP_USD, 7),
  // USD per 1M tokens (input, output). Sol list price; cached input is billed lower, so this overestimates.
  price: { 'gpt-6.1-sol': [2, 10], 'gpt-6-luna': [0.4, 1.6] },
  voice: process.env.VOICE_PROVIDER || 'piper',
  footageUrl: (process.env.FOOTAGE_URL || 'http://footage:5005').replace(/\/$/, ''),
  footageKey: process.env.FOOTAGE_INTERNAL_KEY || '',
  footageRuns: process.env.FOOTAGE_RUNS || '/footage/runs/v3/jobs',
  footageCache: process.env.FOOTAGE_CACHE || '/footage/cache',
};

export const mkdir = (p) => { fs.mkdirSync(p, { recursive: true }); return p; };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
export const readJson = (f, d = null) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d);
export const writeJson = (f, o) => { fs.writeFileSync(f + '.tmp', JSON.stringify(o, null, 1)); fs.renameSync(f + '.tmp', f); };
export const fmtT = (s) => { s = Math.round(s); const m = Math.floor(s / 60), x = s % 60; return `${m}:${String(x).padStart(2, '0')}`; };

/** Run a command; resolves {code, out, err}. Kills the whole process group on timeout. */
export function sh(cmd, args, { timeoutMs = 30 * 60_000, cwd } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd, detached: true });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; if (err.length > 200_000) err = err.slice(-100_000); });
    const t = setTimeout(() => { try { process.kill(-p.pid, 'SIGKILL'); } catch { p.kill('SIGKILL'); } }, timeoutMs);
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: String(e) }); });
  });
}

export async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; try { out[k] = await fn(items[k], k); } catch (e) { out[k] = { error: String(e.message || e) }; } }
  }));
  return out;
}

export class CapError extends Error {}

/** Every paid call: one JSON line with stage, model, tokens, cost, prompt and answer. Stops the job at the cap. */
export class Ledger {
  constructor(file, cap = CFG.capUsd) { this.file = file; this.cap = cap; this.usd = 0; this.calls = 0; this.byStage = {}; this.load(); }
  load() {
    if (!fs.existsSync(this.file)) return;
    for (const l of fs.readFileSync(this.file, 'utf8').split('\n')) {
      if (!l.trim()) continue;
      try { const e = JSON.parse(l); this.add(e.stage, e.usd || 0); } catch { /* skip a torn line */ }
    }
  }
  add(stage, usd) { this.usd += usd; this.calls++; this.byStage[stage] = (this.byStage[stage] || 0) + usd; }
  check() { if (this.usd >= this.cap) throw new CapError(`cost cap reached: $${this.usd.toFixed(3)} of $${this.cap}`); }
  write(entry) { fs.appendFileSync(this.file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n'); this.add(entry.stage, entry.usd || 0); }
  summary() { return { usd: +this.usd.toFixed(4), calls: this.calls, byStage: Object.fromEntries(Object.entries(this.byStage).map(([k, v]) => [k, +v.toFixed(4)])), cap: this.cap }; }
}

export function parseJson(raw) {
  const s = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(s); } catch { /* fall through */ }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) return JSON.parse(s.slice(a, b + 1));
  throw new Error('no JSON in answer');
}

/**
 * One Sol call that must return a JSON object. images = [{path} | {dataUrl}] for vision checks.
 * Retries twice on network/parse errors; every attempt (with its cost) goes to the ledger.
 */
export async function askJson(L, { stage, system, user, images = [], maxTokens = 16000, effort = 'medium', model = CFG.model }) {
  if (!CFG.openaiKey) throw new Error('OPENAI_API_KEY missing');
  L.check();
  const content = images.length
    ? [{ type: 'text', text: user }, ...images.map((im) => ({ type: 'image_url', image_url: { url: im.dataUrl || `data:image/jpeg;base64,${fs.readFileSync(im.path).toString('base64')}`, detail: 'high' } }))]
    : user;
  const body = { model, messages: [{ role: 'system', content: system }, { role: 'user', content }], response_format: { type: 'json_object' }, max_completion_tokens: maxTokens, reasoning_effort: effort };
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const t = Date.now();
    try {
      const res = await fetch(`${CFG.openaiBase}/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${CFG.openaiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(600_000) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${String(j?.error?.message || '').slice(0, 300)}`);
      const u = j.usage || {};
      const [pi, po] = CFG.price[model] || CFG.price['gpt-6.1-sol'];
      const usd = ((u.prompt_tokens || 0) * pi + (u.completion_tokens || 0) * po) / 1e6;
      const raw = j.choices?.[0]?.message?.content || '';
      L.write({ stage, model, attempt, seconds: Math.round((Date.now() - t) / 1000), tokensIn: u.prompt_tokens || 0, tokensCached: u.prompt_tokens_details?.cached_tokens || 0, tokensOut: u.completion_tokens || 0, reasoning: u.completion_tokens_details?.reasoning_tokens || 0, usd: +usd.toFixed(5), nImages: images.length, system, user, answer: raw });
      if (!raw.trim()) throw new Error('empty answer (raise maxTokens?)');
      return parseJson(raw);
    } catch (e) {
      lastErr = e;
      if (e instanceof CapError) throw e;
      if (/HTTP 4(0[0-3]|29)/.test(e.message) && !/429/.test(e.message)) throw e;
      await sleep(3000 * attempt);
    }
  }
  throw lastErr;
}

export const rel = (dir, f) => path.relative(dir, f).split(path.sep).join('/');
