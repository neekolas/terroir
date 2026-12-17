# Performance baseline

**17 December 2026 · [Validation record](validation.md)**

The local build at `dafb654545797279dcfa601c515d4ad45c16aa2d` passed the correctness checks at the requested size. Five plans overlapped across five workspaces. Two applies on one workspace committed in order. Ten simultaneous viewers read all 50,000 numbered lines, including five forced reconnects. No operation hung. Treat these times as a baseline. The [test plan](testing.md#required-final-performance-baseline) sets no latency threshold.

## How to read the measurements

- **Client.** Apple M4 Max, 16 cores, 64 GiB, macOS arm64. Node 24.22.1, pnpm 10.33.4, Terraform 1.17.3 and Chromium 153.0.8010.12. Local HTTPS used an isolated Worker stack and a shared host daemon with a preinstalled Terraform binary. Zero VM startup time reflects this setup. The hosted sample below used a different deployment.
- **Method.** Start one clean stack. Record the first observation, warm up once, then repeat three times. OS and edge caches are uncontrolled. “First” does not establish a cold cache. Values are milliseconds unless stated. Use nearest rank, so p95 of three samples is the slowest one. Dashes in the repeats column mark combined cohorts with multiple observations per round. Each viewer shares a run with its peers. A small cohort describes this run only.
- **Work.** Seed 100 workspaces, including 50 tag matches. Use `terraform_data`, exact-length synthetic Terraform v4 state and a numbered UTF-8 fixture of 850,000 bytes in a 123,756-byte configuration archive. No external provider work. Local login uses a synthetic Access identity and excludes human waiting. Count only direct harness requests. Terraform, Chromium and internal storage calls are outside that count.
- **Checks.** API push includes lock, upload preparation and unlock. Pull includes metadata, transfer and byte digest validation. The CLI can rewrite formatting. Check lineage, expected serial and the SHA-256 of resource attributes. Use client monotonic time for requests and server intervals for run phases. Polling can delay the observed result. Verify the second apply was waiting before the first completed, check both state versions in order and read the final output. Limit each local run to eight minutes, the separate browser stream to two minutes and each stack to 12,000 direct calls. Remove all test workspaces after each sample.

## Local results

**Loopback** at `dafb654545` · 116 seconds · 3250 direct calls · 0 errors · 0 retries

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Terraform login | 224 | 238, 237, 228 | 3 | 237 | 238 |
| Terraform init | 73 | 353, 354, 343 | 3 | 353 | 354 |
| List 100 workspaces | 122 | 177, 176, 181 | 3 | 177 | 181 |
| List 50 tag matches | 69 | 87, 80, 78 | 3 | 80 | 87 |
| Read one workspace | 14 | 15, 16, 17 | 3 | 16 | 17 |
| API push 1 MiB | 144 | 117, 150, 132 | 3 | 132 | 150 |
| API pull 1 MiB | 50 | 53, 51, 49 | 3 | 51 | 53 |
| CLI push 1 MiB | 323 | 372, 344, 339 | 3 | 344 | 372 |
| CLI pull 1 MiB | 113 | 117, 122, 113 | 3 | 117 | 122 |
| API push 16 MiB | 639 | 684, 698, 722 | 3 | 698 | 722 |
| API pull 16 MiB | 148 | 182, 162, 155 | 3 | 162 | 182 |
| CLI push 16 MiB | 2,204 | 2,353, 2,387, 2,366 | 3 | 2,366 | 2,387 |
| CLI pull 16 MiB | 410 | 442, 435, 436 | 3 | 436 | 442 |
| Batch of five plans | 1,446 | 1,486, 1,527, 1,474 | 3 | 1,486 | 1,527 |
| Stream and verify archive | 4,208 | 4,387, 4,510, 4,959 | 3 | 4,510 | 4,959 |
| Two serialized applies | 7,047 | 7,026, 7,033, 7,075 | 3 | 7,033 | 7,075 |

### Median throughput in MiB/s for warm operations

| State | API push | API pull | CLI push | CLI pull |
| --- | ---: | ---: | ---: | ---: |
| 1 MiB | 7.57 | 19.57 | 2.90 | 8.54 |
| 16 MiB | 22.92 | 98.91 | 6.76 | 36.71 |

### Direct repeated requests in milliseconds

| Operation | Warm n | p50 | p95 |
| --- | ---: | ---: | ---: |
| list.page | 15 | 35 | 39 |
| filter.page | 9 | 27 | 35 |
| workspace.read | 3 | 16 | 17 |
| run.create | 24 | 96 | 142 |
| run.poll | 115 | 21 | 61 |
| log.read | 1441 | 71 | 102 |

### Plan timing in milliseconds

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Queue | 171, 170, 169, 170, 168 | — | 15 | 179 | 195 |
| Runner startup | 0.00, 0.00, 0.00, 0.00, 0.00 | — | 15 | 0.00 | 0.00 |
| Verify binary | 30, 23, 27, 28, 27 | — | 15 | 24 | 25 |
| Initialize | 193, 193, 194, 193, 192 | — | 15 | 195 | 256 |
| Execute | 287, 302, 288, 288, 290 | — | 15 | 300 | 326 |
| First log byte | 615, 615, 615, 615, 615 | — | 15 | 631 | 679 |
| Terminal status | 1,401, 1,400, 1,401, 1,402, 1,402 | — | 15 | 1,407 | 1,439 |

### Signed HTTP delivery in milliseconds

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| First log byte | 514, 560, 613, 613, 614, 614, 615, 614, 559, 559 | — | 30 | 631 | 687 |
| Catch up after reconnect | 1,120, 1,120, 1,100, 1,142, 1,145 | — | 15 | 1,277 | 1,335 |
| Last byte | 3,614, 3,594, 3,583, 3,603, 3,628, 3,760, 3,771, 3,749, 3,671, 3,680 | — | 30 | 4,080 | 4,615 |
| First applied to second planning | 3,413 | 3,436, 3,452, 3,436 | 3 | 3,436 | 3,452 |

### Browser timing in milliseconds

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| List ready | 251 | 221, 219, 218 | 3 | 219 | 221 |
| Filter | 43, 33, 33, 33, 33 | — | 15 | 34 | 40 |
| First archived line | 212 | 218, 210, 218 | 3 | 218 | 218 |
| Archive complete | 388 | 394, 385, 394 | 3 | 394 | 394 |
| Jump to match | 33, 34, 15 | — | 9 | 32 | 35 |

The five rounds covered 40 runs and 50 phases. All five planning intervals overlapped for at least 861 ms in every round. Same-workspace applies spent part of each round waiting for the next five-second admission check. The first run’s `applied` timestamp precedes the second run’s `planning` timestamp in all 5 pairs.

Each live HTTP reader reassembled byte ranges, verified framing, UTF-8, every sequence and the complete digest against an archived replay. Each round included five reconnects. The UI sample used the workspace directory, filters, archived log and jumps to individual matches.

## Ten live browsers

A separate stack at the same revision recorded 332 direct requests. Ten Chromium contexts watched one new run over WebSockets. Five connections were interrupted. All readers matched the archive digest and the sequence through line 50,000. The relay acknowledged 26 consecutive appends. The first took 1,411 ms. This is a single cohort.

| Observation in milliseconds | n | Min | p50 | p95 |
| --- | ---: | ---: | ---: | ---: |
| First append acknowledged to visible line | 10 | 49.5 | 68.0 | 87.7 |
| First socket bytes to visible line | 10 | 2.6 | 4.3 | 11.1 |
| Disconnected to resumed | 5 | 557.7 | 559.2 | 559.8 |
| Page start to complete display | 10 | 3,215.8 | 3,216.2 | 3,216.8 |

The first interval starts when the local relay observed the first append acknowledgement. The exact server publication instant was unavailable. Each page used a clock offset from the lowest round trip of five samples. The largest selected round trip was 0.75 ms. Visibility is a DOM observation. It excludes hardware display latency.

The ten live views reported 0 long tasks and 0 gaps over 34 ms in 1,892 animation callbacks. List and archive views reported 0 long tasks and 0 such gaps. Callback gaps are a proxy. Compositor frame drops were unavailable. Peak reported JavaScript heap for one live page was 30.2 MiB. Browser heap values may be rounded.

### Local resource use

| Process tree | Samples | Peak summed RSS in GiB | CPU seconds | Worker CPU seconds | Browser CPU seconds |
| --- | ---: | ---: | ---: | ---: | ---: |
| Main exercise | 465 | 3.03 | 82.4 | 52.2 | 5.3 |
| Ten live browsers | 50 | 4.64 | 19.6 | 9.0 | 6.0 |

Sampled the workload process tree at approximately 250 ms intervals. Summed RSS counts shared pages more than once. CPU totals can miss short-lived children. The peak sampled benchmark client heap was 88.8 MiB.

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
