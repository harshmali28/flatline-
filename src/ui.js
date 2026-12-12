// Draws the cluster and turns clicks into disasters. All of Raft lives in
// raft.js; this file only looks at it.

import { Cluster, causeChaos } from './cluster.js';
import { CANDIDATE, LEADER } from './raft.js';
import { RULES } from './safety.js';
import { SCENARIOS, Tour } from './scenarios.js';
import { Chart } from './chart.js';

const $ = (id) => document.getElementById(id);
const S = (id) => `S${id + 1}`;
const params = new URLSearchParams(location.search);

const CENTER = { x: 300, y: 218 };
const RING = { x: 200, y: 163 };
const LOG_COLUMNS = 7;
const FEED_LINES = 6;
const CHAOS_EVERY = 240; // simulated ms
const TERM_COLORS = ['#2a6592', '#ab4a26', '#664a9b', '#39752f', '#9c376c', '#7d6010'];

let cluster;
let chart;
let servers; // the SVG parts of each server
let positions;
let pairs; // every two servers with a cable between them
let feed;
let tour = null;
let captionUntil = 0; // keeps a scenario's last caption up for a moment
let chaosAt = null; // when the next random fault is due, or null
let writes = 0;
let running = !matchMedia('(prefers-reduced-motion: reduce)').matches;
let sheetIsStale = true;

// ---- Setup -------------------------------------------------------------------

function reset(size) {
  const seed = Number(params.get('seed')) || Math.floor(Math.random() * 1e9);
  chart = new Chart($('chart'), size);
  cluster = new Cluster({ size, seed, loss: $('loss').value / 100, onEvent });
  feed = [];
  tour = null;
  chaosAt = null;
  captionUntil = 0;
  sheetIsStale = true;
  $('size').value = size;

  const ids = cluster.nodes.map((n) => n.id);
  pairs = ids.flatMap((a) => ids.filter((b) => b > a).map((b) => [a, b]));
  positions = ids.map((id) => {
    const angle = (id / size) * Math.PI * 2 - Math.PI / 2;
    return { x: CENTER.x + Math.cos(angle) * RING.x, y: CENTER.y + Math.sin(angle) * RING.y };
  });

  $('links').innerHTML = pairs
    .map(([a, b]) => {
      const [p, q] = [positions[a], positions[b]];
      return `<line pathLength="1" x1="${p.x}" y1="${p.y}" x2="${q.x}" y2="${q.y}" />`;
    })
    .join('');

  $('servers').innerHTML = ids
    .map(
      (id) => `<g class="server" data-id="${id}" role="button" tabindex="0"
          transform="translate(${positions[id].x} ${positions[id].y})">
        <circle class="focus" r="50" />
        <circle class="track" r="41" />
        <circle class="timer" r="41" pathLength="1" transform="rotate(-90)" />
        <circle class="body" r="35" />
        <path class="flat" d="M-19 14h38" />
        <text class="name" y="3">${S(id)}</text>
        <text class="term" y="19"></text>
        <text class="role" y="62"></text>
      </g>`,
    )
    .join('');
  servers = [...$('servers').children].map((group) => ({
    group,
    timer: group.querySelector('.timer'),
    term: group.querySelector('.term'),
    role: group.querySelector('.role'),
  }));

  $('chart-labels').innerHTML = ids.map((id) => `<li><b>${S(id)}</b> <span></span></li>`).join('');
}

// ---- Telling the story ---------------------------------------------------------

const SENTENCES = {
  election: (e) => `${S(e.node)} gave up waiting and started term ${e.term}`,
  vote: (e) =>
    e.reason
      ? `${S(e.node)} refused ${S(e.candidate)}: ${e.reason}`
      : `${S(e.node)} voted for ${S(e.candidate)}`,
  elected: (e) => `${S(e.node)} won term ${e.term} with ${e.votes} votes`,
  'stepped-down': (e) => `${S(e.node)} saw term ${e.term} and stepped down`,
  proposed: (e) => `${S(e.node)} accepted ${e.command}, not safe yet`,
  committed: (e) => `${e.entry.command} is safe, stored on ${e.copies} servers`,
  overwrote: (e) => `${S(e.node)} dropped ${e.removed.map((r) => r.command).join(', ')}, never committed`,
  killed: (e) => `${S(e.node)} died`,
  restarted: (e) => `${S(e.node)} restarted from disk`,
  split: (e) => `Cables cut around ${e.group.map(S).join(', ')}`,
  healed: () => 'All cables repaired',
};

function onEvent(event) {
  if (event.type === 'heartbeat') chart.beat(event.node, event.at, 1);
  if (event.type === 'delivered' && event.msg.type === 'AppendEntries') {
    chart.beat(event.node, event.at, 0.62);
  }
  if (event.type === 'elected') chart.note(event.node, event.at, `term ${event.term}`);

  const sentence = SENTENCES[event.type]?.(event);
  if (sentence) feed = [{ at: event.at, sentence }, ...feed].slice(0, FEED_LINES);
  sheetIsStale = true;
}

const stateOf = (node) => (cluster.up.has(node.id) ? node.role : 'down');

// The headline when no scenario is playing.
function describe() {
  const leaders = cluster.leaders();
  const { majority } = cluster.nodes[0];
  if (leaders.length > 1) {
    const [current, ...old] = leaders;
    return `${S(old[0].id)} still thinks it leads, but ${S(current.id)} replaced it in term ${current.currentTerm}.`;
  }
  if (leaders.length) return `${S(leaders[0].id)} leads term ${leaders[0].currentTerm}.`;
  if (cluster.up.size < majority) {
    return `Only ${cluster.up.size} of ${cluster.nodes.length} servers are up. Winning takes ${majority} votes, so there can be no leader.`;
  }
  const asking = cluster.nodes.filter((n) => stateOf(n) === CANDIDATE).map((n) => S(n.id));
  if (asking.length) return `${asking.join(' and ')} ${asking.length > 1 ? 'are' : 'is'} asking for votes.`;
  return 'No leader yet. The first server whose ring runs out will ask for votes.';
}

function say(text) {
  if ($('caption').textContent !== text) $('caption').textContent = text;
}

// ---- Drawing -------------------------------------------------------------------

const SYMBOLS = {
  AppendEntries: (msg) => (msg.entries.length ? 'm-entries' : 'm-heartbeat'),
  AppendReply: () => 'm-reply',
  RequestVote: () => 'm-ask',
  VoteReply: (msg) => (msg.granted ? 'm-yes' : 'm-no'),
};

function drawStage(now) {
  for (const node of cluster.nodes) drawServer(node, now);

  pairs.forEach(([a, b], i) => {
    $('links').children[i].classList.toggle('cut', !cluster.isLinked(a, b));
  });

  $('messages').innerHTML = cluster.inFlight
    .map(({ from, to, msg, sentAt, arrivesAt }) => {
      const progress = Math.min(1, (now - sentAt) / (arrivesAt - sentAt));
      const x = positions[from].x + (positions[to].x - positions[from].x) * progress;
      const y = positions[from].y + (positions[to].y - positions[from].y) * progress;
      return `<use href="#${SYMBOLS[msg.type](msg)}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" />`;
    })
    .join('');
}

function drawServer(node, now) {
  const { group, timer, term, role } = servers[node.id];
  const state = stateOf(node);
  const remaining = (node.electionDeadline - now) / (node.electionDeadline - node.timerStart);
  const ring = state === LEADER ? 1 : Math.max(0, Math.min(1, remaining));
  timer.setAttribute('stroke-dasharray', `${ring} 2`);

  // The rest changes rarely, so only touch the page when it does.
  const label = state === CANDIDATE ? `${node.votes.size} of ${node.majority} votes` : state;
  const looks = `${label}/${node.currentTerm}`;
  if (group.dataset.looks === looks) return;
  group.dataset.looks = looks;
  group.setAttribute('class', `server ${state}`);
  group.setAttribute(
    'aria-label',
    `Server ${node.id + 1}, ${label}, term ${node.currentTerm}. ${state === 'down' ? 'Restart' : 'Kill'} it.`,
  );
  term.textContent = `term ${node.currentTerm}`;
  role.textContent = label;
  $('chart-labels').children[node.id].lastChild.textContent = state;
}

function drawSheet() {
  const longest = Math.max(...cluster.nodes.map((n) => n.lastIndex));
  const first = Math.max(0, longest - LOG_COLUMNS);
  const columns = Array.from({ length: LOG_COLUMNS }, (_, i) => first + i);

  const cell = (node, i) => {
    const entry = node.log[i];
    if (!entry) return '<span></span>';
    const color = TERM_COLORS[(entry.term - 1) % TERM_COLORS.length];
    const committed = i < node.commitIndex ? 'committed' : '';
    return `<span class="entry ${committed}" style="--term:${color}" title="written in term ${entry.term}">${entry.command.replaceAll(' ', '')}</span>`;
  };
  $('logs').innerHTML = [
    `<div class="log head"><span></span>${columns.map((i) => `<span>${i + 1}</span>`).join('')}</div>`,
    ...cluster.nodes.map(
      (node) =>
        `<div class="log ${stateOf(node)}"><b>${S(node.id)}</b>${columns.map((i) => cell(node, i)).join('')}</div>`,
    ),
  ].join('');

  // Rebuilt only when the leaders change, so a button never vanishes mid-click.
  const leaders = cluster.leaders().map((n) => n.id);
  if ($('writes').dataset.leaders !== `${leaders}`) {
    $('writes').dataset.leaders = `${leaders}`;
    $('writes').innerHTML = leaders.length
      ? leaders.map((id) => `<button type="button" data-write="${id}">Write to ${S(id)}</button>`).join('')
      : '<button type="button" disabled>No leader to write to</button>';
  }

  const { violations, checks } = cluster.safety;
  const broken = new Set(violations.map((v) => v.rule));
  $('rules').innerHTML = Object.entries(RULES)
    .map(([rule, text]) => `<li class="${broken.has(rule) ? 'broken' : ''}">${text}</li>`)
    .join('');
  $('checks').textContent = `Checked ${checks.toLocaleString('en')} times so far. ${broken.size || 'None'} broken.`;

  $('feed').innerHTML = feed
    .map(({ at, sentence }) => `<li><time>${at.toLocaleString('en')} ms</time><span>${sentence}</span></li>`)
    .join('');
  $('heal').disabled = cluster.cuts.size === 0;
}

function drawToggles() {
  for (const button of $('scenarios').children) {
    button.setAttribute('aria-pressed', tour?.name === button.dataset.scenario);
  }
  $('chaos').setAttribute('aria-pressed', chaosAt !== null);
  $('pause').textContent = running ? 'Pause' : 'Play';
}

// ---- The clock -----------------------------------------------------------------

let lastFrame = performance.now();
let leftover = 0; // part of a simulated ms, carried between frames

function frame(time) {
  const elapsed = Math.min(Math.max(time - lastFrame, 0), 100); // a hidden tab must not fast-forward
  lastFrame = time;

  if (running) {
    leftover += (elapsed / 1000) * $('speed').value;
    for (; leftover >= 1; leftover -= 1) tick();
  }

  if (tour === null && cluster.now >= captionUntil) say(describe());
  drawStage(cluster.now + leftover);
  chart.draw(cluster.now + leftover);
  if (sheetIsStale) drawSheet();
  sheetIsStale = false;
  requestAnimationFrame(frame);
}

function tick() {
  cluster.step();
  for (const node of cluster.nodes) chart.setState(node.id, cluster.now, stateOf(node));

  tour?.update();
  if (tour?.done) {
    captionUntil = cluster.now + 200;
    tour = null;
    drawToggles();
  }

  if (chaosAt !== null && cluster.now >= chaosAt) {
    causeChaos(cluster, Math.random);
    for (const { id } of cluster.leaders()) write(id);
    chaosAt = cluster.now + CHAOS_EVERY;
  }
}

// ---- Controls ------------------------------------------------------------------

function write(id) {
  writes += 1;
  cluster.propose(`${'xyz'[writes % 3]} = ${writes % 100}`, id);
}

// Touching the cluster by hand ends a scenario, since its script no longer fits.
function takeOver() {
  tour = null;
  captionUntil = 0;
  sheetIsStale = true;
  drawToggles();
}

function play(name) {
  if (cluster.nodes.length !== 5) reset(5);
  chaosAt = null;
  running = true;
  tour = new Tour(cluster, SCENARIOS[name], say);
  tour.name = name;
  drawToggles();
}

function toggleServer(id) {
  takeOver();
  if (cluster.up.has(id)) cluster.kill(id);
  else cluster.restart(id);
}

$('servers').addEventListener('click', (e) => {
  const server = e.target.closest('.server');
  if (server) toggleServer(Number(server.dataset.id));
});
$('servers').addEventListener('keydown', (e) => {
  const id = Number(e.target.closest('.server').dataset.id);
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    toggleServer(id);
  } else if (e.key === 'c') {
    takeOver();
    cluster.isolate([id]);
  }
});

// Cutting cables: drag across them, starting anywhere that is not a server.
let blade = null;

function toStage(e) {
  return new DOMPoint(e.clientX, e.clientY).matrixTransform($('stage').getScreenCTM().inverse());
}

function crosses(a, b, c, d) {
  const side = (p, q, r) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return side(a, b, c) !== side(a, b, d) && side(c, d, a) !== side(c, d, b);
}

$('stage').addEventListener('pointerdown', (e) => {
  if (e.target.closest('.server')) return;
  blade = [toStage(e)];
  $('stage').setPointerCapture(e.pointerId);
});
$('stage').addEventListener('pointermove', (e) => {
  if (!blade) return;
  const point = toStage(e);
  const previous = blade.at(-1);
  for (const [a, b] of pairs) {
    if (cluster.isLinked(a, b) && crosses(previous, point, positions[a], positions[b])) {
      takeOver();
      cluster.cut(a, b);
    }
  }
  blade = [...blade, point].slice(-12);
  $('blade').setAttribute('d', `M${blade.map((p) => `${p.x} ${p.y}`).join('L')}`);
});
for (const type of ['pointerup', 'pointercancel']) {
  $('stage').addEventListener(type, () => {
    blade = null;
    $('blade').removeAttribute('d');
  });
}

$('writes').addEventListener('click', (e) => {
  if (e.target.dataset.write) write(Number(e.target.dataset.write));
});
$('pause').addEventListener('click', () => {
  running = !running;
  drawToggles();
});
$('loss').addEventListener('input', () => {
  cluster.loss = $('loss').value / 100;
  $('loss-value').textContent = `${$('loss').value}%`;
});
$('size').addEventListener('change', () => {
  reset(Number($('size').value));
  drawToggles();
});
$('heal').addEventListener('click', () => {
  takeOver();
  cluster.heal();
});
$('chaos').addEventListener('click', () => {
  const wasOn = chaosAt !== null;
  takeOver();
  chaosAt = wasOn ? null : cluster.now;
  drawToggles();
});
$('scenarios').addEventListener('click', (e) => {
  if (e.target.dataset.scenario) play(e.target.dataset.scenario);
});

$('scenarios').innerHTML = Object.entries(SCENARIOS)
  .map(([name, { title }]) => `<button type="button" data-scenario="${name}">${title}</button>`)
  .join('');

reset(5);
drawToggles();
if (SCENARIOS[params.get('play')]) play(params.get('play')); // for example ?play=split&seed=7
requestAnimationFrame(frame);
