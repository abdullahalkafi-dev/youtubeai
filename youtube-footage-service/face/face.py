#!/usr/bin/env python3
"""Face matching on CPU (OpenCV YuNet detector + SFace recogniser). No cloud calls.

  face.py ref  <person> <image> [<image>...]  -> appends embeddings to /lab/work/refs.json
  face.py scan <video> <out.json> <fps> [persons,comma]  -> per-sampled-frame matches
"""
import sys, os, json, glob, shutil, subprocess, tempfile
import cv2, numpy as np

DET = '/models/yunet.onnx'
REC = '/models/sface.onnx'
REFS = '/lab/work/refs.json'


def models(size=(640, 360)):
    det = cv2.FaceDetectorYN.create(DET, '', size, 0.7, 0.3, 5000)
    rec = cv2.FaceRecognizerSF.create(REC, '')
    return det, rec


def faces_in(img, det, rec):
    h, w = img.shape[:2]
    det.setInputSize((w, h))
    _, faces = det.detect(img)
    out = []
    if faces is None:
        return out
    for f in faces:
        feat = rec.feature(rec.alignCrop(img, f))
        x, y, fw, fh = [float(v) for v in f[:4]]
        out.append({'box': [x / w, y / h, fw / w, fh / h], 'area': (fw * fh) / (w * h), 'det': float(f[14]), 'feat': feat})
    return out


def load_refs():
    return json.load(open(REFS)) if os.path.exists(REFS) else {}


def cmd_ref(person, paths):
    det, rec = models()
    refs = load_refs()
    refs.setdefault(person, [])
    n = 0
    for p in paths:
        img = cv2.imread(p)
        if img is None:
            print('unreadable', p); continue
        # big photos: keep detail but cap the longest side for speed
        s = 1200 / max(img.shape[:2])
        if s < 1:
            img = cv2.resize(img, None, fx=s, fy=s)
        fs = faces_in(img, det, rec)
        if not fs:
            print('no face in', p); continue
        best = max(fs, key=lambda f: f['area'] * f['det'])
        refs[person].append(best['feat'].flatten().tolist()); n += 1
    tmp = REFS + '.tmp'
    json.dump(refs, open(tmp, 'w'))
    os.replace(tmp, REFS)  # a job reading refs.json at the same moment never sees half a file
    print(person, 'refs now', len(refs[person]), 'added', n)


def cmd_scan(video, out, fps, only):
    refs = {k: [np.array(v, dtype=np.float32).reshape(1, -1) for v in vs] for k, vs in load_refs().items() if vs}
    if only:
        refs = {k: v for k, v in refs.items() if k in only}
    det, rec = models()
    tmp = tempfile.mkdtemp(prefix='scan_', dir='/lab/work')
    try:
        subprocess.run(['nice', '-n', '10', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-i', video, '-vf', f'fps={fps},scale=640:-2', '-q:v', '4', f'{tmp}/f_%06d.jpg'], check=True)
        files = sorted(glob.glob(f'{tmp}/f_*.jpg'))
        frames = []
        for i, fp in enumerate(files):
            img = cv2.imread(fp)
            t = i / float(fps)
            row = {'t': round(t, 2), 'faces': []}
            for f in faces_in(img, det, rec):
                sc = {}
                for person, vs in refs.items():
                    sc[person] = round(max(float(rec.match(f['feat'], v, cv2.FaceRecognizerSF_FR_COSINE)) for v in vs), 3)
                row['faces'].append({'box': [round(b, 3) for b in f['box']], 'area': round(f['area'], 4), 'scores': sc})
            frames.append(row)
            os.remove(fp)
        json.dump({'fps': fps, 'n': len(frames), 'frames': frames}, open(out, 'w'))
        print('scanned', len(frames), 'frames')
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def cmd_unref(person, n):
    # drop the last n embeddings of a person (the ones added from uploaded photos); shipped ones come first and stay
    refs = load_refs()
    if person in refs and n > 0:
        refs[person] = refs[person][:max(0, len(refs[person]) - n)]
        tmp = REFS + '.tmp'
        json.dump(refs, open(tmp, 'w'))
        os.replace(tmp, REFS)
    print(person, 'refs now', len(refs.get(person, [])))


if __name__ == '__main__':
    c = sys.argv[1]
    if c == 'unref':
        cmd_unref(sys.argv[2], int(sys.argv[3]))
    elif c == 'ref':
        cmd_ref(sys.argv[2], sys.argv[3:])
    elif c == 'scan':
        cmd_scan(sys.argv[2], sys.argv[3], float(sys.argv[4]), sys.argv[5].split(',') if len(sys.argv) > 5 else None)
