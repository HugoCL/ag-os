# 0009. The local owner uses a private token and a bounded store API

Status. Proposed in ticket 03.

## Context

The architecture requires loopback, a private token, and an origin allow list. It does not specify how the CLI presents the token or which origins to allow. It defines the bundle manifest but leaves upload limits open.

## Decision

- Start local owner mode only with `--dev-local-owner`. Serve `/rpc` on IPv4 loopback. Require an `Origin` equal to `http://127.0.0.1:<port>`. Do not accept a missing origin.
- The CLI sends a fresh 32-byte nonce in `agos-nonce` and a client proof in `agos-proof`. The kernel verifies the proof before accepting the upgrade and sends its server proof in the upgrade response. The CLI verifies the server proof before sending any RPC data. Each proof is an HMAC-SHA-256 with the token as the key and the UTF-8 string `ag-os/local-owner/v1/<role>/<nonce>` as the message. The role is `client` or `server`. Nonces and proofs are lowercase hex.
- Rotate the 32-byte random token on startup. Write it to `owner.token` with mode `0600` in a state directory owned by the kernel user and inaccessible to others. Remove the token on orderly shutdown or process exit. This mode serves one org and has no sign-in.
- Limit uploads to 1 MiB per file, 8 MiB of file data per bundle, 1,024 files, and 1,024 UTF-8 bytes per path. Limit WebSocket messages to 20 MiB to allow for base64 and JSON overhead.
- Keep a separate audit chain for each org. The first event has sequence 1 and a null previous hash. Hash the UTF-8 JSON object with keys `orgId`, `sequence`, `at`, `kind`, `subjectId`, and `previousHash` in that order. Record each successful upload, including a repeat that reuses an existing bundle.

## Consequences

The token never crosses the socket. A process that takes over the port cannot use an old token file to trick the CLI into sending a bundle. A browser page cannot supply the proof headers through its WebSocket API. Bundles that exceed the limits cannot be stored. The kernel does not run app code in ticket 03.
