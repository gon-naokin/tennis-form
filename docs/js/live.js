// ライブ リプレイ（1 台版）：カメラで撮りながら骨格を読み、ショットを見つけたら、
// 決めた時間だけ遅らせてその球を再生する。映像は端末の外に出さない。

import { BONES, JOINTS, armOf, toPoints } from './pose-math.js';
import { SHOTS, VIEWS, momentNames } from './coaching.js';
import { ShotWatcher, pickSegment, formatCountdown } from './live-core.js';
import { createLandmarker } from './landmarker.js';
import { RTC_CONFIG, encodeSignal, decodeSignal, waitForIce, waitForConnection } from './link.js';

const SEGMENT_SECONDS = 8;   // 録画 1 区切りの長さ。2 本を半分ずらして録るので、4 秒の区間は必ずどれかに収まる
const PRE = 2.5;             // インパクトの何秒前から見せるか
const POST = 1.5;            // 〜何秒後まで
const KEEP_SEGMENTS = 5;     // 手元に残す区切りの数（ショットに使われた区切りは、その球が残るかぎり残る）
const KEEP_SHOTS = 30;       // 一覧に残す球の数
const REPLAY_RATE = 0.5;     // リプレイの速さ
const REPLAY_LOOPS = 2;      // 1 球を何回繰り返すか
const CANVAS_LONG_SIDE = 960; // 録画と表示に使う絵の長辺（大きいほど重い）
const DRAW_MIN_VIS = 0.3;
const DELAYS = [[0, 'すぐ（約 10 秒後）'], [30, '30 秒'], [60, '1 分'], [120, '2 分'], [180, '3 分']];

const $ = (sel) => document.querySelector(sel);
const dom = {
  msg: $('#live-msg'), setup: $('#setup'), live: $('#live'),
  shot: $('#opt-shot'), view: $('#opt-view'), delay: $('#opt-delay'), camera: $('#opt-camera'), hand: $('#opt-hand'),
  start: $('#start'), stop: $('#stop'),
  camVideo: $('#cam'), canvas: $('#view'), status: $('#status'),
  replay: $('#replay'), idle: $('#idle'), info: $('#replay-info'), checks: $('#replay-checks'), shots: $('#shots'),
  pair: $('#pair'), pairCopy: $('#pair-copy'), pairPaste: $('#pair-paste'), pairStatus: $('#pair-status'), pairManual: $('#pair-manual'),
  pairOffer: $('#pair-offer'), pairText: $('#pair-text'), pairUse: $('#pair-use'), pairCancel: $('#pair-cancel'),
};

const pref = {
  get(key, fallback) { try { return localStorage.getItem(`tennis-form:${key}`) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(`tennis-form:${key}`, value); } catch { /* 保存できなくても動く */ } },
};

for (const [value, label] of Object.entries(SHOTS)) dom.shot.append(new Option(label, value));
for (const [value, label] of Object.entries(VIEWS)) dom.view.append(new Option(label, value));
for (const [value, label] of DELAYS) dom.delay.append(new Option(label, String(value)));
dom.shot.value = pref.get('shot', 'serve') in SHOTS ? pref.get('shot', 'serve') : 'serve';
dom.view.value = pref.get('view', 'side') in VIEWS ? pref.get('view', 'side') : 'side';
dom.delay.value = DELAYS.some(([v]) => String(v) === pref.get('live-delay', '180')) ? pref.get('live-delay', '180') : '180';
dom.hand.value = pref.get('hand', 'right') === 'left' ? 'left' : 'right';

/** 撮影中の状態。止めたら null */
let session = null;

function showMessage(text) {
  dom.msg.textContent = text;
  dom.msg.hidden = !text;
}

// ---------------------------------------------------------------- 骨格の描画（録画する絵に描き込む）

function drawSkeleton(ctx, pts, H, hand) {
  const arm = armOf(hand);
  const ok = (p) => p && p.v >= DRAW_MIN_VIS;
  const width = Math.max(2.5, H / 150);
  ctx.lineCap = 'round';
  for (const pass of [0, 1]) {
    for (const [a, b] of BONES) {
      const p = pts[a], q = pts[b];
      if (!ok(p) || !ok(q)) continue;
      const isArm = (a === arm.shoulder && b === arm.elbow) || (a === arm.elbow && b === arm.wrist);
      ctx.beginPath();
      ctx.moveTo(p.x * H, p.y * H);
      ctx.lineTo(q.x * H, q.y * H);
      ctx.strokeStyle = pass === 0 ? 'rgba(0, 0, 0, 0.6)' : isArm ? '#ffd23f' : '#7cf3c5';
      ctx.lineWidth = pass === 0 ? width + 3 : width;
      ctx.stroke();
    }
  }
  for (const i of JOINTS) {
    if (!ok(pts[i])) continue;
    ctx.beginPath();
    ctx.arc(pts[i].x * H, pts[i].y * H, width * 1.1, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
  }
}

// ---------------------------------------------------------------- 撮影の開始と停止

async function start() {
  if (session) return;
  showMessage('');
  dom.start.disabled = true;
  dom.start.textContent = '準備しています…';
  const options = {
    shot: dom.shot.value, view: dom.view.value, hand: dom.hand.value,
    delay: Number(dom.delay.value), facing: dom.camera.value,
  };
  pref.set('shot', options.shot); pref.set('view', options.view); pref.set('hand', options.hand);
  pref.set('live-delay', String(options.delay));

  let stream = null, pc = null;
  try {
    if (typeof MediaRecorder === 'undefined') throw new Error('このブラウザでは録画ができません。');
    if (options.facing === 'remote') {
      ({ stream, pc } = await remoteSource());
    } else {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('このブラウザではカメラを使えません。');
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: options.facing }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      });
    }
    const landmarker = await createLandmarker();
    dom.camVideo.srcObject = stream;
    await dom.camVideo.play();
    await waitForPicture(dom.camVideo);
    await begin(stream, landmarker, options, pc);
  } catch (e) {
    stream?.getTracks().forEach((track) => track.stop());
    pc?.close();
    const text = e?.name === 'Cancelled' ? ''
      : e?.name === 'NotAllowedError' ? 'カメラの使用が許可されませんでした。ブラウザの設定で、このページにカメラを許可してください。'
      : e?.name === 'NotFoundError' ? 'カメラが見つかりませんでした。'
        : (e?.message || 'カメラを始められませんでした。');
    showMessage(text);
    console.error(e);
  } finally {
    dom.start.disabled = false;
    dom.start.textContent = '撮影を始める';
  }
}

// 映像の大きさが分かるまで待つ（別の端末から受け取るときは、最初のコマが届くまで少しかかる）
async function waitForPicture(video, timeoutMs = 10000) {
  const since = performance.now();
  while (!video.videoWidth) {
    if (performance.now() - since > timeoutMs) throw new Error('映像が届きませんでした。両方の端末でやり直してください。');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function begin(stream, landmarker, options, pc = null) {
  const video = dom.camVideo;
  // 受け取る映像は、はじめ小さく届いてあとから大きくなるので、縮尺は最初の大きさに合わせず長辺を固定する
  const fit = CANVAS_LONG_SIDE / Math.max(video.videoWidth, video.videoHeight);
  const scale = pc ? fit : Math.min(1, fit);
  const W = Math.round(video.videoWidth * scale), H = Math.round(video.videoHeight * scale);
  dom.canvas.width = W;
  dom.canvas.height = H;
  const ctx = dom.canvas.getContext('2d');
  const aspect = W / H;

  const t0 = performance.now();
  const now = () => (performance.now() - t0) / 1000;
  const s = {
    options, stream, landmarker, now, pc,
    watcher: new ShotWatcher(options),
    segments: [], shots: [], recorders: [], timers: [],
    running: true, frames: 0, lastStamp: 0, playing: null, wakeLock: null,
  };
  session = s;

  // 録画：骨格を描き込んだ絵を、2 本の録画機で半分ずらして録り続ける
  const canvasStream = dom.canvas.captureStream(30);
  const mimeType = ['video/mp4', 'video/webm;codecs=vp9', 'video/webm'].find((type) => MediaRecorder.isTypeSupported(type)) ?? '';
  const record = () => {
    if (!s.running) return;
    const recorder = new MediaRecorder(canvasStream, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: 3_000_000 });
    const chunks = [];
    const startedAt = now();
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = () => {
      s.recorders = s.recorders.filter((r) => r !== recorder);
      if (chunks.length) s.segments.push({ start: startedAt, end: now(), blob: new Blob(chunks, { type: recorder.mimeType }) });
      // ショットに割り当て済みの区切りは球のほうが持っているので、ここでは新しいものだけ残す
      while (s.segments.length > KEEP_SEGMENTS) s.segments.shift();
      record();
    };
    recorder.start();
    s.recorders.push(recorder);
    s.timers.push(setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, SEGMENT_SECONDS * 1000));
  };
  record();
  s.timers.push(setTimeout(record, (SEGMENT_SECONDS / 2) * 1000));

  // 撮る端末との接続が切れたら、止めて知らせる
  pc?.addEventListener('connectionstatechange', () => {
    if (session !== s || pc.connectionState !== 'failed') return;
    stop();
    showMessage('撮る端末との接続が切れました。両方の端末で、最初からやり直してください。');
  });

  // 画面を点けたままにする（対応していれば）
  try { s.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 使えなくても続ける */ }

  dom.setup.hidden = true;
  dom.live.hidden = false;
  renderShots();

  // 1 コマごと：骨格を読む → 絵に描く → ショットを探す
  const onFrame = () => {
    if (!s.running) return;
    const stamp = Math.max(s.lastStamp + 1, Math.round(performance.now()));
    s.lastStamp = stamp;
    let pts = null;
    try {
      const found = landmarker.detectForVideo(video, stamp).landmarks?.[0];
      pts = found ? toPoints(found, aspect) : null;
    } catch (e) {
      console.error(e);
    }
    ctx.drawImage(video, 0, 0, W, H);
    if (pts) drawSkeleton(ctx, pts, H, options.hand);
    s.frames += 1;
    for (const shot of s.watcher.push({ t: now(), pts })) addShot(shot);
    schedule();
  };
  const schedule = () => {
    if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) video.requestVideoFrameCallback(onFrame);
    else requestAnimationFrame(onFrame);
  };
  schedule();

  s.timers.push(setInterval(tick, 250));
}

function stop() {
  const s = session;
  if (!s) return;
  s.running = false;
  session = null;
  for (const timer of s.timers) { clearTimeout(timer); clearInterval(timer); }
  for (const recorder of s.recorders) { try { recorder.onstop = null; recorder.stop(); } catch { /* 止まっていれば何もしない */ } }
  s.stream.getTracks().forEach((track) => track.stop());
  s.pc?.close();
  s.wakeLock?.release?.().catch?.(() => {});
  try { s.landmarker.close(); } catch { /* 閉じられなくても支障なし */ }
  dom.replay.pause();
  dom.replay.removeAttribute('src');
  for (const shot of s.shots) if (shot.url) URL.revokeObjectURL(shot.url);
  dom.camVideo.srcObject = null;
  dom.live.hidden = true;
  dom.setup.hidden = false;
}

// ---------------------------------------------------------------- 別の端末（撮る側）とつなぐ

/** つなぐ手続きの途中の状態。手続きをしていないときは null */
let pairing = null;

function setPairStatus(text) {
  dom.pairStatus.textContent = text;
}

// 合図を作って画面に出し、撮る端末の返事が貼り付けられてつながるまで待つ
async function remoteSource() {
  if (typeof RTCPeerConnection === 'undefined') throw new Error('このブラウザでは 2 台をつなげません。');
  const pc = new RTCPeerConnection(RTC_CONFIG);
  try {
    pc.addTransceiver('video', { direction: 'recvonly' });
    const gotStream = new Promise((resolve) => {
      pc.addEventListener('track', (e) => resolve(e.streams[0] ?? new MediaStream([e.track])), { once: true });
    });
    await pc.setLocalDescription(await pc.createOffer());
    await waitForIce(pc);
    const code = encodeSignal(pc.localDescription);
    dom.pairOffer.value = code;
    dom.pairText.value = '';
    setPairStatus('');
    dom.setup.hidden = true;
    dom.pair.hidden = false;
    await new Promise((resolve, reject) => { pairing = { pc, code, resolve, reject, busy: false }; });
    const stream = await Promise.race([
      gotStream,
      new Promise((_, reject) => setTimeout(() => reject(new Error('映像が届きませんでした。両方の端末でやり直してください。')), 5000)),
    ]);
    return { stream, pc };
  } catch (e) {
    pc.close();
    throw e;
  } finally {
    pairing = null;
    dom.pair.hidden = true;
    dom.setup.hidden = false;
  }
}

// 撮る端末の返事を受け取って、つなぐ
async function applyAnswer(text) {
  const p = pairing;
  if (!p || p.busy) return;
  let answer = null;
  try {
    answer = decodeSignal(text, 'answer');
  } catch (e) {
    setPairStatus(e.message);
    return;
  }
  p.busy = true;
  setPairStatus('つないでいます…');
  try {
    await p.pc.setRemoteDescription(answer);
    await waitForConnection(p.pc);
    p.resolve();
  } catch (e) {
    console.error(e);
    p.reject(new Error('つながりませんでした。2 台が同じ Wi-Fi（またはテザリング）につながっているか確かめて、両方の端末で最初からやり直してください。'));
  }
}

dom.pairCopy.addEventListener('click', async () => {
  if (!pairing) return;
  try {
    await navigator.clipboard.writeText(pairing.code);
    setPairStatus('コピーしました。撮る端末で「① 合図を貼り付け」を押してください。');
  } catch {
    dom.pairManual.open = true;
    setPairStatus('コピーができませんでした。下の「うまくコピー・貼り付けできないとき」の欄から、長押しでコピーしてください。');
  }
});
dom.pairPaste.addEventListener('click', async () => {
  let text = '';
  try {
    text = await navigator.clipboard.readText();
  } catch {
    dom.pairManual.open = true;
    setPairStatus('貼り付けができませんでした。下の「うまくコピー・貼り付けできないとき」の欄に、長押しで貼り付けてください。');
    return;
  }
  applyAnswer(text);
});
dom.pairUse.addEventListener('click', () => applyAnswer(dom.pairText.value));
dom.pairCancel.addEventListener('click', () => {
  pairing?.reject(Object.assign(new Error('cancelled'), { name: 'Cancelled' }));
});

// ---------------------------------------------------------------- ショットの登録と再生

function addShot(found) {
  const s = session;
  s.shots.push({
    id: `${Date.now()}-${s.shots.length}`,
    number: (s.shots[s.shots.length - 1]?.number ?? 0) + 1,
    t: found.t, dueAt: found.t + s.options.delay,
    from: Math.max(0, found.t - PRE), to: found.t + POST,
    results: found.results, measured: found.measured, good: found.good,
    url: null, offset: 0, endOffset: 0, played: false,
  });
  while (s.shots.length > KEEP_SHOTS) {
    const old = s.shots.shift();
    if (old.url) URL.revokeObjectURL(old.url);
  }
  renderShots();
}

// 0.25 秒ごと：録り終わった区切りを球に割り当て、時間が来た球を再生する
function tick() {
  const s = session;
  if (!s) return;
  for (const shot of s.shots) {
    if (shot.url) continue;
    const segment = pickSegment(s.segments, shot.from, shot.to);
    if (!segment) continue;
    shot.url = URL.createObjectURL(segment.blob);
    shot.offset = Math.max(0, shot.from - segment.start);
    shot.endOffset = Math.max(shot.offset + 0.5, shot.to - segment.start);
  }
  if (!s.playing) {
    const due = s.shots.find((shot) => !shot.played && shot.url && s.now() >= shot.dueAt);
    if (due) play(due);
  }
  const received = !s.pc ? ''
    : s.pc.connectionState === 'disconnected' ? '　撮る端末からの映像が止まっています'
      : `　受信 ${dom.camVideo.videoWidth}×${dom.camVideo.videoHeight}`;
  dom.status.textContent = `撮影中　${formatCountdown(s.now())}　見つけた球 ${s.shots.length ? s.shots[s.shots.length - 1].number : 0}${received}`;
  renderShots();
}

function play(shot) {
  const s = session;
  if (!s || !shot.url) return;
  const video = dom.replay;
  s.playing = shot;
  shot.played = true;
  let loops = 0;
  const finish = () => {
    video.removeEventListener('timeupdate', onTime);
    video.removeEventListener('ended', onEnded);
    video.pause();
    if (session?.playing === shot) session.playing = null;
    dom.idle.hidden = false;
  };
  const again = () => {
    loops += 1;
    if (loops >= REPLAY_LOOPS) { finish(); return; }
    video.currentTime = shot.offset;
    video.play().catch(() => {});
  };
  const onTime = () => { if (video.currentTime >= shot.endOffset) again(); };
  const onEnded = () => again();
  video.addEventListener('timeupdate', onTime);
  video.addEventListener('ended', onEnded);
  video.src = shot.url;
  video.addEventListener('loadedmetadata', () => {
    video.currentTime = shot.offset;
    video.playbackRate = REPLAY_RATE;
    video.play().catch(() => finish());
  }, { once: true });
  dom.idle.hidden = true;
  renderReplayInfo(shot);
  dom.replay.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

const STATUS = { good: '◎ 良い', hint: '△ 見直し', info: '・ 参考', na: '— 測れず' };

function renderReplayInfo(shot) {
  const s = session;
  const label = SHOTS[s.options.shot];
  dom.info.textContent = shot.measured
    ? `${label} ${shot.number} 球目　測れた ${shot.measured} 項目のうち ${shot.good} 項目が目安どおり`
    : `${label} ${shot.number} 球目`;
  dom.checks.replaceChildren();
  for (const r of shot.results) {
    if (r.status === 'na') continue;
    const li = document.createElement('li');
    li.className = `coach-item is-${r.status}`;
    const status = document.createElement('span');
    status.className = 'coach-status';
    status.textContent = STATUS[r.status];
    const body = document.createElement('div');
    body.className = 'coach-body';
    const title = document.createElement('p');
    title.className = 'coach-title';
    const name = document.createElement('span');
    name.className = 'coach-name';
    name.textContent = `${r.title}（${momentNames(s.options.shot)[r.moment]}）`;
    const value = document.createElement('span');
    value.className = 'coach-value';
    value.textContent = r.valueText;
    title.append(name, value);
    const text = document.createElement('p');
    text.className = 'coach-text';
    text.textContent = r.text;
    body.append(title, text);
    li.append(status, body);
    dom.checks.append(li);
  }
}

function renderShots() {
  const s = session;
  if (!s) return;
  const rows = [...s.shots].reverse().map((shot) => {
    const li = document.createElement('li');
    li.className = 'live-shot';
    const name = document.createElement('span');
    name.className = 'live-shot-name';
    name.textContent = `${shot.number} 球目`;
    const state = document.createElement('span');
    state.className = 'live-shot-state';
    const wait = shot.dueAt - s.now();
    state.textContent = s.playing === shot ? '再生中'
      : !shot.url ? '録画を待っています'
        : shot.played ? '再生済み'
          : wait > 0 ? `あと ${formatCountdown(wait)}` : 'まもなく再生';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn small';
    button.textContent = '見る';
    button.disabled = !shot.url || !!s.playing;
    button.dataset.shot = shot.id;
    li.append(name, state, button);
    return li;
  });
  if (!rows.length) {
    const li = document.createElement('li');
    li.className = 'muted small';
    li.textContent = 'まだ球を見つけていません。全身が映る位置で打ってみてください。';
    rows.push(li);
  }
  dom.shots.replaceChildren(...rows);
}

dom.shots.addEventListener('click', (e) => {
  const id = e.target.closest('button')?.dataset.shot;
  const shot = session?.shots.find((item) => item.id === id);
  if (shot && !session.playing) play(shot);
});
dom.start.addEventListener('click', start);
dom.stop.addEventListener('click', stop);
window.addEventListener('pagehide', stop);
