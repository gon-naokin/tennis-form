// カメラ（撮る側）：この端末のカメラ映像を、見る端末（ライブ リプレイ）へ直接送る。
// つなぐための合図は、コピーと貼り付けで渡す。仲介のサービスは使わない。

import { RTC_CONFIG, encodeSignal, decodeSignal, waitForIce } from './link.js';

const MAX_BITRATE = 4_000_000;

const $ = (sel) => document.querySelector(sel);
const dom = {
  msg: $('#cam-msg'), facing: $('#cam-facing'), paste: $('#cam-paste'), copy: $('#cam-copy'),
  status: $('#cam-status'), preview: $('#cam-preview'), manual: $('#cam-manual'),
  text: $('#cam-text'), use: $('#cam-use'), answer: $('#cam-answer'), reset: $('#cam-reset'),
};

/** つないでいる間の状態。つなぐ前は null */
let link = null;
let busy = false;

function showMessage(text) {
  dom.msg.textContent = text;
  dom.msg.hidden = !text;
}

function setStatus(text) {
  dom.status.textContent = text;
}

// 見る端末の合図を受け取り、カメラを始めて、返事を作る
async function accept(text) {
  if (link || busy) return;
  showMessage('');
  let offer = null;
  try {
    offer = decodeSignal(text, 'offer');
  } catch (e) {
    showMessage(e.message);
    return;
  }
  busy = true;
  dom.paste.disabled = true;
  let stream = null, pc = null;
  try {
    if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === 'undefined') throw new Error('このブラウザでは使えません。');
    setStatus('カメラを準備しています…');
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: dom.facing.value }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
    });
    const [track] = stream.getVideoTracks();
    try { track.contentHint = 'motion'; } catch { /* 指定できなくても送れる */ }
    dom.preview.srcObject = stream;
    dom.preview.hidden = false;
    dom.preview.play().catch(() => {});

    pc = new RTCPeerConnection(RTC_CONFIG);
    await pc.setRemoteDescription(offer);
    const sender = pc.addTrack(track, stream);
    await pc.setLocalDescription(await pc.createAnswer());
    await waitForIce(pc);

    link = { pc, stream, sender, code: encodeSignal(pc.localDescription), wakeLock: null };
    pc.addEventListener('connectionstatechange', onState);
    dom.answer.value = link.code;
    dom.copy.disabled = false;
    dom.facing.disabled = true;
    setStatus('「② 返事をコピー」を押して、見る端末で貼り付けてください。');
    try { link.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 使えなくても続ける */ }
  } catch (e) {
    stream?.getTracks().forEach((t) => t.stop());
    pc?.close();
    dom.preview.hidden = true;
    dom.paste.disabled = false;
    setStatus('');
    const message = e?.name === 'NotAllowedError' ? 'カメラの使用が許可されませんでした。ブラウザの設定で、このページにカメラを許可してください。'
      : e?.name === 'NotFoundError' ? 'カメラが見つかりませんでした。'
        : e?.name === 'Error' && e.message ? e.message
          : '準備できませんでした。両方の端末で、最初からやり直してください。';
    showMessage(message);
    console.error(e);
  } finally {
    busy = false;
  }
}

async function onState() {
  if (!link) return;
  const state = link.pc.connectionState;
  if (state === 'connected') {
    setStatus('つながりました。この端末を固定して、見る端末の画面を見てください。');
    // 動きを優先して送る（コマ数を保ち、画質のほうを落とす）
    try {
      const params = link.sender.getParameters();
      if (params.encodings?.length) params.encodings[0].maxBitrate = MAX_BITRATE;
      params.degradationPreference = 'maintain-framerate';
      await link.sender.setParameters(params);
    } catch { /* 指定できなくても送れる */ }
  } else if (state === 'disconnected') {
    setStatus('接続が不安定です。2 台を近づけて、少し待ってください。');
  } else if (state === 'failed') {
    setStatus('');
    showMessage('つながりませんでした。2 台が同じ Wi-Fi（またはテザリング）につながっているか確かめて、両方の端末で最初からやり直してください。');
  }
}

function close() {
  if (!link) return;
  link.stream.getTracks().forEach((t) => t.stop());
  link.pc.close();
  link.wakeLock?.release?.().catch?.(() => {});
  link = null;
}

dom.paste.addEventListener('click', async () => {
  let text = '';
  try {
    text = await navigator.clipboard.readText();
  } catch {
    dom.manual.open = true;
    showMessage('貼り付けができませんでした。下の「うまくコピー・貼り付けできないとき」の欄に、長押しで貼り付けてください。');
    return;
  }
  accept(text);
});
dom.use.addEventListener('click', () => accept(dom.text.value));
dom.copy.addEventListener('click', async () => {
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link.code);
    setStatus('コピーしました。見る端末で「② 返事を貼り付け」を押してください。');
  } catch {
    dom.manual.open = true;
    showMessage('コピーができませんでした。下の「うまくコピー・貼り付けできないとき」の欄から、長押しでコピーしてください。');
  }
});
dom.reset.addEventListener('click', () => { close(); location.reload(); });
window.addEventListener('pagehide', close);
// 画面を点け直したら、消えない設定を取り直す
document.addEventListener('visibilitychange', async () => {
  if (link && document.visibilityState === 'visible') {
    try { link.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 使えなくても続ける */ }
  }
});
