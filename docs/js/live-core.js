// ライブ リプレイの計算部分。カメラや画面には触れない（Node でそのままテストできる）。
// 撮りながら届く骨格のコマを貯め、ショットを見つけたら 1 回だけ知らせる。

import { buildSeries, findServes, findStrokes } from './pose-math.js';
import { evaluateServe, summarize, OVERHEAD } from './coaching.js';

const KEEP_SECONDS = 14;   // 直近これだけのコマを持っておく
const SCAN_EVERY = 0.4;    // ショット探しをやり直す間隔（秒）
const SETTLE = 1.2;        // インパクトからこれだけ経ってから確定する（打ったあとの動きも見て判断するため）
const SAME_SHOT = 0.9;     // これより近いインパクトは同じ 1 球とみなす
const EDGE = 1.0;          // 貯めたコマの先頭からこれ以内のインパクトは、前半が欠けているので採らない

export class ShotWatcher {
  /** @param {{ shot: string, hand: 'right'|'left', view: 'side'|'back' }} options */
  constructor({ shot, hand, view }) {
    this.shot = shot;
    this.hand = hand;
    this.view = view;
    this.frames = [];
    this.found = [];      // 知らせ済みのインパクトの時刻
    this.lastScan = -Infinity;
  }

  /**
   * コマを 1 つ足す。新しく確定したショットがあれば返す（なければ空の配列）。
   * @param {{ t: number, pts: object[] | null }} frame t は撮影開始からの秒数
   * @returns {{ t: number, results: object[], measured: number, good: number }[]}
   */
  push(frame) {
    const frames = this.frames;
    frames.push(frame);
    while (frames.length && frame.t - frames[0].t > KEEP_SECONDS) frames.shift();
    if (frame.t - this.lastScan < SCAN_EVERY) return [];
    this.lastScan = frame.t;

    const candidates = OVERHEAD.has(this.shot) ? findServes(frames, this.hand) : findStrokes(frames, this.hand);
    const fresh = [];
    let series = null;
    for (const candidate of candidates) {
      const t = frames[candidate.impact].t;
      if (frame.t - t < SETTLE) continue;
      if (t - frames[0].t < EDGE) continue;
      if (this.found.some((seen) => Math.abs(seen - t) < SAME_SHOT)) continue;
      this.found.push(t);
      series ??= buildSeries(frames, this.hand);
      const results = evaluateServe({ frames, series, serve: candidate, view: this.view, hand: this.hand, shot: this.shot });
      const { measured, good } = summarize(results);
      fresh.push({ t, results, measured, good });
    }
    this.found = this.found.filter((seen) => frame.t - seen < KEEP_SECONDS * 2);
    return fresh;
  }
}

/**
 * [from, to] の区間をいちばんよく含む録画の区切りを選ぶ。まだ録り終わっていなければ null。
 * 区切りは { start, end, ... }（撮影開始からの秒数）。区切りは互い違いに重ねて録っているので、
 * ふつうは区間をまるごと含むものが 1 つある。
 */
export function pickSegment(segments, from, to) {
  let best = null, bestCover = 0;
  for (const segment of segments) {
    if (segment.end < to) continue; // 区間の終わりまで録れていない
    const cover = Math.min(segment.end, to) - Math.max(segment.start, from);
    if (cover > bestCover) { best = segment; bestCover = cover; }
  }
  return best;
}

/** 残り時間の表示。90 → "1:30" */
export function formatCountdown(seconds) {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
