// 2 台（撮る端末と見る端末）を直接つなぐための「合図」を扱う。
// 合図は WebRTC の接続情報で、コピーして相手の端末に貼り付けて渡す。仲介のサービスは使わない。

const PREFIX = 'tennis-form-link:';

/** STUN などの外部サーバーは使わない。2 台が同じネットワーク（同じ Wi-Fi かテザリング）にいる前提 */
export const RTC_CONFIG = { iceServers: [] };

/** 接続情報 { type: 'offer' | 'answer', sdp } を、コピーして渡せる 1 行の文字にする */
export function encodeSignal({ type, sdp }) {
  const bytes = new TextEncoder().encode(JSON.stringify({ type, sdp }));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return PREFIX + btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/**
 * 貼り付けられた文字から接続情報を取り出す。expected は、ここで受け取るはずの種類。
 * 使えない内容なら、画面にそのまま出せる文を持った Error を投げる。
 */
export function decodeSignal(text, expected) {
  const compact = String(text ?? '').replace(/\s+/g, '');
  if (!compact) throw new Error('貼り付ける内容がありません。先にもう一方の端末で「コピー」を押してください。');
  const at = compact.indexOf(PREFIX);
  if (at < 0) throw new Error('コピーした合図ではないようです。もう一方の端末で「コピー」を押し、数秒待ってから貼り付けてください。');
  let data = null;
  try {
    let b64 = compact.slice(at + PREFIX.length).replaceAll('-', '+').replaceAll('_', '/');
    while (b64.length % 4) b64 += '=';
    const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    data = null;
  }
  const ok = data && typeof data.sdp === 'string' && data.sdp.startsWith('v=0') && (data.type === 'offer' || data.type === 'answer');
  if (!ok) throw new Error('合図が途中で切れているようです。もう一方の端末で、もう一度「コピー」を押してください。');
  if (data.type !== expected) {
    throw new Error('これはこの端末で作った合図です。もう一方の端末で「コピー」を押し、数秒待ってから貼り付けてください。');
  }
  return { type: data.type, sdp: data.sdp };
}

/** 接続の候補が出そろうのを待つ（合図は 1 回しか渡せないので、そろってから渡す）。長引いたら打ち切る */
export function waitForIce(pc, timeoutMs = 3000) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', check);
      clearTimeout(timer);
      resolve();
    };
    const check = () => { if (pc.iceGatheringState === 'complete') done(); };
    const timer = setTimeout(done, timeoutMs);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

/** つながるのを待つ。失敗か時間切れなら reject */
export function waitForConnection(pc, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const finish = (fn) => {
      pc.removeEventListener('connectionstatechange', check);
      clearTimeout(timer);
      fn();
    };
    const check = () => {
      if (pc.connectionState === 'connected') finish(resolve);
      else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') finish(() => reject(new Error('failed')));
    };
    const timer = setTimeout(() => finish(() => reject(new Error('timeout'))), timeoutMs);
    pc.addEventListener('connectionstatechange', check);
    check();
  });
}
