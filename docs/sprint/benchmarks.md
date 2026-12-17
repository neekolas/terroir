# Performance baseline

**17 December 2026 · [Validation record](validation.md)**

The local build at `b3eceb154460f46c5d13a6a1815cee47f4921cbf` passed the correctness checks at the requested size. Five plans overlapped across five workspaces. Two applies on one workspace committed in order. Ten simultaneous viewers read all 50,000 numbered lines, including five forced reconnects. No operation hung. Treat these times as a baseline. The [test plan](testing.md#required-final-performance-baseline) sets no latency threshold.

## How to read the measurements

- **Client.** Apple M4 Max, 16 cores, 64 GiB, macOS arm64. Node 24.22.1, pnpm 10.33.4, Terraform 1.17.3 and Chromium 153.0.8010.12. Local HTTPS used an isolated Worker stack and a shared host daemon with a preinstalled Terraform binary. Zero VM startup time reflects this setup. The hosted sample below used a different deployment.
- **Method.** Start one clean stack. Record the first observation, warm up once, then repeat three times. OS and edge caches are uncontrolled. “First” does not establish a cold cache. Values are milliseconds unless stated. Use nearest rank, so p95 of three samples is the slowest one. Dashes in the repeats column mark combined cohorts with multiple observations per round. Each viewer shares a run with its peers. A small cohort describes this run only.
- **Work.** Seed 100 workspaces, including 50 tag matches. Use `terraform_data`, exact-length synthetic Terraform v4 state and a numbered UTF-8 fixture of 850,000 bytes in a 123,756-byte configuration archive. No external provider work. Local login uses a synthetic Access identity and excludes human waiting. Count only direct harness requests. Terraform, Chromium and internal storage calls are outside that count.
- **Checks.** API push includes lock, upload preparation and unlock. Pull includes metadata, transfer and byte digest validation. The CLI can rewrite formatting. Check lineage, expected serial and the SHA-256 of resource attributes. Use client monotonic time for requests and server intervals for run phases. Polling can delay the observed result. Verify the second apply was waiting before the first completed, check both state versions in order and read the final output. Limit each local run to eight minutes, the separate browser stream to two minutes and each stack to 12,000 direct calls. Remove all test workspaces after each sample.

## Local results

**Loopback** at `b3eceb1544` · 115 seconds · 3238 direct calls · 0 errors · 0 retries

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Terraform login | 231 | 217, 218, 231 | 3 | 218 | 231 |
| Terraform init | 71 | 334, 366, 362 | 3 | 362 | 366 |
| List 100 workspaces | 125 | 166, 181, 211 | 3 | 181 | 211 |
| List 50 tag matches | 77 | 67, 73, 66 | 3 | 67 | 73 |
| Read one workspace | 15 | 18, 15, 14 | 3 | 15 | 18 |
| API push 1 MiB | 145 | 114, 125, 111 | 3 | 114 | 125 |
| API pull 1 MiB | 48 | 46, 53, 47 | 3 | 47 | 53 |
| CLI push 1 MiB | 323 | 308, 337, 300 | 3 | 308 | 337 |
| CLI pull 1 MiB | 114 | 112, 114, 108 | 3 | 112 | 114 |
| API push 16 MiB | 638 | 682, 720, 749 | 3 | 720 | 749 |
| API pull 16 MiB | 151 | 150, 146, 147 | 3 | 147 | 150 |
| CLI push 16 MiB | 2,285 | 2,180, 2,410, 2,231 | 3 | 2,231 | 2,410 |
| CLI pull 16 MiB | 424 | 417, 456, 422 | 3 | 422 | 456 |
| Batch of five plans | 1,449 | 1,430, 1,476, 1,479 | 3 | 1,476 | 1,479 |
| Stream and verify archive | 4,266 | 4,169, 4,295, 4,298 | 3 | 4,295 | 4,298 |
| Two serialized applies | 7,029 | 7,050, 7,010, 7,061 | 3 | 7,050 | 7,061 |

### Median throughput in MiB/s for warm operations

| State | API push | API pull | CLI push | CLI pull |
| --- | ---: | ---: | ---: | ---: |
| 1 MiB | 8.80 | 21.07 | 3.25 | 8.91 |
| 16 MiB | 22.21 | 109.20 | 7.17 | 37.88 |

### Direct repeated requests in milliseconds

| Operation | Warm n | p50 | p95 |
| --- | ---: | ---: | ---: |
| list.page | 15 | 36 | 51 |
| filter.page | 9 | 23 | 27 |
| workspace.read | 3 | 15 | 18 |
| run.create | 24 | 86 | 114 |
| run.poll | 114 | 21 | 51 |
| log.read | 1425 | 67 | 96 |

### Plan timing in milliseconds

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Queue | 157, 156, 155, 155, 154 | — | 15 | 158 | 184 |
| Runner startup | 0.00, 0.00, 0.00, 0.00, 0.00 | — | 15 | 0.00 | 0.00 |
| Verify binary | 28, 28, 27, 26, 28 | — | 15 | 24 | 26 |
| Initialize | 191, 208, 239, 191, 205 | — | 15 | 202 | 227 |
| Execute | 301, 296, 288, 322, 297 | — | 15 | 290 | 312 |
| First log byte | 607, 607, 607, 606, 607 | — | 15 | 602 | 645 |
| Terminal status | 1,384, 1,374, 1,374, 1,375, 1,375 | — | 15 | 1,384 | 1,399 |

### Signed HTTP delivery in milliseconds

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| First log byte | 525, 608, 609, 609, 610, 610, 609, 610, 607, 608 | — | 30 | 627 | 663 |
| Catch up after reconnect | 1,056, 1,077, 1,077, 1,077, 1,077 | — | 15 | 1,149 | 1,261 |
| Last byte | 3,571, 3,628, 3,608, 3,618, 3,598, 3,760, 3,741, 3,731, 3,769, 3,750 | — | 30 | 3,751 | 4,025 |
| First applied to second planning | 3,441 | 3,440, 3,433, 3,442 | 3 | 3,440 | 3,442 |

### Browser timing in milliseconds

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| List ready | 371 | 219, 215, 220 | 3 | 219 | 220 |
| Filter | 40, 33, 33, 33, 33 | — | 15 | 33 | 41 |
| First archived line | 219 | 216, 218, 217 | 3 | 217 | 218 |
| Archive complete | 396 | 391, 393, 394 | 3 | 393 | 394 |
| Jump to match | 33, 30, 34 | — | 9 | 31 | 36 |

The five rounds covered 40 runs and 50 phases. All five planning intervals overlapped for at least 863 ms in every round. Same-workspace applies spent part of each round waiting for the next five-second admission check. The first run’s `applied` timestamp precedes the second run’s `planning` timestamp in all 5 pairs.

Each live HTTP reader reassembled byte ranges, verified framing, UTF-8, every sequence and the complete digest against an archived replay. Each round included five reconnects. The UI sample used the workspace directory, filters, archived log and jumps to individual matches.

## Ten live browsers

A separate stack at the same revision recorded 334 direct requests. Ten Chromium contexts watched one new run over WebSockets. Five connections were interrupted. All readers matched the archive digest and the sequence through line 50,000. The relay acknowledged 27 consecutive appends. The first took 1,071 ms. This is a single cohort.

| Observation in milliseconds | n | Min | p50 | p95 |
| --- | ---: | ---: | ---: | ---: |
| First append acknowledged to visible line | 10 | 9.1 | 64.1 | 75.0 |
| First socket bytes to visible line | 10 | 1.3 | 7.1 | 16.5 |
| Disconnected to resumed | 5 | 550.1 | 551.2 | 552.5 |
| Page start to complete display | 10 | 3,709.4 | 3,710.4 | 3,710.7 |

The first interval starts when the local relay observed the first append acknowledgement. The exact server publication instant was unavailable. Each page used a clock offset from the lowest round trip of five samples. The largest selected round trip was 0.52 ms. Visibility is a DOM observation. It excludes hardware display latency.

The ten live views reported 0 long tasks and 0 gaps over 34 ms in 2,185 animation callbacks. List and archive views reported 0 long tasks and 0 such gaps. Callback gaps are a proxy. Compositor frame drops were unavailable. Peak reported JavaScript heap for one live page was 30.3 MiB. Browser heap values may be rounded.

### Local resource use

| Process tree | Samples | Peak summed RSS in GiB | CPU seconds | Worker CPU seconds | Browser CPU seconds |
| --- | ---: | ---: | ---: | ---: | ---: |
| Main exercise | 457 | 2.95 | 80.1 | 50.1 | 5.2 |
| Ten live browsers | 52 | 4.57 | 19.4 | 8.4 | 6.2 |

Sampled the workload process tree at approximately 250 ms intervals. Summed RSS counts shared pages more than once. CPU totals can miss short-lived children. The peak sampled benchmark client heap was 91.3 MiB.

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
