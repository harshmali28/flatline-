// The five promises Raft makes (Figure 3 of the paper), checked after every
// event. If the algorithm has a bug, one of these breaks.

import { LEADER } from './raft.js';

export const RULES = {
  election: 'At most one leader per term',
  appendOnly: 'A leader never rewrites its own log',
  matching: 'Logs that agree on an entry agree on all earlier ones',
  completeness: 'A new leader has every committed entry',
  stateMachine: 'No two servers apply different entries in the same slot',
};

const same = (a, b) => a.term === b.term && a.command === b.command;

export class SafetyChecker {
  constructor() {
    this.leaderOfTerm = new Map();
    this.leaderLogs = new Map(); // node id -> { term, log } as last seen
    this.committed = []; // { entry, term } in the order the cluster committed them
    this.violations = [];
    this.checks = 0;
  }

  fail(rule, detail) {
    this.violations.push({ rule, detail });
  }

  check(nodes) {
    this.checks += 1;
    for (const node of nodes) {
      this.checkCommitted(node);
      if (node.role === LEADER) this.checkLeader(node);
    }
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) this.checkMatching(nodes[i], nodes[j]);
    }
  }

  checkCommitted(node) {
    for (let i = 0; i < node.commitIndex; i++) {
      const known = this.committed[i];
      if (!known) this.committed[i] = { entry: node.log[i], term: node.currentTerm };
      else if (!node.log[i] || !same(known.entry, node.log[i])) {
        return this.fail('stateMachine', `S${node.id + 1} applied a different entry at ${i + 1}`);
      }
    }
  }

  checkLeader(node) {
    const { id, currentTerm: term, log } = node;

    const known = this.leaderOfTerm.get(term);
    if (known === undefined) this.leaderOfTerm.set(term, id);
    else if (known !== id) {
      this.fail('election', `S${known + 1} and S${id + 1} both led term ${term}`);
    }

    const before = this.leaderLogs.get(id);
    if (before?.term === term && before.log.some((entry, i) => !log[i] || !same(entry, log[i]))) {
      this.fail('appendOnly', `S${id + 1} changed its log while leading term ${term}`);
    }
    if (before?.term !== term || before.log.length !== log.length) {
      this.leaderLogs.set(id, { term, log: [...log] });
    }

    const missing = this.committed.findIndex(
      (c, i) => c.term < term && (!log[i] || !same(c.entry, log[i])),
    );
    if (missing !== -1) {
      this.fail('completeness', `S${id + 1} leads term ${term} without entry ${missing + 1}`);
    }
  }

  checkMatching(a, b) {
    let agreed = false;
    for (let i = Math.min(a.log.length, b.log.length) - 1; i >= 0; i--) {
      if (a.log[i].term === b.log[i].term) agreed = true;
      if (agreed && !same(a.log[i], b.log[i])) {
        return this.fail('matching', `S${a.id + 1} and S${b.id + 1} differ at entry ${i + 1}`);
      }
    }
  }
}
