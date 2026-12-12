// Guided failures. Each step does something to the cluster, says what to look
// at, and waits until the interesting thing has happened.

import { CANDIDATE, FOLLOWER } from './raft.js';

const S = (id) => `S${id + 1}`;
const MIN_HOLD = 150; // simulated ms a caption stays up, so it can be read

const live = (c) => c.nodes.filter((n) => c.up.has(n.id));
const followersOf = (c, id) => live(c).filter((n) => n.leaderId === id && n.id !== id);
const allFollowing = (c) => {
  const leader = c.leader();
  return leader && followersOf(c, leader.id).length === c.up.size - 1;
};
const inSync = (c) => {
  const leader = c.leader();
  return allFollowing(c) && live(c).every((n) => n.commitIndex === leader.lastIndex);
};

const startHealthy = {
  do(c) {
    c.heal();
    c.nodes.forEach((n) => c.restart(n.id));
  },
  say: () => 'First, a healthy cluster: one leader, everyone else following.',
  until: allFollowing,
};

export const SCENARIOS = {
  leader: {
    title: 'Kill the leader',
    steps: [
      startHealthy,
      {
        do: (c) => c.propose('x = 1'),
        say: () => 'A client saves x = 1. The leader copies it to everyone.',
        until: inSync,
      },
      {
        do(c, x) {
          x.old = c.leader().id;
          c.kill(x.old);
        },
        say: (c, x) => `${S(x.old)} was the leader. It just died, so its heartbeats have stopped.`,
        until: (c) => live(c).some((n) => n.role === CANDIDATE) || c.leader(),
      },
      {
        say: () => 'The first server to run out of patience starts a new term and asks for votes.',
        until: (c) => c.leader(),
      },
      {
        say: (c) => `${S(c.leader().id)} won a majority, so it leads term ${c.leader().currentTerm}. The saved write is still there.`,
        until: (c, x, elapsed) => elapsed > 200,
      },
      {
        do: (c, x) => c.restart(x.old),
        say: (c, x) => `${S(x.old)} is back. It sees a newer term and follows the new leader.`,
        until: allFollowing,
      },
    ],
  },

  split: {
    title: 'Split the network',
    steps: [
      startHealthy,
      {
        do(c, x) {
          x.old = c.leader().id;
          x.friend = followersOf(c, x.old)[0].id;
          c.isolate([x.old, x.friend]);
        },
        say: (c, x) => `${S(x.old)} and ${S(x.friend)} are cut off from the other three.`,
        until: (c, x) => c.leader() && c.leader().id !== x.old,
      },
      {
        do(c, x) {
          c.propose('x = 1', x.old);
          c.propose('x = 2');
        },
        say: (c, x) => `Two leaders now: ${S(x.old)} and ${S(c.leader().id)}. A client writes to each one.`,
        until: (c) => c.leader()?.commitIndex === c.leader()?.lastIndex,
      },
      {
        say: () => 'Three copies make a majority, so that write is safe. The side with two copies can only wait.',
        until: (c, x, elapsed) => elapsed > 260,
      },
      {
        do: (c) => c.heal(),
        say: (c, x) => `The cable is fixed. ${S(x.old)} steps down, drops its unsafe write and copies the safe one.`,
        until: inSync,
      },
    ],
  },

  tie: {
    title: 'Force a tied vote',
    steps: [
      startHealthy,
      {
        do(c) {
          const leader = c.leader().id;
          const [first, a, b, rest] = followersOf(c, leader);
          c.kill(leader);
          c.kill(first.id);
          a.electionDeadline = b.electionDeadline = c.now + 90;
          rest.resetElectionTimer(c.now + 90);
        },
        say: () => 'Two servers are down, and two others are about to time out at the same instant.',
        until: (c) => live(c).filter((n) => n.role === CANDIDATE).length === 2,
      },
      {
        say: () => 'Both voted for themselves. A win needs 3 of 5 votes, and neither can get there.',
        until: (c) => c.leader(),
      },
      {
        say: (c) => `New random timeouts broke the tie. ${S(c.leader().id)} went first this time and won term ${c.leader().currentTerm}.`,
        until: (c, x, elapsed) => elapsed > 200,
      },
    ],
  },

  stale: {
    title: 'Let an outdated server run',
    steps: [
      startHealthy,
      {
        do(c, x) {
          x.stale = followersOf(c, c.leader().id)[0].id;
          c.kill(x.stale);
          ['x = 1', 'y = 2', 'z = 3'].forEach((command) => c.propose(command));
        },
        say: (c, x) => `${S(x.stale)} is down and misses three writes.`,
        until: inSync,
      },
      {
        do(c, x) {
          x.term = c.leader().currentTerm;
          c.kill(c.leader().id);
          c.restart(x.stale);
          c.nodes[x.stale].electionDeadline = c.now + 60; // it gets to go first
        },
        say: (c, x) => `The leader dies just as ${S(x.stale)} returns, and ${S(x.stale)} asks for votes first.`,
        until: (c, x) => c.nodes[x.stale].currentTerm > x.term,
      },
      {
        say: (c, x) => `Everyone refuses. ${S(x.stale)} is missing committed writes, and electing it would erase them.`,
        until: (c, x) => c.leader() && c.nodes[x.stale].role === FOLLOWER,
      },
      {
        say: (c, x) => `${S(c.leader().id)} wins instead and sends ${S(x.stale)} everything it missed.`,
        until: (c, x) => c.leader() && c.nodes[x.stale].lastIndex >= c.leader().lastIndex,
      },
    ],
  },
};

// Plays a scenario against a cluster. Call update() as simulated time passes.
export class Tour {
  constructor(cluster, scenario, onSay = () => {}) {
    this.cluster = cluster;
    this.steps = scenario.steps;
    this.onSay = onSay;
    this.memory = {}; // lets a step remember who the old leader was
    this.enter(0);
  }

  get done() {
    return this.index >= this.steps.length;
  }

  enter(index) {
    this.index = index;
    if (this.done) return;
    const step = this.steps[index];
    this.enteredAt = this.cluster.now;
    step.do?.(this.cluster, this.memory);
    this.onSay(step.say(this.cluster, this.memory));
  }

  update() {
    if (this.done) return;
    const elapsed = this.cluster.now - this.enteredAt;
    if (elapsed >= MIN_HOLD && this.steps[this.index].until(this.cluster, this.memory, elapsed)) {
      this.enter(this.index + 1);
    }
  }
}
