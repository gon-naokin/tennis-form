import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeSignal, decodeSignal, waitForIce, waitForConnection } from '../docs/js/link.js';

const SDP = 'v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=candidate:1 1 udp 2113937151 192.168.1.20 51234 typ host\r\n';

test('合図は 1 行の文字になり、元の接続情報に戻せる', () => {
  const code = encodeSignal({ type: 'offer', sdp: SDP });
  assert.match(code, /^tennis-form-link:[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeSignal(code, 'offer'), { type: 'offer', sdp: SDP });
});

test('前後の文字や改行が混ざっても読める', () => {
  const code = encodeSignal({ type: 'answer', sdp: SDP });
  const messy = `  ${code.slice(0, 40)}\n${code.slice(40)}  \n`;
  assert.deepEqual(decodeSignal(messy, 'answer'), { type: 'answer', sdp: SDP });
});

test('自分の端末で作った合図を貼ると、そう分かる文を出す', () => {
  const own = encodeSignal({ type: 'offer', sdp: SDP });
  assert.throws(() => decodeSignal(own, 'answer'), /この端末で作った合図/);
});

test('空・関係ない文字・途中で切れた合図は、それぞれ文を出して断る', () => {
  assert.throws(() => decodeSignal('', 'offer'), /貼り付ける内容がありません/);
  assert.throws(() => decodeSignal(null, 'offer'), /貼り付ける内容がありません/);
  assert.throws(() => decodeSignal('https://example.com/', 'offer'), /合図ではない/);
  const code = encodeSignal({ type: 'offer', sdp: SDP });
  assert.throws(() => decodeSignal(code.slice(0, code.length - 25), 'offer'), /途中で切れている/);
  assert.throws(() => decodeSignal('tennis-form-link:' + Buffer.from('{"type":"offer","sdp":"x"}').toString('base64url'), 'offer'), /途中で切れている/);
});

/** 状態だけを持つ、接続のにせもの */
function fakePc(state) {
  const target = new EventTarget();
  Object.assign(target, state);
  return target;
}

test('候補が出そろったら待ち終わる。出そろわなくても時間で打ち切る', async () => {
  const pc = fakePc({ iceGatheringState: 'gathering' });
  const waiting = waitForIce(pc, 5000);
  pc.iceGatheringState = 'complete';
  pc.dispatchEvent(new Event('icegatheringstatechange'));
  await waiting;
  await waitForIce(fakePc({ iceGatheringState: 'complete' }));
  await waitForIce(fakePc({ iceGatheringState: 'gathering' }), 20);
});

test('つながれば resolve、失敗や時間切れなら reject', async () => {
  const ok = fakePc({ connectionState: 'connecting' });
  const waiting = waitForConnection(ok, 5000);
  ok.connectionState = 'connected';
  ok.dispatchEvent(new Event('connectionstatechange'));
  await waiting;
  await waitForConnection(fakePc({ connectionState: 'connected' }));
  await assert.rejects(waitForConnection(fakePc({ connectionState: 'failed' })), /failed/);
  await assert.rejects(waitForConnection(fakePc({ connectionState: 'new' }), 20), /timeout/);
});
