# How it works

This page explains the problem Raft solves, how the algorithm solves it, and where each part lives in the code. No background in distributed systems is needed.

- [The problem](#the-problem)
- [The idea in one paragraph](#the-idea-in-one-paragraph)
- [Electing a leader](#electing-a-leader)
- [Copying the log](#copying-the-log)
- [Deciding when a write is safe](#deciding-when-a-write-is-safe)
- [What survives a crash](#what-survives-a-crash)
- [The simulated network](#the-simulated-network)
- [Proving it works](#proving-it-works)
- [Design decisions](#design-decisions)
- [What is left out](#what-is-left-out)

## The problem

Keep your data on one server and you lose it when that server dies. Keep it on five and a new question appears: when they disagree, who is right?

They will disagree. Servers crash, cables get cut, and messages arrive late or not at all. A server that stops answering might be dead or might just be slow, and nobody can tell which.

A **consensus algorithm** lets the servers act like one reliable machine anyway. Raft is the one behind etcd (which stores the state of every Kubernetes cluster), Consul and CockroachDB.

## The idea in one paragraph

The servers elect one **leader**. Every write goes to the leader, which copies it to the others. Once a **majority** has a copy, the write is **committed** and will never be lost. If the leader dies, the others notice the silence and elect a new one.

Majorities make this safe. Any two majorities of the same group share at least one server, so a new leader's voters always include someone who saw the last committed write.

| Servers | Majority | Crashes survived |
| ------- | -------- | ---------------- |
| 3       | 2        | 1                |
| 5       | 3        | 2                |
| 7       | 4        | 3                |

## Electing a leader

Time is divided into numbered **terms**. Each term has at most one leader. Every message carries its sender's term, and a server that sees a higher one immediately adopts it and becomes a follower.

```mermaid
stateDiagram-v2
    [*] --> Follower
    Follower --> Candidate: heard nothing for 150 to 300 ms
    Candidate --> Candidate: tied vote, try again
    Candidate --> Leader: votes from a majority
    Candidate --> Follower: someone else won
    Leader --> Follower: saw a higher term
```

1. The leader sends a heartbeat every 50 ms. Each one resets the follower's countdown, which is the ring around a server in the simulator.
2. If the ring runs out, the follower becomes a **candidate**. It starts a new term, votes for itself and asks everyone else. See `startElection` in [raft.js](../src/raft.js).
3. Each server votes once per term, for the first acceptable candidate that asks. See `refuseVote`.
4. With votes from a majority, the candidate becomes leader and sends heartbeats at once, so nobody else starts an election. See `becomeLeader`.

**Why the countdown is random.** If every server waited exactly 150 ms, they would all become candidates together, all vote for themselves and tie forever. Random waits mean one usually goes first. Ties still happen, and a new random wait settles them. Play **Force a tied vote** to see one.

**Why some candidates are refused.** A server that was down may have missed committed writes. If it won, those writes would be erased. So a voter refuses any candidate whose log is behind its own: the log with the later last term wins, and if the terms match, the longer log wins. Play **Let an outdated server run**.

## Copying the log

Each server keeps a **log**, an ordered list of writes. Servers that apply the same log in the same order end up with the same data.

The leader sends new entries in an `AppendEntries` message, along with the position and term of the entry just before them:

- If the follower has that earlier entry, it adds the new ones.
- If not, it refuses and says how far back the leader should look. The leader retries from there.

That one check keeps the logs consistent. If it passes, everything before that point must match too.

When a follower has entries that conflict with the leader's, it deletes them. That sounds dangerous but is safe, because only entries that were never committed can conflict. See `onAppendEntries`, and play **Split the network** to watch it happen.

A heartbeat is simply an `AppendEntries` message with no entries in it.

## Deciding when a write is safe

The leader counts how many servers hold each entry. Once a majority does, the entry is committed. In the simulator it changes from dashed to solid.

There is one trap, and it is the subtlest part of the paper (section 5.4.2, Figure 8). **A leader must not commit an entry from an earlier term just by counting copies.** Such an entry can be on a majority of servers and still be overwritten by a later leader. Instead, the leader waits until an entry from its *own* term reaches a majority, which makes everything before it safe as well.

In the code this is one line in `advanceCommit`:

```js
if (this.termAt(index) !== this.currentTerm) return;
```

You can see the effect. After a new leader takes over, an uncommitted entry from the old term stays dashed until you write something new.

## What survives a crash

| On disk, survives    | In memory, lost                       |
| -------------------- | ------------------------------------- |
| Current term         | Role (everyone restarts as a follower) |
| Who it voted for     | Which entries are committed           |
| The log              | What the leader knew about each follower |

The vote has to be on disk. A server that forgot its vote could vote twice in one term and elect two leaders.

A restarted server does not know which entries are committed until a leader tells it, so its log looks dashed for a moment even when nothing is at risk.

## The simulated network

[cluster.js](../src/cluster.js) plays the part of the data centre. It moves time forward 1 ms at a time, delivers each message 10 to 22 ms after it was sent, and drops messages when a cable is cut or the target is down.

`RaftNode` never touches a clock, a timer or a socket. It has two inputs, `tick(now)` and `receive(message, now)`, and one output, `send(to, message)`. That has two benefits:

- The browser and the tests run exactly the same algorithm.
- All randomness comes from one seeded generator, so any run can be replayed exactly. Add `?seed=7` to the address to fix the starting point.

On screen the simulation runs about 20 times slower than a real cluster, so you can follow it.

## Proving it works

Raft makes five promises (Figure 3 of the paper). [safety.js](../src/safety.js) checks all five every time a message is delivered, in the browser as well as in the tests.

| Promise                | Meaning                                                     |
| ---------------------- | ----------------------------------------------------------- |
| Election safety        | At most one leader per term                                 |
| Leader append-only     | A leader never rewrites its own log                         |
| Log matching           | Logs that agree on an entry agree on all earlier ones       |
| Leader completeness    | A new leader has every committed entry                      |
| State machine safety   | No two servers apply different entries in the same slot     |

The main test runs 300 random **storms** on clusters of 3, 5 and 7 servers. Each storm crashes servers, splits the network, loses 5% of messages and keeps writing throughout. Afterwards everything is repaired, and the cluster must elect a leader and commit a new write on every server.

**Testing the tests.** A checker that never complains proves nothing. So the suite also runs four deliberately broken versions of Raft, and fails unless the checker catches each one:

- voting twice in one term
- electing a server with an old log
- committing without a majority
- forgetting the term and vote in a crash

**A known limit.** Random storms are poor at finding rare bugs. With the section 5.4.2 rule removed, a trial of 3,000 storms caught the mistake only once. That rule therefore has its own direct test.

## Design decisions

**No framework and no build step.** The page is a few JavaScript modules that the browser loads directly, so there is nothing to install and the code you read is the code that runs.

**Fixed 1 ms steps rather than an event queue.** A queue would skip idle time and run faster. Steps are easier to follow, and they are fast enough.

**The whole remaining log in each message.** A real system sends entries in batches with a size limit. Here the logs are short.

**Drawing is separate from the algorithm.** `raft.js` reports events such as "elected" or "committed", and the page turns them into sentences and spikes on the chart.

## What is left out

This is a teaching tool, not a library to build on. It does not include:

- **Log compaction.** Real systems take snapshots so the log does not grow forever.
- **Changing the number of servers** while the cluster is running.
- **Pre-vote.** A server that returns after being cut off can force one unnecessary election, because its term has been climbing the whole time.
- **Reads.** A real system must check that the leader is still the leader before answering one.

## Further reading

- [In Search of an Understandable Consensus Algorithm](https://raft.github.io/raft.pdf), Diego Ongaro and John Ousterhout, 2014. Figure 2 is the whole algorithm on one page, and `raft.js` follows it.
- [raft.github.io](https://raft.github.io/), with talks, other implementations and the original RaftScope visualization.
