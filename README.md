# Kuriergepäck

**A credential goes on a short journey. The vault stays home.**

Kuriergepäck is a proposed open-source, self-hosted credential handoff system. A trusted source device (initially Android with KeePass2Android) will select and explicitly approve **one** credential, send it end-to-end encrypted through a minimal relay, and make it available briefly in a browser.

> **Use synthetic data only.** An experimental Magic Wormhole client pair is available. The production credential handoff and independent security audit remain future work.

## The diplomatic pouch

A diplomatic pouch carries sensitive material between trusted parties. The courier delivers the sealed pouch, but **doesn't get to look inside**.

That's the idea behind **Kuriergepäck** (German for *courier luggage*). Your password manager seals one selected credential for a specific receiving browser. The self-hosted relay is merely the courier: it carries the encrypted package, without the key to open it. Only the intended recipient can open the pouch, and your entire vault stays safely at home on your trusted device.

Importantly, encryption alone cannot protect against malicious JavaScript in the receiving browser. The [security model](docs/security.md) documents that trust boundary, including the risk if the relay also serves a compromised web client. These are *design goals*, not properties of working or audited software yet.

## Why?

Sometimes you need a credential on a computer where you cannot or do not want to install your password manager or copy your entire password database. The plan is to scan the browser's QR code, select and approve a credential on your trusted device, then copy or reveal it in the receiver browser.

## Principles

- Your full vault and master key never leave your trusted device.
- The relay cannot decrypt transferred credentials and keeps no database.
- Explicit approval for each single-credential transfer.
- Short-lived, single-use sessions; no analytics or secrets in logs.
- Source-neutral protocol: future adapters for other managers, smartwatches, Raspberry Pi touchscreens and more.
- Security claims must be backed by a threat model, tests, verifiable artifacts and review.

## Components

- `android/`: native PoC harness and future KeePass2Android source adapter
- `web/`: static browser PoC and future receiver
- `relay/`: container packaging for the upstream Magic Wormhole mailbox
- `protocol/`: shared PoC session driver and application protocol
- `docs/`: design, security and deployment documentation
- `tests/`: container-based browser-to-native E2E suite

## Try the proof of concept

Follow the [local walkthrough](docs/wormhole-poc.md#run-the-poc-interactively) to start the mailbox and pair two browser tabs or a browser and the native harness. For the [automated E2E suite](docs/wormhole-poc.md#run-the-complete-e2e-suite), run `python3 tests/e2e/run.py` from the repository root with Python 3 and Docker Compose v2.

## Documentation

Read the [project overview](docs/index.md), [architecture](docs/architecture.md), [security threat model](docs/security.md), [deployment plan](docs/deployment.md), and [verification plan](docs/verify.md). Documentation builds with MkDocs and deploys directly via GitHub Pages Actions, without a publishing branch (after Pages is configured).

See the [living roadmap](docs/roadmap.md) for milestones and ideas, including features that don't have issues yet.

## Help build it

PRs, bug reports, protocol/security reviews and documentation improvements welcome. See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) and [issues](https://github.com/Yolgie/kuriergepaeck/issues).

## Current milestone

M1: foundation, architecture and protocol/security review. No production password transfer until those reviews and implementations exist.

**Pronunciation:** *koo-REER-ge-PECK* (German `Kuriergepäck`, "courier luggage").
