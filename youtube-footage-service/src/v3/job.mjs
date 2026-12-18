// One client request = one job folder. Each step saves its result; a re-run skips finished steps (resume after a top-up).
// Files: request.json, status.json (live progress, for a future website), events.log (human readable),
// calls.jsonl (every paid call with prompt and answer), <step>.json, report.json.
import fs from 'node:fs';
import path from 'node:path';
import { Ledger, mkdir, readJson, writeJson, REPLAY } from './lib.mjs';

// words/news: research read group cut judge review merge page | broll/visuals: research scan cut judge loop review page | original: research page
export const STEPS = ['research', 'read', 'scan', 'group', 'cut', 'judge', 'loop', 'review', 'merge', 'page'];

export class Job {
  constructor(id, ask, { context = null, type = null } = {}) {
    this.id = id;
    this.dir = mkdir(`/lab/runs/v3/jobs/${id}`);
    const req = readJson(this.file('request'));
    this.ask = ask || req?.ask;
    if (!this.ask) throw new Error('no request text for job ' + id);
    this.context = context ?? req?.context ?? null; this.forceType = type ?? req?.type ?? null;
    if (!req) writeJson(this.file('request'), { id, ask: this.ask, context: this.context, type: this.forceType, created: new Date().toISOString() });
    // "Find more": the server writes exclude.json (the videos the earlier ask already used); this run looks for others
    this.exclude = new Set(readJson(this.file('exclude'), []) || []); this.more = this.exclude.size > 0;
    this.L = new Ledger(path.join(this.dir, 'calls.jsonl'));
    this.warnings = [];
    this.status = { id, ask: this.ask, replay: REPLAY, step: null, done: [], progress: '', stopped: null, warnings: 0 };
  }
  file(name) { return path.join(this.dir, name + '.json'); }
  log(...a) {
    const line = `${new Date().toISOString().slice(11, 19)} [${this.status.step || '-'}] ${a.join(' ')}`;
    console.log(line); fs.appendFileSync(path.join(this.dir, 'events.log'), line + '\n');
  }
  warn(msg) { this.warnings.push({ step: this.status.step, msg }); this.status.warnings = this.warnings.length; this.log('WARN', msg); }
  progress(p) { this.status.progress = p; this.saveStatus(); }
  saveStatus() { writeJson(path.join(this.dir, 'status.json'), { ...this.status, cost: this.L.summary(), updated: new Date().toISOString() }); }
  load(step) { return readJson(this.file(step)); }
  /** Delete a step's saved result and every later one, so they run again. */
  redo(step) { for (const s of STEPS.slice(STEPS.indexOf(step))) if (fs.existsSync(this.file(s))) fs.unlinkSync(this.file(s)); }
  async step(name, fn) {
    const saved = this.load(name);
    if (saved) { this.log(`skip ${name} (saved)`); this.status.done.push(name); return saved; }
    this.status.step = name; this.progress('starting'); this.log(`=== ${name}`);
    const t = Date.now();
    const out = await fn();
    out._meta = { seconds: Math.round((Date.now() - t) / 1000), finished: new Date().toISOString(), replay: REPLAY };
    writeJson(this.file(name), out);
    this.status.done.push(name); this.saveStatus();
    this.log(`done ${name} in ${out._meta.seconds}s | spent so far $${this.L.usd.toFixed(3)}, ${this.L.credits} credits`);
    return out;
  }
  finish(extra = {}) {
    const steps = Object.fromEntries(STEPS.map((s) => [s, this.load(s)?.funnel || null]));
    const report = { id: this.id, ask: this.ask, replay: REPLAY, stopped: this.status.stopped, funnel: steps, warnings: this.warnings, cost: this.L.summary(), ...extra };
    const prev = readJson(this.file('report'));
    report.history = [...(prev?.history || []), { at: new Date().toISOString(), stopped: report.stopped, cost: { usd: report.cost.usd, credits: report.cost.credits }, done: this.status.done }];
    writeJson(this.file('report'), report);
    this.saveStatus();
    return report;
  }
}
