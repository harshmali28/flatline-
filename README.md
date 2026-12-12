# flatline

[![tests](https://github.com/harshmali28/flatline-/actions/workflows/test.yml/badge.svg)](https://github.com/harshmali28/flatline-/actions/workflows/test.yml)

**Raft consensus you can break.** Kill the leader, cut the network, and watch five servers agree again.

### [Try it in your browser](https://harshmali28.github.io/flatline-/)

![The leader dies, its line goes flat, and another server wins the election](docs/kill-the-leader.gif)

Raft is the algorithm that keeps copies of the same data in agreement when servers crash. Kubernetes depends on it, through etcd. It is usually taught with static diagrams, but it only really makes sense when something goes wrong.

So flatline lets you make things go wrong. Every server has its own line on the ECG paper, with a spike for each heartbeat. Kill the leader and its line goes flat. The others hear the silence, tremble, and vote.

## Things to try

| Do this | What happens |
| --- | --- |
| **Click a server** | It dies. Click again to restart it from disk. |
| **Drag across the cables** | You cut them, and can split the cluster in two. |
| **Write to the leader** | The entry is dashed until a majority has a copy, then solid. |
| **Raise "Lost messages"** | The network starts dropping packets, and Raft copes. |
| **Random chaos** | Crashes, cuts and repairs, one after another. |

Four guided failures explain themselves as they play: [kill the leader](https://harshmali28.github.io/flatline-/?play=leader), [split the network](https://harshmali28.github.io/flatline-/?play=split), [force a tied vote](https://harshmali28.github.io/flatline-/?play=tie) and [let an outdated server run](https://harshmali28.github.io/flatline-/?play=stale).

Using a keyboard? Tab to a server, press Enter to kill or restart it, and C to cut its cables.

![A split network with two leaders. Only the side with three servers can commit its write](docs/split-network.png)

*A split network with two leaders. S4's side has three servers, so its write is safe. S1 does not know it has been replaced, and its write can never be committed.*

## Is it really Raft?

Yes. [`src/raft.js`](src/raft.js) follows Figure 2 of the [Raft paper](https://raft.github.io/raft.pdf): elections, log replication and the commit rules. The animation is drawn from the real messages, not scripted.

Raft makes five safety promises, and flatline checks all of them every time a message arrives. The tests do the same under much worse conditions:

- **300 random storms** of crashes, splits and lost messages, on clusters of 3, 5 and 7 servers. No promise may break, and every cluster must recover.
- **Four sabotaged versions of Raft**, such as one that votes twice. The checker has to catch every one.

A longer run of 10,000 storms made 8.9 million checks and found nothing broken.

## Run it yourself

There is nothing to build and there are no dependencies. You need [Node.js](https://nodejs.org) 20 or newer.

```sh
git clone https://github.com/harshmali28/flatline-.git
cd flatline-
npm start    # serves the page locally
npm test     # runs the tests, in about 5 seconds
```

For a longer test, set the number of storms: `SEEDS=10000 npm test`.

## How the code is laid out

| File | Job |
| --- | --- |
| [`src/raft.js`](src/raft.js) | One Raft server. No clock, network or screen. |
| [`src/cluster.js`](src/cluster.js) | The simulated network: delays, crashes and cut cables. |
| [`src/safety.js`](src/safety.js) | Checks the five promises. |
| [`src/scenarios.js`](src/scenarios.js) | The four guided failures. |
| [`src/ui.js`](src/ui.js), [`src/chart.js`](src/chart.js) | The page and the ECG paper. |
| [`test/raft.test.js`](test/raft.test.js) | The tests. |

**[How it works](docs/HOW-IT-WORKS.md)** explains the algorithm from the beginning, with links into the code, the design decisions and what is left out.

## License

[MIT](LICENSE)
