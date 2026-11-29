# 0004. The sandbox channel uses a small protocol, and the API uses Cap'n Web

Status. Accepted on 2026-11-29.

## Context

The spike ran Cap'n Web on the channel between the kernel and a container, and it worked. Cap'n Web is made for JavaScript, passes object references in both directions, and leaves payload limits to the application.

## Decision

The channel between the kernel and a guest carries five kinds of JSON frame, one per line, with a size limit that the kernel checks before it parses. Cap'n Web stays on the API between the kernel and the browser or the command line.

## Consequences

- A guest in any language can speak the protocol.
- The kernel can bound every frame from a hostile guest and stop the process on a violation.
- A capability cannot return a narrower capability over this channel. If that is needed later, the protocol gets handles.
- Two protocols exist. Each one faces a different kind of peer.
