// One video = one job folder. Each step saves <step>.json; a re-run skips finished steps (resume after a fix or top-up).
// Files: request.json, script.txt, status.json (live progress), events.log (human readable), calls.jsonl (every paid
// call with prompt, answer and cost), <step>.json, report.json.
import fs from 'node:fs';
import path from 'node:path';
import { CFG, Ledger, mkdir, readJson, writeJson } from './lib.mjs';

export const STEPS = ['script', 'cover', 'plan', 'footage', 'look', 'choose', 'voice', 'place', 'edit', 'render', 'qa', 'deliver'];

export class Job {
  constructor(id, { script = null, title = null, scriptId = null, cap = CFG.capUsd } = {}) {
    this.id = id;
    this.dir = mkdir(path.join(CFG.root, 'runs', id));
    const req = readJson(this.file('request'));
    if (script) fs.writeFileSync(path.join(this.dir, 'script.txt'), script);
    if (!fs.existsSync(path.join(this.dir, 'script.txt'))) throw new Error('no script for job ' + id);
    this.request = req || { id, title, scriptId, cap, created: new Date().toISOString() };
    if (!req) writeJson(this.file('request'), this.request);
    this.L = new Ledger(path.join(this.dir, 'calls.jsonl'), this.request.cap ?? cap);
    this.warnings = [];
    this.status = { id, step: null, done: [], progress: '', stopped: null, warnings: 0 };
  }
  get script() { return fs.readFileSync(path.join(this.dir, 'script.txt'), 'utf8'); }
  file(name) { return path.join(this.dir, name + '.json'); }
  sub(name) { return mkdir(path.join(this.dir, name)); }
  log(...a) {
    const line = `${new Date().toISOString().slice(11, 19)} [${this.status.step || '-'}] ${a.join(' ')}`;
    console.log(line); fs.appendFileSync(path.join(this.dir, 'events.log'), line + '\n');
  }
  warn(msg) { this.warnings.push({ step: this.status.step, msg }); this.status.warnings = this.warnings.length; this.log('WARN', msg); }
  progress(p) { this.status.progress = p; this.saveStatus(); }
  saveStatus() { writeJson(path.join(this.dir, 'status.json'), { ...this.status, cost: this.L.summary(), updated: new Date().toISOString() }); }
  load(step) { return readJson(this.file(step)); }
  /** Delete a step's saved result and every later one, so they run again. */
  redo(step) {
    // the last choice of clips stays readable (SOUND_KEEP_VOICE), and new pictures need a new approval
    if (fs.existsSync(this.file('choose'))) fs.copyFileSync(this.file('choose'), this.file('choose.prev'));
    if (STEPS.indexOf(step) <= STEPS.indexOf('place')) fs.rmSync(path.join(this.dir, 'approved'), { force: true });
    for (const s of STEPS.slice(STEPS.indexOf(step))) if (fs.existsSync(this.file(s))) fs.unlinkSync(this.file(s));
  }
  async step(name, fn) {
    const saved = this.load(name);
    if (saved) { this.log(`skip ${name} (saved)`); this.status.done.push(name); return saved; }
    this.status.step = name; this.progress('starting'); this.log(`=== ${name}`);
    const t = Date.now();
    const out = await fn();
    out._meta = { seconds: Math.round((Date.now() - t) / 1000), finished: new Date().toISOString(), usdSoFar: +this.L.usd.toFixed(4) };
    writeJson(this.file(name), out);
    this.status.done.push(name); this.saveStatus();
    this.log(`done ${name} in ${out._meta.seconds}s | spent so far $${this.L.usd.toFixed(3)}`);
    return out;
  }
  finish(extra = {}) {
    const steps = Object.fromEntries(STEPS.map((s) => [s, this.load(s)?._meta || null]));
    const report = { id: this.id, stopped: this.status.stopped, steps, warnings: this.warnings, cost: this.L.summary(), ...extra };
    const prev = readJson(this.file('report'));
    report.history = [...(prev?.history || []), { at: new Date().toISOString(), stopped: report.stopped, usd: report.cost.usd, done: this.status.done }];
    writeJson(this.file('report'), report);
    this.saveStatus();
    return report;
  }
}
