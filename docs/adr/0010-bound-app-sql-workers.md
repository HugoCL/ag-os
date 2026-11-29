# 0010. Put app SQL workers in killable processes

Status. Accepted.

## Context

A Node worker's V8 heap limit does not include native SQLite allocations. Node's bundled SQLite disables memory accounting, so setting `hard_heap_limit` does not enforce a cap. Terminating a worker thread also cannot interrupt it while it is inside a synchronous native call.

## Decision

Run a fixed pool of four worker threads, each in its own Linux process. Apply a 256 MiB process data limit and bound the worker's V8 heap. Run those processes without JIT so V8 does not reserve a large executable code range. The worker uses JavaScript because Node's TypeScript loader needs WebAssembly, which the JIT-free process does not expose. Kill and replace the process if the deadline expires. Keep one statement per app in flight so no second connection can race recovery after a timeout.

App database writes use WAL. Before writing, count the database, WAL, shared-memory index, and any rollback journal. Keep SQLite temporary tables and sort files in memory. Cap the main database at the number of pages that fits the quota even if SQLite must hold a second copy of every page in the WAL. This reserves room for the WAL frame headers and shared-memory index. Disable cache spill, which can write the same page to the WAL more than once per statement.

## Consequences

Slow SQL cannot suspend the kernel. Killing a worker can leave the result of a write unknown. The kernel never retries that write. Reserving the worst-case WAL means the database can hold about half of the 100 MiB total in live pages.
