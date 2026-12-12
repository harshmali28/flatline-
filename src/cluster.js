// A pretend data centre: a clock, a network that delays and drops messages, and
// servers that can crash. The same seed always replays the same run.

import { RaftNode, LEADER } from './raft.js';
import { SafetyChecker } from './safety.js';

const LATENCY_MIN = 10;
const LATENCY_MAX = 22;

// mulberry32: a tiny seeded random generator, because Math.random cannot be replayed.
export function seededRandom(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const linkKey = (a, b) => (a < b ? `${a}-${b}` : `${b}-${a}`);

export class Cluster {
  constructor({ size = 5, seed = 1, loss = 0, onEvent = () => {}, Node = RaftNode } = {}) {
    this.now = 0;
    this.loss = loss;
    this.random = seededRandom(seed);
    this.onEvent = onEvent;
    this.inFlight = [];
    this.cuts = new Set();
    this.safety = new SafetyChecker();

    const ids = [...Array(size).keys()];
    this.up = new Set(ids);
    this.nodes = ids.map(
      (id) =>
        new Node(id, ids.filter((other) => other !== id), {
          send: (to, msg) => this.send(id, to, msg),
          emit: (type, data) => this.emit(type, data),
          random: this.random,
        }),
    );
  }

  emit(type, data) {
    this.onEvent({ type, at: this.now, ...data });
  }

  // ---- Time ----------------------------------------------------------------

  advance(ms) {
    for (let i = 0; i < ms; i++) this.step();
  }

  step() {
    this.now += 1;

    const due = this.inFlight.filter((m) => m.arrivesAt <= this.now);
    this.inFlight = this.inFlight.filter((m) => m.arrivesAt > this.now);
    for (const { from, to, msg } of due) {
      // A message is lost if the cable was cut or the target died on its way.
      if (!this.up.has(to) || !this.isLinked(from, to)) continue;
      this.emit('delivered', { msg, node: to });
      this.nodes[to].receive(msg, this.now);
    }

    for (const id of this.up) this.nodes[id].tick(this.now);
    if (due.length) this.safety.check(this.nodes);
  }

  send(from, to, msg) {
    if (!this.isLinked(from, to) || this.random() < this.loss) return;
    const latency = LATENCY_MIN + this.random() * (LATENCY_MAX - LATENCY_MIN);
    this.inFlight.push({
      from,
      to,
      msg: { ...msg, from },
      sentAt: this.now,
      arrivesAt: this.now + latency,
    });
  }

  // ---- Faults --------------------------------------------------------------

  kill(id) {
    if (!this.up.delete(id)) return;
    this.nodes[id].restart(this.now); // memory is gone; term, vote and log are on disk
    this.emit('killed', { node: id });
  }

  restart(id) {
    if (this.up.has(id)) return;
    this.up.add(id);
    this.nodes[id].restart(this.now);
    // Whatever was sent to it while it was down had nobody to receive it.
    this.inFlight = this.inFlight.filter((m) => m.to !== id);
    this.emit('restarted', { node: id });
  }

  isLinked(a, b) {
    return !this.cuts.has(linkKey(a, b));
  }

  cut(a, b) {
    this.cuts.add(linkKey(a, b));
  }

  // Cut every cable between this group and everyone else.
  isolate(group) {
    if (!group.length || group.length === this.nodes.length) return;
    for (const a of group) {
      for (const { id: b } of this.nodes) if (!group.includes(b)) this.cut(a, b);
    }
    this.emit('split', { group });
  }

  heal() {
    if (!this.cuts.size) return;
    this.cuts.clear();
    this.emit('healed', {});
  }

  // ---- Questions -----------------------------------------------------------

  // Every server that believes it leads. After a split there can be two, in
  // different terms, and only the newer one can get anything committed.
  leaders() {
    return this.nodes
      .filter((n) => this.up.has(n.id) && n.role === LEADER)
      .sort((a, b) => b.currentTerm - a.currentTerm);
  }

  leader() {
    return this.leaders()[0];
  }

  propose(command, id = this.leader()?.id) {
    return id !== undefined && this.up.has(id) && this.nodes[id].propose(command, this.now);
  }
}

// One random disaster (or repair). Used by the Chaos button and by the tests.
export function causeChaos(cluster, random) {
  const pick = (list) => list[Math.floor(random() * list.length)];
  const ids = cluster.nodes.map((n) => n.id);
  const down = ids.filter((id) => !cluster.up.has(id));
  const roll = random();

  if (roll < 0.2) cluster.kill(pick(ids));
  else if (roll < 0.5) cluster.restart(pick(down.length ? down : ids));
  else if (roll < 0.65) cluster.isolate(ids.filter(() => random() < 0.4));
  else if (roll < 0.75) cluster.kill(cluster.leader()?.id);
  else cluster.heal();
}
