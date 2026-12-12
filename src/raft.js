// One Raft server, following Figure 2 of the paper (Ongaro & Ousterhout, 2014).
//
// This file knows nothing about networks, clocks or screens. It is told what
// time it is, handed messages, and calls send() with its replies. That is what
// lets the same code run in the browser and in thousands of simulated crashes.

export const FOLLOWER = 'follower';
export const CANDIDATE = 'candidate';
export const LEADER = 'leader';

// The paper's suggested numbers, in milliseconds. A heartbeat must be much
// shorter than the election timeout, or healthy leaders get voted out.
export const HEARTBEAT = 50;
export const ELECTION_MIN = 150;
export const ELECTION_MAX = 300;

export class RaftNode {
  constructor(id, peers, { send, emit, random }) {
    this.id = id;
    this.peers = peers;
    this.send = send;
    this.emit = emit;
    this.random = random;

    // Saved to disk before replying to anyone. Survives a crash.
    this.currentTerm = 0;
    this.votedFor = null;
    this.log = []; // { term, command }. Raft counts from 1, so entry i is log[i - 1].

    this.restart(0);
  }

  // Everything set here lives in memory, so a crash wipes it.
  restart(now) {
    this.role = FOLLOWER;
    this.leaderId = null;
    this.commitIndex = 0;
    this.votes = new Set();
    this.nextIndex = {};
    this.matchIndex = {};
    this.heartbeatDue = 0;
    this.resetElectionTimer(now);
  }

  get lastIndex() {
    return this.log.length;
  }

  get majority() {
    return Math.floor((this.peers.length + 1) / 2) + 1;
  }

  termAt(index) {
    return index === 0 ? 0 : this.log[index - 1]?.term;
  }

  // The timeout is random so that servers rarely wake up at the same moment.
  resetElectionTimer(now) {
    this.timerStart = now;
    this.electionDeadline = now + ELECTION_MIN + this.random() * (ELECTION_MAX - ELECTION_MIN);
  }

  tick(now) {
    if (this.role === LEADER) {
      if (now >= this.heartbeatDue) this.broadcast(now);
    } else if (now >= this.electionDeadline) {
      this.startElection(now);
    }
  }

  receive(msg, now) {
    // Rule for all servers: a higher term always wins.
    if (msg.term > this.currentTerm) this.stepDown(msg.term, now);

    if (msg.type === 'RequestVote') this.onRequestVote(msg, now);
    else if (msg.type === 'VoteReply') this.onVoteReply(msg, now);
    else if (msg.type === 'AppendEntries') this.onAppendEntries(msg, now);
    else if (msg.type === 'AppendReply') this.onAppendReply(msg);
  }

  stepDown(term, now) {
    // A leader has no election timer running, so it needs a fresh one.
    if (this.role === LEADER) {
      this.emit('stepped-down', { node: this.id, term });
      this.resetElectionTimer(now);
    }
    this.currentTerm = term;
    this.votedFor = null;
    this.role = FOLLOWER;
    this.leaderId = null;
  }

  // ---- Elections -----------------------------------------------------------

  startElection(now) {
    this.role = CANDIDATE;
    this.currentTerm += 1;
    this.votedFor = this.id;
    this.votes = new Set([this.id]);
    this.leaderId = null;
    this.resetElectionTimer(now);
    this.emit('election', { node: this.id, term: this.currentTerm });

    for (const peer of this.peers) {
      this.send(peer, {
        type: 'RequestVote',
        term: this.currentTerm,
        lastLogIndex: this.lastIndex,
        lastLogTerm: this.termAt(this.lastIndex),
      });
    }
  }

  // Returns why a vote must be refused, or null if it may be granted.
  refuseVote(msg) {
    if (msg.term < this.currentTerm) return 'old term';
    if (this.votedFor !== null && this.votedFor !== msg.from) return 'already voted';

    // Never elect someone whose log is behind ours: they could be missing
    // entries that were already promised to a client.
    const myLastTerm = this.termAt(this.lastIndex);
    const behind =
      msg.lastLogTerm < myLastTerm ||
      (msg.lastLogTerm === myLastTerm && msg.lastLogIndex < this.lastIndex);
    return behind ? 'log is behind' : null;
  }

  onRequestVote(msg, now) {
    const reason = this.refuseVote(msg);
    if (reason === null) {
      this.votedFor = msg.from;
      this.resetElectionTimer(now);
    }
    this.emit('vote', { node: this.id, candidate: msg.from, term: msg.term, reason });
    this.send(msg.from, { type: 'VoteReply', term: this.currentTerm, granted: reason === null });
  }

  onVoteReply(msg, now) {
    if (this.role !== CANDIDATE || msg.term !== this.currentTerm || !msg.granted) return;
    this.votes.add(msg.from);
    if (this.votes.size >= this.majority) this.becomeLeader(now);
  }

  becomeLeader(now) {
    this.role = LEADER;
    this.leaderId = this.id;
    for (const peer of this.peers) {
      this.nextIndex[peer] = this.lastIndex + 1; // optimistic, corrected on refusal
      this.matchIndex[peer] = 0; // pessimistic, raised on success
    }
    this.emit('elected', { node: this.id, term: this.currentTerm, votes: this.votes.size });
    this.broadcast(now); // speak up at once, before anyone else times out
  }

  // ---- Replication ---------------------------------------------------------

  // A client write. Only a leader accepts it, and it is not safe until committed.
  propose(command, now) {
    if (this.role !== LEADER) return false;
    this.log.push({ term: this.currentTerm, command });
    this.emit('proposed', { node: this.id, command, index: this.lastIndex });
    this.broadcast(now);
    return true;
  }

  broadcast(now) {
    this.heartbeatDue = now + HEARTBEAT;
    this.emit('heartbeat', { node: this.id });
    for (const peer of this.peers) this.sendAppend(peer);
  }

  // Heartbeats and replication are the same message. An empty one is a heartbeat.
  sendAppend(peer) {
    const prevIndex = this.nextIndex[peer] - 1;
    this.send(peer, {
      type: 'AppendEntries',
      term: this.currentTerm,
      prevIndex,
      prevTerm: this.termAt(prevIndex),
      entries: this.log.slice(prevIndex),
      leaderCommit: this.commitIndex,
    });
  }

  onAppendEntries(msg, now) {
    const reply = (ok, index) =>
      this.send(msg.from, { type: 'AppendReply', term: this.currentTerm, ok, index });

    if (msg.term < this.currentTerm) return reply(false, 0);

    // There is one leader per term, so the sender is our leader.
    this.role = FOLLOWER;
    this.leaderId = msg.from;
    this.resetElectionTimer(now);

    // Our log must contain the entry just before the new ones. If not, tell the
    // leader how far back to look.
    if (this.termAt(msg.prevIndex) !== msg.prevTerm) {
      return reply(false, Math.min(msg.prevIndex - 1, this.lastIndex));
    }

    msg.entries.forEach((entry, i) => {
      const index = msg.prevIndex + 1 + i;
      if (this.termAt(index) === entry.term) return; // already have it
      if (this.lastIndex >= index) {
        this.emit('overwrote', { node: this.id, removed: this.log.slice(index - 1) });
        this.log.length = index - 1;
      }
      this.log.push(entry);
    });

    const lastNew = msg.prevIndex + msg.entries.length;
    if (msg.leaderCommit > this.commitIndex) {
      this.commitIndex = Math.max(this.commitIndex, Math.min(msg.leaderCommit, lastNew));
    }
    reply(true, lastNew);
  }

  onAppendReply(msg) {
    if (this.role !== LEADER || msg.term !== this.currentTerm) return;
    if (msg.ok) {
      // Replies can arrive out of order, so never move backwards.
      this.matchIndex[msg.from] = Math.max(this.matchIndex[msg.from], msg.index);
      this.nextIndex[msg.from] = this.matchIndex[msg.from] + 1;
      this.advanceCommit();
    } else {
      this.nextIndex[msg.from] = Math.max(this.matchIndex[msg.from], msg.index) + 1;
      this.sendAppend(msg.from);
    }
  }

  advanceCommit() {
    for (let index = this.lastIndex; index > this.commitIndex; index--) {
      // Only entries from our own term are committed by counting copies. Older
      // ones are committed along with them. Section 5.4.2 of the paper shows
      // how data is lost without this line.
      if (this.termAt(index) !== this.currentTerm) return;
      const copies = 1 + this.peers.filter((peer) => this.matchIndex[peer] >= index).length;
      if (copies >= this.majority) {
        this.commitIndex = index;
        this.emit('committed', { node: this.id, index, entry: this.log[index - 1], copies });
        return;
      }
    }
  }
}
