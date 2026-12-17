# Browser sync

The organization socket carries invalidations. Every view reads its data from the authenticated HTTP API. The browser keeps directory rows in memory for one session.

| Event                                         | Transition                     | Browser behavior                                                                                                        |
| --------------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| First connection                              | Connecting → Snapshot          | Wait for the server’s sequence number before reading the session and directory.                                         |
| Directory ready                               | Snapshot → Live                | Only the current generation can finish loading.                                                                         |
| Next sequence                                 | Snapshot or Live               | Refresh active reads in batches. Ignore duplicate and older sequences.                                                  |
| Sequence gap or new connection watermark      | Any connected phase → Snapshot | Replace the generation. Unmount views and dialogs, discard directory rows, abort prior reads and request new snapshots. |
| Transport lost                                | Reconnecting                   | Poll over HTTP and retry the socket with exponential backoff. A new watermark starts a fresh snapshot.                  |
| Changed user or organization role             | New authenticated view         | Replace the directory and all open views with the new user’s authorized data.                                           |
| Socket close 4003, HTTP 401 or denied session | Denied                         | Stop reconnects and polling, discard all views and require a fresh sign-in.                                             |

Each active read follows Idle → Reading → Idle. A refresh during a read moves it to Invalidated. When that request completes, discard its superseded result and start one follow-up. Errors clear the prior data immediately. Unmounting moves the read to Disposed, where late responses have no effect.

Run `pnpm exec vitest run apps/web/src/sync.test.ts` at the repository root to exercise generated transition sequences.
