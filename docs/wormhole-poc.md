# Magic Wormhole proof of concept

A browser worker and native harness pair with the same Rust implementation and exchange JSON through an existing Magic Wormhole mailbox. All credential operations use a single hard-coded synthetic entry. See the [technology decision](wormhole-adr.md) for alternatives, upstream versions, and licensing.

## Architecture

```mermaid
flowchart LR
  UI["Browser UI"] <--> Worker["Dedicated worker · Rust WASM"]
  CLI["Native JSON-lines harness"] <--> Driver["Shared Rust session driver"]
  Worker <--> Mailbox["Upstream mailbox · ephemeral SQLite"]
  Driver <--> Mailbox
  Worker -. shares .-> Protocol["JSON envelope and session state"]
  Driver -. shares .-> Protocol
```

The production-design goal is one explicitly approved credential per session. In this experiment both peers can initiate requests, handle demo messages, and terminate. The data source stays fixed to synthetic fixtures.

## Pairing

```mermaid
sequenceDiagram
    participant A as Initiator (either client)
    participant M as Mailbox
    participant B as Joiner
    A->>M: Bind AppID, allocate, claim and open nameplate
    alt Manual
        A-->>B: Share nameplate and four random words
    else High entropy
        A-->>B: Share nameplate and 32 lowercase hex digits as a versioned QR payload
    end
    B->>M: Bind same AppID and open existing nameplate
    A->>M: SPAKE2 public message
    M->>B: Forward
    B->>M: SPAKE2 public message
    M->>A: Forward
    A<<->>B: Encrypted version and key confirmation via mailbox
    A<<->>M: Release nameplate claims
    B<<->>M: Release nameplate claims
```

Manual mode uses four independent uniform draws from the library's alternating 256-entry PGP lists, giving **32 bits** of secret entropy. High-entropy mode uses **128 bits** from the OS CSPRNG, encoded as 32 lowercase hex digits. In WASM, the randomness backend uses Web Crypto. The actual PAKE password is the complete code, including its **public** nameplate, and SPAKE2 uses the AppID as its identity string. Neither the nameplate nor the AppID increases the authentication entropy. The library's password estimator validates parsing and does not measure generated randomness. Each attempt draws fresh secret material. Independent manual draws can collide by chance, so a four-word code is unsuitable as a durable identity. [Word selection](https://github.com/magic-wormhole/magic-wormhole.rs/blob/13e1cf7ba61e1fee72e66dedc86e29bdf7cae304/src/core/wordlist.rs) · [SPAKE2 setup](https://github.com/magic-wormhole/magic-wormhole.rs/blob/13e1cf7ba61e1fee72e66dedc86e29bdf7cae304/src/core/key.rs) · [Magic Wormhole security](https://magic-wormhole.readthedocs.io/en/latest/attacks.html)

Use the displayed code for either mode. A future QR scanner can feed the string `kuriergepaeck:v1:<nameplate>-<32 lowercase hexadecimal digits>` directly to Join. Transfer the payload through the intended pairing channel. Both users configure the same mailbox separately. QR payloads do not carry a relay URL. Both modes use the same PAKE. The PoC's AppID is `io.github.yolgie.kuriergepaeck/poc-v1`. Its public identifier supplies protocol namespacing and PAKE domain separation. It grants no server-side access control or application identity.

## Messages and lifecycle

```mermaid
sequenceDiagram
    participant A as Authenticated requester
    participant M as Mailbox
    participant B as Authenticated responder
    A->>M: Encrypted request, id 1
    M->>B: Forward ciphertext
    B->>M: Encrypted response, id 1, reply_to 1
    M->>A: Forward ciphertext
    A<<->>B: Further requests and responses via mailbox
    A<<->>B: Terminate and acknowledgment via mailbox
```

An example request is `{"version":1,"type":"ping","id":1,"payload":{"label":"Zürich 🔐"}}`. Each sender numbers its envelopes from 1, including responses. A response adds `reply_to`, referencing the peer's request ID. Each direction may have one outstanding request. Ping echoes any JSON value. Search accepts `{"query":"Zürich"}`. Credential requests accept `{"entry_id":"demo"}`. Invalid operation payloads and unknown entry IDs return correlated errors with fixed codes. Malformed data, unsupported versions/types, oversized input from the peer, gaps, unmatched responses or invalid state transitions close the session. Previously accepted IDs cannot cause another operation. The application allows up to 4096 UTF-8 bytes per envelope and 64 envelopes per sender.

Explicit termination exchanges `terminate` and `terminated` messages with null payloads. Pairing has a 60-second deadline. Active sessions expire after 15 seconds idle or 120 seconds total. Peers that lose their own relay connection exit. The other peer may observe only its idle deadline. Closed or failed clients drop their connection and session state, and joining never allocates a missing nameplate. A failed or expired attempt can leave an orphaned upstream nameplate until pruning. Its code cannot authenticate without a live, willing peer. Active sessions never reconnect automatically.

## Threat model

| Threat | PoC behavior and limits |
| --- | --- |
| Passive observation | Rusty Wormhole encrypts application bytes and confirms session keys. The relay can see the namespace, nameplate, phase, message lengths and timing, and client network addresses. WSS protects metadata from some observers between client and relay. |
| Active remote MitM, malicious relay, unauthorized remote connection | Valid key confirmation requires possession of the code. A malicious relay can route, drop, delay, reorder, and inject frames. An attacker who guesses or obtains the code can impersonate a peer. An AppID is public. |
| Online and offline guessing | Each live attempt uses one PAKE exchange. Per-attempt random-guess success is approximately 2⁻³² for manual and 2⁻¹²⁸ for high-entropy pairing, under the usual PAKE assumptions. A passive transcript does not provide a direct offline password test. There is no global rate limiter or account lockout. |
| Tampering and replay | Upstream derives phase keys and authenticates ciphertext. The PoC checks sequencing and response correlation on top. The test proxy observes actual frames and verifies rejection of tampering, relabeling, and duplicate delivery. |
| Accidental disclosure | Browser state and decoded messages are ephemeral. There are no analytics, storage APIs, tracing subscribers, or third-party scripts. The native harness's standard output is its private interactive data stream and includes the code and decoded messages. Avoid redirecting it to logs. Errors exposed to the UI are fixed labels. E2E diagnostic artifacts contain only scenario names, static failure categories and frame counts. |

Physical observation of codes or QR images, in-person eavesdropping, and denial-of-service are out of scope. A compromised endpoint, extension, or malicious JavaScript delivery can read pairing codes and plaintext. TLS alone cannot establish trust in delivered frontend assets. Browser/runtime memory cannot be guaranteed to be erased. This PoC uses synthetic data and has no independent security audit. An upstream panic on malformed mailbox phases or abrupt EOF ends the dedicated browser worker or native session. No automatic recovery occurs. [Rust key and encryption implementation](https://github.com/magic-wormhole/magic-wormhole.rs/blob/13e1cf7ba61e1fee72e66dedc86e29bdf7cae304/src/core/key.rs) · [Magic Wormhole threat analysis](https://magic-wormhole.readthedocs.io/en/latest/attacks.html)

## Mailbox behavior

The reference server defaults to a file-backed channel database. The PoC configures `--channel-db=:memory:`, disables usage reporting by omitting the usage database and log file descriptor, and blurs request metrics. The upstream mailbox stores ciphertext for delivery to late listeners and replays stored messages on open. Normal close clears a mailbox when its sides are done. The server prunes inactive abandoned state after an age threshold of 11 minutes on a 5-minute sweep. This is separate from application deadlines. Neither server pruning nor local output clearing guarantees secure memory erasure. The 16 KiB WebSocket frame/message limits in the container bound individual inbound frames. The 4 KiB application limit applies after decryption. There is no deployment-wide storage or traffic quota. Very chatty clients, large payloads, and long offline delivery need a separate design. [Server retention protocol](https://github.com/magic-wormhole/magic-wormhole-mailbox-server/blob/0.8.0/docs/server-protocol.md) · [Pruning and configuration source](https://github.com/magic-wormhole/magic-wormhole-mailbox-server/blob/0.8.0/src/wormhole_mailbox_server/server_tap.py)

## Run the complete E2E suite

From the repository root, with Python 3 and Docker Compose v2 available, run the following on Linux or on Windows with Docker Desktop in Linux container mode.

```sh
python3 tests/e2e/run.py
```

On Windows use `py -3` if that is how Python 3 is installed. The wrapper builds pinned images and downloads locked dependencies. At runtime the suite uses an internal Docker network, a real headless Chromium and automatic loopback ports for the browser assets and WebSocket proxy. Public Magic Wormhole services are absent. When a scenario fails, the wrapper retrieves the sanitized report under `test-results/wormhole/` before resource cleanup. The GitHub Actions job uploads these reports on failure and keeps the existing repository/documentation checks.

The Node scenarios use Playwright for real browser actions, distinct browser/native adapters and synthetic data modules. The proxy collects frames in memory, forwards to the upstream mailbox, and performs single, targeted test faults. Extend `tests/e2e/compose.yaml` for alternative servers or Android runners. Add adapters in `clients.mjs`, fixture values in `data.mjs`, cases in `scenarios.mjs`, and reusable transport fixtures in `fixtures.mjs`. The app protocol can be exercised independently with `cargo test --locked -p kuriergepaeck-poc`.

## Run the PoC interactively

Build and run the pinned upstream mailbox on Docker, then compile the browser assets with Rust and wasm-bindgen CLI 0.2.114.

```sh
docker build -f relay/Dockerfile -t kuriergepaeck-mailbox .
docker run --rm -p 127.0.0.1:4000:4000 kuriergepaeck-mailbox
```

```sh
rustup target add wasm32-unknown-unknown
cargo build --locked --release -p kuriergepaeck-web --target wasm32-unknown-unknown
wasm-bindgen --target web --out-dir web/pkg target/wasm32-unknown-unknown/release/kuriergepaeck_web.wasm
python3 -m http.server 3000 --bind 127.0.0.1 --directory web
```

Open `http://127.0.0.1:3000/`. Enter `ws://127.0.0.1:4000/v1` for the local mailbox. Either open a second browser tab or run the native harness with `cargo run --locked -q -p kuriergepaeck-native`. Each harness session begins with one JSON line. Choose `manual`, `high_entropy`, or `join` with a `code` string inside `pairing`. Once authenticated, send lines such as these into the harness as appropriate.

```json
{"mailbox":"ws://127.0.0.1:4000/v1","pairing":{"mode":"high_entropy"}}
{"command":"request","kind":"ping","payload":{"label":"Zürich 🔐"}}
{"command":"request","kind":"search_request","payload":{"query":"Zürich"}}
{"command":"request","kind":"credential_request","payload":{"entry_id":"demo"}}
{"command":"end"}
```

Mailbox URL validation allows `ws:` on loopback and `wss:` on other hosts. For ARM64 Android, install NDK r28c, then run the following on x86-64 Linux. The linker command selects API 26. Use the matching NDK host directory on another build host.

```sh
rustup target add aarch64-linux-android
ndk_bin="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin"
CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$ndk_bin/aarch64-linux-android26-clang" \
CC_aarch64_linux_android="$ndk_bin/aarch64-linux-android26-clang" \
AR_aarch64_linux_android="$ndk_bin/llvm-ar" \
cargo build --locked -p kuriergepaeck-native --target aarch64-linux-android
file target/aarch64-linux-android/debug/kuriergepaeck-native
```

## Verification boundaries and next steps

The cross-link check produced an AArch64 Android API 26 ELF using `/system/bin/linker64`. Device execution, external WSS and additional browser engines require separate validation. The E2E scenarios are regressions for this implementation and do not establish security against every malicious relay strategy. Before advancing toward credentials, review upstream failure handling and dependency maintenance, resolve EUPL distribution obligations, and run on an Android emulator or device. Later tests can add QR scanning simulation, native consent, a synthetic KeePass vault, revocation, alternate browsers, and independent implementation conformance. Production should retain explicit approval and a single credential handoff.
