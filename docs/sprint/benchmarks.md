# Performance baseline

**17 December 2026 · [Validation record](validation.md)**

The local build at `f3dfaeee3b0174ddcc4ccccad4702ebaba5307f1` passed the correctness checks at the requested size. Five plans overlapped across five workspaces. Two applies on one workspace committed in order. Ten simultaneous viewers read all 50,000 numbered lines, including five forced reconnects. No operation hung. Treat these times as a baseline. The [test plan](testing.md#required-final-performance-baseline) sets no latency threshold.

## How to read the measurements

- **Client.** Apple M4 Max, 16 cores, 64 GiB, macOS arm64. Node 24.22.1, pnpm 10.33.4, Terraform 1.17.3 and Chromium 153.0.8010.12. Local HTTPS used an isolated Worker stack and a shared host daemon with a preinstalled Terraform binary. Zero VM startup time reflects this setup. The hosted sample below used a different deployment.
- **Method.** Start one clean stack. Record the first observation, warm up once, then repeat three times. OS and edge caches are uncontrolled. “First” does not establish a cold cache. Values are milliseconds unless stated. Use nearest rank, so p95 of three samples is the slowest one. Dashes in the repeats column mark combined cohorts with multiple observations per round. Each viewer shares a run with its peers. A small cohort describes this run only.
- **Work.** Seed 100 workspaces, including 50 tag matches. Use `terraform_data`, exact-length synthetic Terraform v4 state and a numbered UTF-8 fixture of 850,000 bytes in a 123,756-byte configuration archive. No external provider work. Local login uses a synthetic Access identity and excludes human waiting. Count only direct harness requests. Terraform, Chromium and internal storage calls are outside that count.
- **Checks.** API push includes lock, upload preparation and unlock. Pull includes metadata, transfer and byte digest validation. The CLI can rewrite formatting. Check lineage, expected serial and the SHA-256 of resource attributes. Use client monotonic time for requests and server intervals for run phases. Polling can delay the observed result. Verify the second apply was waiting before the first completed, check both state versions in order and read the final output. Limit each local run to eight minutes, the separate browser stream to two minutes and each stack to 12,000 direct calls. Remove all test workspaces after each sample.

## Local results

**Loopback** at `f3dfaeee3b` · 111 seconds · 3205 direct calls · 0 errors · 0 retries

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Terraform login | 225 | 222, 227, 224 | 3 | 224 | 227 |
| Terraform init | 69 | 330, 325, 321 | 3 | 325 | 330 |
| List 100 workspaces | 78 | 117, 118, 150 | 3 | 118 | 150 |
| List 50 tag matches | 48 | 44, 41, 67 | 3 | 44 | 67 |
| Read one workspace | 13 | 12, 12, 13 | 3 | 12 | 13 |
| API push 1 MiB | 138 | 102, 110, 111 | 3 | 110 | 111 |
| API pull 1 MiB | 47 | 48, 44, 44 | 3 | 44 | 48 |
| CLI push 1 MiB | 309 | 298, 326, 307 | 3 | 307 | 326 |
| CLI pull 1 MiB | 107 | 109, 108, 108 | 3 | 108 | 109 |
| API push 16 MiB | 654 | 660, 674, 632 | 3 | 660 | 674 |
| API pull 16 MiB | 148 | 145, 140, 146 | 3 | 145 | 146 |
| CLI push 16 MiB | 2,193 | 2,250, 2,245, 2,224 | 3 | 2,245 | 2,250 |
| CLI pull 16 MiB | 405 | 410, 407, 404 | 3 | 407 | 410 |
| Batch of five plans | 1,441 | 1,452, 1,489, 1,439 | 3 | 1,452 | 1,489 |
| Stream and verify archive | 4,113 | 3,932, 3,802, 3,856 | 3 | 3,856 | 3,932 |
| Two serialized applies | 7,123 | 7,061, 7,040, 7,034 | 3 | 7,040 | 7,061 |

### Median throughput in MiB/s for warm operations

| State | API push | API pull | CLI push | CLI pull |
| --- | ---: | ---: | ---: | ---: |
| 1 MiB | 9.06 | 22.51 | 3.26 | 9.24 |
| 16 MiB | 24.26 | 110.35 | 7.13 | 39.27 |

### Direct repeated requests in milliseconds

| Operation | Warm n | p50 | p95 |
| --- | ---: | ---: | ---: |
| list.page | 15 | 23 | 61 |
| filter.page | 9 | 14 | 37 |
| workspace.read | 3 | 12 | 13 |
| run.create | 24 | 93 | 94 |
| run.poll | 111 | 25 | 42 |
| log.read | 1395 | 52 | 94 |

### Plan timing in milliseconds

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Queue | 161, 160, 160, 160, 159 | — | 15 | 162 | 165 |
| Runner startup | 0.00, 0.00, 1.00, 0.00, 0.00 | — | 15 | 0.00 | 0.00 |
| Verify binary | 23, 28, 29, 27, 29 | — | 15 | 24 | 26 |
| Initialize | 191, 222, 187, 187, 191 | — | 15 | 200 | 239 |
| Execute | 296, 297, 295, 311, 296 | — | 15 | 300 | 327 |
| First log byte | 606, 606, 606, 605, 605 | — | 15 | 608 | 610 |
| Terminal status | 1,397, 1,395, 1,396, 1,394, 1,397 | — | 15 | 1,385 | 1,396 |

### Signed HTTP delivery in milliseconds

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| First log byte | 505, 618, 618, 619, 619, 618, 619, 619, 617, 618 | — | 30 | 627 | 647 |
| Catch up after reconnect | 1,067, 1,100, 1,099, 1,100, 1,100 | — | 15 | 1,141 | 1,151 |
| Last byte | 3,522, 3,571, 3,601, 3,591, 3,581, 3,767, 3,735, 3,777, 3,757, 3,746 | — | 30 | 2,945 | 3,672 |
| First applied to second planning | 3,426 | 3,426, 3,438, 3,414 | 3 | 3,426 | 3,438 |

### Browser timing in milliseconds

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| List ready | 290 | 217, 125, 120 | 3 | 125 | 217 |
| Filter | 42, 34, 33, 33, 33 | — | 15 | 33 | 41 |
| First archived line | 211 | 214, 214, 218 | 3 | 214 | 218 |
| Archive complete | 285 | 289, 389, 294 | 3 | 294 | 389 |
| Jump to match | 34, 33, 14 | — | 9 | 29 | 34 |

The five rounds covered 40 runs and 50 phases. All five planning intervals overlapped for at least 869 ms in every round. Same-workspace applies spent part of each round waiting for the next five-second admission check. The first run’s `applied` timestamp precedes the second run’s `planning` timestamp in all 5 pairs.

Each live HTTP reader reassembled byte ranges, verified framing, UTF-8, every sequence and the complete digest against an archived replay. Each round included five reconnects. The UI sample used the workspace directory, filters, archived log and jumps to individual matches.

## Ten live browsers

A separate stack at the same revision recorded 332 direct requests. Ten Chromium contexts watched one new run over WebSockets. Five connections were interrupted. All readers matched the archive digest and the sequence through line 50,000. The relay acknowledged 26 consecutive appends. The first took 620 ms. This is a single cohort.

| Observation in milliseconds | n | Min | p50 | p95 |
| --- | ---: | ---: | ---: | ---: |
| First append acknowledged to visible line | 10 | 39.1 | 64.4 | 92.8 |
| First socket bytes to visible line | 10 | 3.9 | 6.2 | 11.5 |
| Disconnected to resumed | 5 | 560.1 | 561.6 | 563.1 |
| Page start to complete display | 10 | 2,700.5 | 2,701.5 | 2,701.8 |

The first interval starts when the local relay observed the first append acknowledgement. The exact server publication instant was unavailable. Each page used a clock offset from the lowest round trip of five samples. The largest selected round trip was 3.47 ms. Visibility is a DOM observation. It excludes hardware display latency.

The ten live views reported 0 long tasks and 0 gaps over 34 ms in 1,591 animation callbacks. List and archive views reported 0 long tasks and 0 such gaps. Callback gaps are a proxy. Compositor frame drops were unavailable. Peak reported JavaScript heap for one live page was 29.8 MiB. Browser heap values may be rounded.

### Local resource use

| Process tree | Samples | Peak summed RSS in GiB | CPU seconds | Worker CPU seconds | Browser CPU seconds |
| --- | ---: | ---: | ---: | ---: | ---: |
| Main exercise | 443 | 3.08 | 77.2 | 47.5 | 5.0 |
| Ten live browsers | 41 | 4.62 | 16.7 | 6.4 | 5.9 |

Sampled the workload process tree at approximately 250 ms intervals. Summed RSS counts shared pages more than once. CPU totals can miss short-lived children. The peak sampled benchmark client heap was 87.4 MiB.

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
