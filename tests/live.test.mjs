// ライブ リプレイ：撮りながら届くコマからショットを 1 回ずつ見つける部分のテスト。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ShotWatcher, pickSegment, formatCountdown } from '../docs/js/live-core.js';
import { near, figure, serveClip } from './helpers.mjs';

// 真横から見たスイングを、指定した時刻（秒）に入れた長い動画。30fps。
function swings(at, seconds) {
  const frames = [];
  for (let i = 0; i < seconds * 30; i++) {
    const t = i / 30;
    let level = 0.05, knee = 172;
    for (const hit of at) {
      const d = t - hit;
      if (d >= -0.7 && d < -0.3) { level = 0.05 + (-0.45) * ((d + 0.7) / 0.4); knee = 172 - 32 * ((d + 0.7) / 0.4); }
      else if (d >= -0.3 && d < -0.25) { level = -0.4; knee = 140; }
      else if (d >= -0.25 && d <= 0) { const u = (d + 0.25) / 0.25; level = -0.4 + 0.9 * u * u; knee = 140; }
      else if (d > 0 && d < 0.5) { level = 0.5 - 0.45 * (d / 0.5); knee = 140 + 32 * (d / 0.5); }
    }
    frames.push({ t, pts: figure({ raise: level, bend: knee }) });
  }
  return frames;
}

function feed(watcher, frames) {
  const events = [];
  for (const frame of frames) for (const shot of watcher.push(frame)) events.push({ at: frame.t, ...shot });
  return events;
}

test('フォアハンドを 3 球打つと、3 回だけ知らせる。知らせるのは打って 1〜2 秒後', () => {
  const watcher = new ShotWatcher({ shot: 'forehand', hand: 'right', view: 'side' });
  const events = feed(watcher, swings([3, 9, 20], 26));
  assert.equal(events.length, 3);
  [3, 9, 20].forEach((hit, i) => {
    near(events[i].t, hit, 0.1, `impact ${i}`);
    const lag = events[i].at - events[i].t;
    assert.ok(lag >= 1.2 && lag < 2.2, `lag ${lag}`);
  });
  const first = events[0];
  assert.equal(first.results.length, 3);
  assert.equal(first.results.find((r) => r.id === 'impact-front').status, 'good');
  assert.equal(first.measured, 2);
  assert.equal(first.good, 2);
});

test('長く撮り続けても、古いコマは捨てて同じ球を二度知らせない', () => {
  const watcher = new ShotWatcher({ shot: 'forehand', hand: 'right', view: 'side' });
  const events = feed(watcher, swings([5], 60));
  assert.equal(events.length, 1);
  assert.ok(watcher.frames.length <= 14 * 30 + 2, `frames kept ${watcher.frames.length}`);
});

test('打っていない間は何も知らせない', () => {
  const watcher = new ShotWatcher({ shot: 'forehand', hand: 'right', view: 'side' });
  assert.equal(feed(watcher, swings([], 20)).length, 0);
});

test('サーブは、サーブの探し方で見つける。骨格を読めないコマが混ざっても落ちない', () => {
  const { frames } = serveClip({ trophy: { raise: 0.5, elbow: 90, toss: 0.9, bend: 110 }, impact: { raise: 1, elbow: 178, toss: 0.3, bend: 172 } });
  const idle = (from, n) => Array.from({ length: n }, (_, i) => ({ t: from + i / 30, pts: i % 9 === 0 ? null : figure({ raise: 0.1, bend: 175 }) }));
  const stream = [...idle(0, 90), ...frames.map((f) => ({ t: f.t + 3, pts: f.pts })), ...idle(5.05, 120)];
  const serve = feed(new ShotWatcher({ shot: 'serve', hand: 'right', view: 'back' }), stream);
  assert.equal(serve.length, 1);
  near(serve[0].t, 4.4, 0.1);
  assert.ok(serve[0].results.some((r) => r.id === 'impact-elbow' && r.status === 'good'));
  // 同じ映像をフォアハンドとして見ても、落ちずに動く（見つかるかどうかは問わない）
  assert.doesNotThrow(() => feed(new ShotWatcher({ shot: 'forehand', hand: 'right', view: 'side' }), stream));
});

test('pickSegment: 区間をまるごと含む録画を選ぶ。録り終わっていなければ null', () => {
  const segments = [{ start: 0, end: 8, id: 'a' }, { start: 4, end: 12, id: 'b' }, { start: 8, end: 16, id: 'c' }];
  assert.equal(pickSegment(segments, 5, 9).id, 'b');
  assert.equal(pickSegment(segments, 1, 5).id, 'a');
  assert.equal(pickSegment(segments, 9.5, 13.5).id, 'c');
  assert.equal(pickSegment(segments, 14, 18), null, '終わりまで録れていない');
  assert.equal(pickSegment([], 1, 2), null);
});

test('formatCountdown', () => {
  assert.equal(formatCountdown(180), '3:00');
  assert.equal(formatCountdown(89.2), '1:30');
  assert.equal(formatCountdown(0.4), '0:01');
  assert.equal(formatCountdown(-3), '0:00');
});
