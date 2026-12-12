// The ECG paper. Every heartbeat a server sends or hears is a spike on its line,
// so a server that hears nothing draws a flat one.

import { HEARTBEAT } from './raft.js';

const PX_PER_MS = 1.15;
const PEN_MARGIN = 26; // the pen stays still near the right edge, the paper moves
const PAPER = '#ffe9e3';
const INK = '#23305a';
const ALARM = '#c8400a';
const GRID = '#f8d0c5';
const GRID_BOLD = '#f0b3a4';
const HIGHLIGHTER = '#ffd24a88';

// One heartbeat as [ms after the beat, height], in the familiar P-QRS-T shape.
const BEAT = [[0, 0], [3, 0.14], [6, 0], [8, -0.12], [11, 1], [14, -0.34], [16, 0], [21, 0.2], [26, 0]];
const BEAT_LENGTH = 26;

export class Chart {
  constructor(canvas, size) {
    this.canvas = canvas;
    this.rows = Array.from({ length: size }, () => ({
      beats: [], // { at, height }
      spans: [{ at: 0, state: 'follower' }], // what the server was, and from when
      notes: [], // { at, text }
    }));
  }

  beat(id, at, height) {
    const { beats } = this.rows[id];
    if (beats.length && at - beats.at(-1).at < BEAT_LENGTH) return; // would overlap
    beats.push({ at, height });
  }

  note(id, at, text) {
    this.rows[id].notes.push({ at, text });
  }

  setState(id, at, state) {
    const { spans } = this.rows[id];
    if (spans.at(-1).state !== state) spans.push({ at, state });
  }

  draw(now) {
    const { canvas } = this;
    const ratio = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    const pen = width - PEN_MARGIN;
    const x = (at) => pen - (now - at) * PX_PER_MS;
    const start = now - pen / PX_PER_MS - BEAT_LENGTH;
    const rowHeight = height / this.rows.length;

    this.drawLeaderBands(ctx, x, now, rowHeight);
    this.drawGrid(ctx, x, start, width, height);
    this.rows.forEach((row, i) => {
      // Forget what has scrolled off the paper.
      while (row.beats.length && row.beats[0].at < start) row.beats.shift();
      while (row.notes.length && row.notes[0].at < start - 100) row.notes.shift();
      while (row.spans.length > 1 && row.spans[1].at < start) row.spans.shift();
      this.drawRow(ctx, row, x, now, start, (i + 0.62) * rowHeight, rowHeight * 0.5);
    });
  }

  // Time spent as leader is marked with a highlighter.
  drawLeaderBands(ctx, x, now, rowHeight) {
    ctx.fillStyle = HIGHLIGHTER;
    this.rows.forEach(({ spans }, i) => {
      spans.forEach(({ at, state }, s) => {
        const end = spans[s + 1]?.at ?? now;
        if (state === 'leader') ctx.fillRect(x(at), i * rowHeight + 3, x(end) - x(at), rowHeight - 6);
      });
    });
  }

  // One big square is one heartbeat interval.
  drawGrid(ctx, x, start, width, height) {
    const small = HEARTBEAT / 5;
    const line = (bold, x1, y1, x2, y2) => {
      ctx.strokeStyle = bold ? GRID_BOLD : GRID;
      ctx.lineWidth = bold ? 1 : 0.6;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    };
    for (let i = Math.ceil(start / small); x(i * small) < width; i++) {
      line(i % 5 === 0, x(i * small), 0, x(i * small), height);
    }
    const step = small * PX_PER_MS;
    for (let i = 0; i * step < height; i++) line(i % 5 === 0, 0, i * step, width, i * step);
  }

  drawRow(ctx, row, x, now, start, base, scale) {
    row.spans.forEach(({ at, state }, s) => {
      const from = Math.max(at, start);
      const to = row.spans[s + 1]?.at ?? now;

      const times = [from];
      if (state === 'candidate') {
        for (let t = Math.ceil(from / 4) * 4; t < to; t += 4) times.push(t);
      } else if (state !== 'down') {
        for (const beat of row.beats) {
          for (const [dt] of BEAT) {
            if (beat.at + dt > from && beat.at + dt < to) times.push(beat.at + dt);
          }
        }
      }
      times.push(to);

      ctx.strokeStyle = state === 'candidate' ? ALARM : INK;
      ctx.lineWidth = state === 'down' ? 3.2 : 1.8;
      ctx.beginPath();
      for (const t of times) ctx.lineTo(x(t), base - heightAt(row, state, t) * scale);
      ctx.stroke();
    });

    const { state } = row.spans.at(-1);
    ctx.fillStyle = INK;
    ctx.beginPath();
    ctx.arc(x(now), base - heightAt(row, state, now) * scale, 3.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = '600 11px "Azeret Mono", monospace';
    ctx.lineWidth = 4;
    ctx.strokeStyle = PAPER;
    for (const { at, text } of row.notes) {
      ctx.strokeText(text, x(at) + 4, base + 10);
      ctx.fillText(text, x(at) + 4, base + 10);
    }
  }
}

// How high the pen is at time t.
function heightAt(row, state, t) {
  if (state === 'down') return 0;
  // A candidate trembles. This depends only on time, so it scrolls without changing.
  if (state === 'candidate') return 0.32 * Math.sin(t * 0.9) + 0.26 * Math.sin(t * 2.3 + 1);

  const beat = row.beats.findLast((b) => b.at <= t);
  const next = beat ? BEAT.findIndex(([dt]) => beat.at + dt > t) : -1;
  if (next === -1) return 0;
  const [t0, h0] = BEAT[next - 1];
  const [t1, h1] = BEAT[next];
  return beat.height * (h0 + ((h1 - h0) * (t - beat.at - t0)) / (t1 - t0));
}
