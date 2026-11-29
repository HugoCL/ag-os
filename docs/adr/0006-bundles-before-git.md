# 0006. App code is an immutable bundle, and git comes later

Status. Accepted on 2026-11-29.

## Context

Cloudflare OS keeps app code in git, with its own git storage inside the kernel. The first milestone of ag-os needs to store code, run it, and say which version ran.

## Decision

Store app code as a bundle, a set of files whose id is the SHA-256 of its sorted manifest. An app points at one bundle. The kernel validates every path at upload.

## Consequences

- The version that a process ran is one id in the audit log.
- Two apps with the same code share the stored files.
- History, merges, and import from a git host are not designed. A blueprint will be a bundle id.
