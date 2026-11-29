# 0009. The local owner uses a private token and a bounded store API

Status. Proposed in ticket 03.

## Context

The architecture requires loopback, a private token, and an origin allow list. It does not specify how the CLI presents the token or which origins to allow. It defines the bundle manifest but leaves upload limits open.

## Decision

- Start local owner mode only with `--dev-local-owner`. Serve `/rpc` on IPv4 loopback. Require an `Origin` equal to `http://127.0.0.1:<port>`. Do not accept a missing origin.
- The CLI sends a fresh 32-byte nonce in `agos-nonce` to `GET /rpc/challenge`. The kernel returns its own 32-byte nonce in `agos-server-nonce` and proves it knows the token in `agos-proof`. Only then does the CLI send both nonces and its proof in the WebSocket upgrade. A challenge expires after 10 seconds, can be used once, and is kept among at most 256 outstanding challenges.
- The kernel verifies the client proof before accepting the upgrade. The CLI checks the proof in the upgrade response before sending RPC data. Each proof is HMAC-SHA-256 with the token as the key and the UTF-8 string `ag-os/local-owner/v2/<role>/<origin>/<client-nonce>/<server-nonce>` as the message. The role is `server` for the challenge response, `client` for the upgrade request, or `upgrade` for the upgrade response. Nonces and proofs are lowercase hex. The exact origin binds each proof to the intended port.
- Hold an exclusive SQLite transaction on a separate `owner-lock.sqlite` file while the kernel uses the state directory. A second kernel refuses to start. The OS releases this lock on a crash; keep the file in place so all kernels lock the same inode.
- Rotate the 32-byte random token on startup after acquiring the lock. Write it to `owner.token` with mode `0600`. The CLI checks that the state directory and token file belong to its uid and grant no group or other permissions before reading the token. On orderly shutdown or process exit, the kernel removes its token before releasing the lock. This mode serves one org and has no sign-in.
- Limit uploads to 1 MiB per file, 8 MiB of file data per bundle, 1,024 files, and 1,024 UTF-8 bytes per path. Limit WebSocket messages to 20 MiB to allow for base64 and JSON overhead.
- Keep a separate audit chain for each org. The first event has sequence 1 and a null previous hash. Hash the UTF-8 JSON object with keys `orgId`, `sequence`, `at`, `kind`, `subjectId`, and `previousHash` in that order. Record each successful upload, including a repeat that reuses an existing bundle.

## Consequences

The token never crosses the socket. A process that takes over the port cannot use an old token file to trick the CLI into sending a bundle. A browser page cannot supply the proof headers through its WebSocket API. Bundles that exceed the limits cannot be stored. The kernel does not run app code in ticket 03.
