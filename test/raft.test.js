import test from 'node:test';
import assert from 'node:assert/strict';
import { Cluster, causeChaos, seededRandom } from '../src/cluster.js';
import { RaftNode, LEADER } from '../src/raft.js';
import { SCENARIOS, Tour } from '../src/scenarios.js';

const SEEDS = Number(process.env.SEEDS ?? 300);

const until = (cluster, condition, limit = 5000) => {
  for (let i = 0; i < limit; i++) {
    if (condition()) return;
    cluster.step();
  }
  assert.fail(`gave up after ${limit} ms: ${condition}`);
};

const commands = (node) => node.log.slice(0, node.commitIndex).map((e) => e.command);

// Crash, cut, repair and write at random for a while.
function storm(options, rounds = 60) {
  const cluster = new Cluster({ loss: 0.05, ...options });
  const random = seededRandom(options.seed + 1e6);
  let writes = 0;
  for (let i = 0; i < rounds && !cluster.safety.violations.length; i++) {
    causeChaos(cluster, random);
    for (const leader of cluster.leaders()) cluster.propose(`w${++writes}`, leader.id);
    cluster.advance(20 + Math.floor(random() * 250));
  }
  return cluster;
}

test('a quiet cluster elects one leader and keeps it', () => {
  const cluster = new Cluster();
  until(cluster, () => cluster.leader());
  const { id, currentTerm } = cluster.leader();
  cluster.advance(5000);
  assert.deepEqual(cluster.leaders().map((n) => n.id), [id]);
  assert.equal(cluster.leader().currentTerm, currentTerm);
});

test('a write reaches every server', () => {
  const cluster = new Cluster();
  until(cluster, () => cluster.leader());
  cluster.propose('x = 1');
  until(cluster, () => cluster.nodes.every((n) => n.commitIndex === 1));
  for (const node of cluster.nodes) assert.deepEqual(commands(node), ['x = 1']);
});

test('killing the leader elects another, and committed writes survive', () => {
  const cluster = new Cluster();
  until(cluster, () => cluster.leader());
  const old = cluster.leader().id;
  cluster.propose('x = 1');
  until(cluster, () => cluster.leader().commitIndex === 1);
  cluster.kill(old);
  until(cluster, () => cluster.leader());
  assert.notEqual(cluster.leader().id, old);
  assert.equal(cluster.leader().log[0].command, 'x = 1');
});

test('a message sent to a dead server does not reach it after a restart', () => {
  const cluster = new Cluster();
  until(cluster, () => cluster.leader());
  const leader = cluster.leader().id;
  const other = (leader + 1) % 5;
  cluster.kill(other);
  cluster.propose('x = 1');
  cluster.kill(leader);
  cluster.restart(other);
  cluster.advance(50);
  assert.equal(cluster.nodes[other].lastIndex, 0);
});

test('two of five servers cannot commit anything', () => {
  const cluster = new Cluster();
  until(cluster, () => cluster.leader());
  const old = cluster.leader().id;
  cluster.isolate([old, (old + 1) % 5]);
  cluster.propose('lost', old);
  cluster.advance(3000);
  assert.equal(cluster.nodes[old].commitIndex, 0);

  cluster.propose('kept');
  cluster.heal();
  until(cluster, () => cluster.nodes.every((n) => n.commitIndex === 1));
  for (const node of cluster.nodes) assert.deepEqual(commands(node), ['kept']);
});

test('no leader is possible once three of five are down', () => {
  const cluster = new Cluster();
  [0, 1, 2].forEach((id) => cluster.kill(id));
  cluster.advance(5000);
  assert.equal(cluster.leader(), undefined);
});

test('a leader does not commit an older entry just by counting copies (section 5.4.2)', () => {
  const sent = [];
  const node = new RaftNode(0, [1, 2], {
    send: (to, msg) => sent.push(msg),
    emit() {},
    random: () => 0,
  });
  node.log = [{ term: 1, command: 'old' }];
  node.currentTerm = 1;
  node.startElection(0);
  node.receive({ type: 'VoteReply', from: 1, term: 2, granted: true }, 1);
  assert.equal(node.role, LEADER);

  node.receive({ type: 'AppendReply', from: 1, term: 2, ok: true, index: 1 }, 2);
  assert.equal(node.commitIndex, 0, 'the old entry is on a majority but not yet safe');

  node.propose('new', 3);
  node.receive({ type: 'AppendReply', from: 1, term: 2, ok: true, index: 2 }, 4);
  assert.equal(node.commitIndex, 2, 'a new entry commits both');
});

test('the same seed replays the same run', () => {
  const print = (c) => JSON.stringify(c.nodes.map((n) => [n.currentTerm, n.role, n.log]));
  assert.equal(print(storm({ seed: 7 })), print(storm({ seed: 7 })));
  assert.notEqual(print(storm({ seed: 7 })), print(storm({ seed: 8 })));
});

test(`no safety rule breaks in ${SEEDS} random storms, and every cluster recovers`, (t) => {
  let checks = 0;
  let committed = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const cluster = storm({ seed, size: [3, 5, 7][seed % 3] });

    cluster.loss = 0;
    cluster.heal();
    cluster.nodes.forEach((n) => cluster.restart(n.id));
    until(cluster, () => cluster.leader());
    cluster.advance(1000);
    cluster.propose('after the storm');
    until(cluster, () => cluster.nodes.every((n) => commands(n).at(-1) === 'after the storm'));

    assert.deepEqual(cluster.safety.violations, [], `seed ${seed}`);
    checks += cluster.safety.checks;
    committed += cluster.safety.committed.length;
  }
  t.diagnostic(`${checks.toLocaleString('en')} safety checks, ${committed.toLocaleString('en')} writes committed`);
});

// A checker that never complains proves nothing. Break Raft on purpose and make
// sure each bug is caught.
const BUGS = {
  'voting twice in one term': class extends RaftNode {
    refuseVote(msg) {
      this.votedFor = null;
      return super.refuseVote(msg);
    }
  },
  'electing a server with an old log': class extends RaftNode {
    refuseVote(msg) {
      return super.refuseVote({ ...msg, lastLogTerm: Infinity });
    }
  },
  'committing without a majority': class extends RaftNode {
    advanceCommit() {
      this.commitIndex = this.lastIndex;
    }
  },
  'forgetting its term and vote in a crash': class extends RaftNode {
    restart(now) {
      super.restart(now);
      this.votedFor = null;
      this.currentTerm = 0;
    }
  },
};

for (const [bug, Node] of Object.entries(BUGS)) {
  test(`the checker catches ${bug}`, () => {
    for (let seed = 1; seed <= 200; seed++) {
      if (storm({ seed, Node }).safety.violations.length) return;
    }
    assert.fail('200 storms and the bug went unnoticed');
  });
}

for (const { title, steps } of Object.values(SCENARIOS)) {
  test(`scenario "${title}" always reaches its last step`, () => {
    for (let seed = 1; seed <= 500; seed++) {
      const cluster = new Cluster({ seed });
      const tour = new Tour(cluster, { steps });
      until(cluster, () => (tour.update(), tour.done), 20000);
      assert.deepEqual(cluster.safety.violations, []);
    }
  });
}
