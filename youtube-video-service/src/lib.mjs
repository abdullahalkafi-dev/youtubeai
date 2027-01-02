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
  capUsd: num(process.env.CAP_USD, 12),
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
  // Windows has no nice; one from a Unix shell would also rewrite filter text that looks like a path
  if (process.platform === 'win32' && cmd === 'nice') [cmd, args] = [args[2], args.slice(3)];
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd, detached: process.platform !== 'win32', windowsHide: true }); // Windows would open a window for a detached one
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

/** Speech to text with word times (Whisper). words: [{w, s, e}] in file seconds; text keeps the punctuation. */
export async function transcribe(L, file, { stage = 'whisper', prompt = '' } = {}) {
  L.check();
  // WHISPER_LOCAL="python|script": a developer PC hears it on its own graphics card (script: <audio> <out.json> of [{w,s,e}])
  if (process.env.WHISPER_LOCAL) {
    const [py, script] = process.env.WHISPER_LOCAL.split('|'); const out = `${file}.${process.pid}.heard.json`;
    const r = await sh(py, [script, file, out]);
    if (r.code !== 0 || !fs.existsSync(out)) throw new Error('local Whisper failed: ' + r.err.slice(-300));
    const words = JSON.parse(fs.readFileSync(out, 'utf8')); fs.rmSync(out, { force: true });
    return { text: words.map((w) => w.w).join(' '), words, seconds: words.at(-1)?.e || 0 };
  }
  const mp3 = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.mp3`;
  try {
    const r = await sh('nice', ['-n', '19', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', mp3], { timeoutMs: 10 * 60_000 });
    if (r.code !== 0) throw new Error('no audio: ' + r.err.slice(-150));
    let last;
    for (let i = 1; i <= 3; i++) {
      try {
        const fd = new FormData();
        fd.append('model', 'whisper-1'); fd.append('response_format', 'verbose_json'); fd.append('language', 'en');
        fd.append('timestamp_granularities[]', 'word'); fd.append('timestamp_granularities[]', 'segment');
        if (prompt) fd.append('prompt', prompt.slice(0, 800));
        fd.append('file', new Blob([fs.readFileSync(mp3)]), 'a.mp3');
        const res = await fetch(`${CFG.openaiBase}/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${CFG.openaiKey}` }, body: fd, signal: AbortSignal.timeout(300_000) });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${String(j?.error?.message || '').slice(0, 200)}`);
        L.write({ stage, model: 'whisper-1', audioSeconds: Math.round(j.duration || 0), usd: +(((j.duration || 0) / 60) * 0.006).toFixed(5) });
        return { text: j.text || '', words: (j.words || []).map((x) => ({ w: x.word, s: x.start, e: x.end })), seconds: j.duration || 0 };
      } catch (e) { last = e; await sleep(2500 * i); }
    }
    throw last;
  } finally { fs.rmSync(mp3, { force: true }); }
}

const ONES = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10 };
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
/** Every number in a text, as digits; numbers written in words count too ("twenty twenty-six" gives 20, 26 and 2026). */
export function numbersIn(s) {
  const out = (String(s).match(/\d[\d,]*/g) || []).map((x) => x.replace(/,/g, ''));
  const ws = String(s).toLowerCase().split(/[^a-z]+/).filter(Boolean); const vals = [];
  for (let i = 0; i < ws.length; i++) {
    if (TENS[ws[i]] !== undefined) { const o = ONES[ws[i + 1]]; if (o > 0 && o < 10) { vals.push([i, TENS[ws[i]] + o, i + 1]); i++; } else vals.push([i, TENS[ws[i]], i]); }
    else if (ONES[ws[i]] !== undefined) vals.push([i, ONES[ws[i]], i]);
  }
  for (const [k, v] of vals.entries()) { out.push(String(v[1])); const nx = vals[k + 1]; if (nx && nx[0] === v[2] + 1 && v[1] >= 10 && nx[1] >= 10) out.push(`${v[1]}${nx[1]}`); }
  return out;
}
