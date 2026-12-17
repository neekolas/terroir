# Performance baseline

**17 December 2026 · [Validation record](validation.md)**

The local build at `7f010a9aef74aada9d8b7cbedcc2398af6e9c7e6` passed the correctness checks at the requested size. Five plans overlapped across five workspaces. Two applies on one workspace committed in order. Ten simultaneous viewers read all 50,000 numbered lines, including five forced reconnects. No operation hung. Treat these times as a baseline. The [test plan](testing.md#required-final-performance-baseline) sets no latency threshold.

## How to read the measurements

- **Client.** Apple M4 Max, 16 cores, 64 GiB, macOS arm64. Node 24.22.1, pnpm 10.33.4, Terraform 1.17.3 and Chromium 153.0.8010.12. Local HTTPS used an isolated Worker stack and a shared host daemon with a preinstalled Terraform binary. Zero VM startup time reflects this setup. The hosted sample below used a different deployment.
- **Method.** Start one clean stack. Record the first observation, warm up once, then repeat three times. OS and edge caches are uncontrolled. “First” does not establish a cold cache. Values are milliseconds unless stated. Use nearest rank, so p95 of three samples is the slowest one. Dashes in the repeats column mark combined cohorts with multiple observations per round. Each viewer shares a run with its peers. A small cohort describes this run only.
- **Work.** Seed 100 workspaces, including 50 tag matches. Use `terraform_data`, exact-length synthetic Terraform v4 state and a numbered UTF-8 fixture of 850,000 bytes in a 123,756-byte configuration archive. No external provider work. Local login uses a synthetic Access identity and excludes human waiting. Count only direct harness requests. Terraform, Chromium and internal storage calls are outside that count.
- **Checks.** API push includes lock, upload preparation and unlock. Pull includes metadata, transfer and byte digest validation. The CLI can rewrite formatting. Check lineage, expected serial and the SHA-256 of resource attributes. Use client monotonic time for requests and server intervals for run phases. Polling can delay the observed result. Verify the second apply was waiting before the first completed, check both state versions in order and read the final output. Limit each local run to eight minutes, the separate browser stream to two minutes and each stack to 12,000 direct calls. Remove all test workspaces after each sample.

## Local results

**Loopback** at `7f010a9aef` · 111 seconds · 3221 direct calls · 0 errors · 0 retries

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Terraform login | 222 | 224, 225, 223 | 3 | 224 | 225 |
| Terraform init | 76 | 335, 323, 323 | 3 | 323 | 335 |
| List 100 workspaces | 75 | 117, 118, 133 | 3 | 118 | 133 |
| List 50 tag matches | 44 | 41, 45, 49 | 3 | 45 | 49 |
| Read one workspace | 13 | 11, 11, 14 | 3 | 11 | 14 |
| API push 1 MiB | 138 | 110, 106, 139 | 3 | 110 | 139 |
| API pull 1 MiB | 48 | 44, 47, 50 | 3 | 47 | 50 |
| CLI push 1 MiB | 310 | 313, 297, 326 | 3 | 313 | 326 |
| CLI pull 1 MiB | 112 | 104, 107, 104 | 3 | 104 | 107 |
| API push 16 MiB | 622 | 643, 639, 619 | 3 | 639 | 643 |
| API pull 16 MiB | 151 | 152, 140, 137 | 3 | 140 | 152 |
| CLI push 16 MiB | 2,183 | 2,153, 2,245, 2,212 | 3 | 2,212 | 2,245 |
| CLI pull 16 MiB | 405 | 414, 401, 399 | 3 | 401 | 414 |
| Batch of five plans | 1,455 | 1,422, 1,467, 1,471 | 3 | 1,467 | 1,471 |
| Stream and verify archive | 4,181 | 4,158, 3,801, 3,780 | 3 | 3,801 | 4,158 |
| Two serialized applies | 7,092 | 7,051, 7,068, 7,073 | 3 | 7,068 | 7,073 |

### Median throughput in MiB/s for warm operations

| State | API push | API pull | CLI push | CLI pull |
| --- | ---: | ---: | ---: | ---: |
| 1 MiB | 9.10 | 21.41 | 3.20 | 9.59 |
| 16 MiB | 25.03 | 114.61 | 7.23 | 39.89 |

### Direct repeated requests in milliseconds

| Operation | Warm n | p50 | p95 |
| --- | ---: | ---: | ---: |
| list.page | 15 | 23 | 32 |
| filter.page | 9 | 14 | 19 |
| workspace.read | 3 | 11 | 14 |
| run.create | 24 | 85 | 97 |
| run.poll | 112 | 23 | 51 |
| log.read | 1410 | 58 | 91 |

### Plan timing in milliseconds

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Queue | 167, 167, 166, 166, 165 | — | 15 | 168 | 178 |
| Runner startup | 0.00, 0.00, 0.00, 0.00, 0.00 | — | 15 | 0.00 | 0.00 |
| Verify binary | 27, 30, 28, 24, 27 | — | 15 | 24 | 26 |
| Initialize | 224, 318, 224, 225, 224 | — | 15 | 177 | 203 |
| Execute | 278, 232, 247, 280, 247 | — | 15 | 282 | 324 |
| First log byte | 614, 614, 614, 614, 614 | — | 15 | 602 | 623 |
| Terminal status | 1,379, 1,377, 1,378, 1,378, 1,379 | — | 15 | 1,393 | 1,406 |

### Signed HTTP delivery in milliseconds

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| First log byte | 554, 553, 554, 553, 622, 622, 620, 621, 622, 621 | — | 30 | 599 | 617 |
| Catch up after reconnect | 1,079, 1,078, 1,081, 1,081, 1,068 | — | 15 | 1,104 | 1,116 |
| Last byte | 3,534, 3,544, 3,554, 3,524, 3,578, 3,740, 3,751, 3,762, 3,771, 3,782 | — | 30 | 3,511 | 3,838 |
| First applied to second planning | 3,446 | 3,438, 3,439, 3,423 | 3 | 3,438 | 3,439 |

### Browser timing in milliseconds

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| List ready | 228 | 127, 124, 130 | 3 | 127 | 130 |
| Filter | 44, 33, 34, 33, 32 | — | 15 | 33 | 35 |
| First archived line | 211 | 217, 213, 211 | 3 | 213 | 217 |
| Archive complete | 286 | 292, 287, 286 | 3 | 287 | 292 |
| Jump to match | 33, 33, 14 | — | 9 | 31 | 36 |

The five rounds covered 40 runs and 50 phases. All five planning intervals overlapped for at least 859 ms in every round. Same-workspace applies spent part of each round waiting for the next five-second admission check. The first run’s `applied` timestamp precedes the second run’s `planning` timestamp in all 5 pairs.

Each live HTTP reader reassembled byte ranges, verified framing, UTF-8, every sequence and the complete digest against an archived replay. Each round included five reconnects. The UI sample used the workspace directory, filters, archived log and jumps to individual matches.

## Ten live browsers

A separate stack at the same revision recorded 332 direct requests. Ten Chromium contexts watched one new run over WebSockets. Five connections were interrupted. All readers matched the archive digest and the sequence through line 50,000. The relay acknowledged 26 consecutive appends. The first took 642 ms. This is a single cohort.

| Observation in milliseconds | n | Min | p50 | p95 |
| --- | ---: | ---: | ---: | ---: |
| First append acknowledged to visible line | 10 | 56.2 | 59.1 | 69.0 |
| First socket bytes to visible line | 10 | 1.0 | 3.6 | 13.5 |
| Disconnected to resumed | 5 | 521.9 | 546.1 | 549.7 |
| Page start to complete display | 10 | 2,699.5 | 2,699.7 | 2,700.6 |

The first interval starts when the local relay observed the first append acknowledgement. The exact server publication instant was unavailable. Each page used a clock offset from the lowest round trip of five samples. The largest selected round trip was 1.60 ms. Visibility is a DOM observation. It excludes hardware display latency.

The ten live views reported 0 long tasks and 0 gaps over 34 ms in 1,591 animation callbacks. List and archive views reported 0 long tasks and 0 such gaps. Callback gaps are a proxy. Compositor frame drops were unavailable. Peak reported JavaScript heap for one live page was 30.5 MiB. Browser heap values may be rounded.

### Local resource use

| Process tree | Samples | Peak summed RSS in GiB | CPU seconds | Worker CPU seconds | Browser CPU seconds |
| --- | ---: | ---: | ---: | ---: | ---: |
| Main exercise | 441 | 3.12 | 75.9 | 47.0 | 5.0 |
| Ten live browsers | 41 | 4.52 | 16.8 | 6.3 | 4.9 |

Sampled the workload process tree at approximately 250 ms intervals. Summed RSS counts shared pages more than once. CPU totals can miss short-lived children. The peak sampled benchmark client heap was 78.2 MiB.

## Earlier Cloudflare sample

The isolated HTTPS deployment ran `605ee17`. The benchmark checkout at `78c4f38` had the same control plane. These measurements cover the deployed API and storage path. The deployment did not run the full browser or parallel workload. The [live plan](validation.md#hosted) provides a separate single container observation. The client did not capture server region, tier, CPU, internal storage operation counts or charges. No cost estimate is available.

**Hosted** using the client harness at `78c4f38435` · 209 seconds · 418 direct calls · 0 errors · 0 retries

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| List 100 workspaces | 2,317 | 2,368, 2,307, 2,345 | 3 | 2,345 | 2,368 |
| List 50 tag matches | 1,265 | 1,306, 1,273, 1,295 | 3 | 1,295 | 1,306 |
| Read one workspace | 339 | 307, 326, 293 | 3 | 307 | 326 |
| API push 1 MiB | 5,452 | 5,499, 5,218, 5,114 | 3 | 5,218 | 5,499 |
| API pull 1 MiB | 1,802 | 1,757, 1,844, 1,830 | 3 | 1,830 | 1,844 |
| API push 16 MiB | 17,670 | 16,332, 16,949, 17,257 | 3 | 16,949 | 17,257 |
| API pull 16 MiB | 2,011 | 2,244, 2,177, 5,288 | 3 | 2,244 | 5,288 |

### Median throughput on Cloudflare in MiB/s for warm operations

| State | API push | API pull | CLI push | CLI pull |
| --- | ---: | ---: | ---: | ---: |
| 1 MiB | 0.19 | 0.55 | — | — |
| 16 MiB | 0.94 | 7.13 | — | — |

### Repeated Cloudflare requests in milliseconds

| Operation | Warm n | p50 | p95 |
| --- | ---: | ---: | ---: |
| list.page | 15 | 457 | 527 |
| filter.page | 9 | 469 | 499 |
| workspace.read | 3 | 307 | 326 |

The slowest 16 MiB warm download took 5,288 ms. Keep that observation in the sample. A separate limit check used five workspaces, 31 requests and one 95 MiB payload (99,614,720 bytes). Upload took 87,287 ms and download took 3,395 ms. The bytes matched. That approached the benchmark harness’s 90-second limit for each signed request. The [pinned CLI and SDK](../research/terraform-client-contract.md#state-has-two-different-protocols) do not impose that same end-to-end deadline for this upload. Both exercises removed their test workspaces. Later code changes and other network paths need fresh numbers.
