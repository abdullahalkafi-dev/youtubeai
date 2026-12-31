// Mixes the sound of a finished run again (music, effects, voice, clip sound) and puts it on the finished picture without
// encoding the picture again. Needs the run's render/voice.wav (KEEP_RENDER=1). The old video is left as it is.
//   node src/tools/resound.mjs <run folder> [output name]
import fs from 'node:fs';
import path from 'node:path';
import { sh } from '../lib.mjs';
import { audioArgs, musicTrack, sfxCues, SFX_DB as DB } from '../steps/render.mjs';

const SOUNDS = process.env.SOUND_DIR || '/vs/work';
const [run, name = 'final-sound2.mp4'] = process.argv.slice(2);
if (!run) throw new Error('usage: node src/tools/resound.mjs <run folder> [output name]');
const read = (f) => JSON.parse(fs.readFileSync(path.join(run, f), 'utf8'));
const voice = read('voice.json'), edit = read('edit.json');
const at = (f) => path.join(run, 'render', f);
const ff = async (args) => {
  const r = await sh('nice', ['-n', '10', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', ...args], { timeoutMs: 30 * 60_000 });
  if (r.code !== 0) throw new Error('ffmpeg failed: ' + r.err.slice(-500));
};

const timeline = voice.timeline, total = edit.total;
const music = await musicTrack(timeline, total, at('music.wav'));
const effects = sfxCues(timeline).map((c) => ({ file: path.join(SOUNDS, 'sfx', `${c.name}.wav`), at: c.at, db: DB[c.name] })).filter((e) => fs.existsSync(e.file));
await ff(audioArgs(at('voice.wav'), edit.sound, total, music, at('audio.wav'), effects));
const out = path.join(run, 'out', name);
await ff(['-i', path.join(run, 'out', 'final.mp4'), '-i', at('audio.wav'), '-filter_complex', '[1:a]loudnorm=I=-14:TP=-1:LRA=11,aresample=48000,aformat=channel_layouts=stereo[a]',
  '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-t', total.toFixed(3), out]);
console.log('written', out);
