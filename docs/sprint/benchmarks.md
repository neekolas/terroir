# Performance baseline

**17 December 2026 · [Validation record](validation.md)**

The local build at `2977c24567d96e31bed16efa0c0247d488dfd4c7` passed the correctness checks at the requested size. Five plans overlapped across five workspaces. Two applies on one workspace committed in order. Ten simultaneous viewers read all 50,000 numbered lines, including five forced reconnects. No operation hung. Treat these times as a baseline. The [test plan](testing.md#required-final-performance-baseline) sets no latency threshold.

## How to read the measurements

- **Client.** Apple M4 Max, 16 cores, 64 GiB, macOS arm64. Node 24.22.1, pnpm 10.33.4, Terraform 1.17.3 and Chromium 153.0.8010.12. Local HTTPS used an isolated Worker stack and a shared host daemon with a preinstalled Terraform binary. Zero VM startup time reflects this setup. The hosted samples used two earlier deployments.
- **Method.** Start one clean stack. Record the first observation, warm up once, then repeat three times. OS and edge caches are uncontrolled. “First” does not establish a cold cache. Values are milliseconds unless stated. Use nearest rank, so p95 of three samples is the slowest one. Dashes in the repeats column mark combined cohorts with multiple observations per round. Each viewer shares a run with its peers. A small cohort describes this run only.
- **Work.** Seed 100 workspaces, including 50 tag matches. Use `terraform_data`, exact-length synthetic Terraform v4 state and a numbered UTF-8 fixture of 850,000 bytes in a 123,756-byte configuration archive. No external provider work. Local login uses a synthetic Access identity and excludes human waiting. Count only direct harness requests. Terraform, Chromium and internal storage calls are outside that count.
- **Checks.** API push includes lock, upload preparation and unlock. Pull includes metadata, transfer and byte digest validation. The CLI can rewrite formatting. Check lineage, expected serial and the SHA-256 of resource attributes. Use client monotonic time for requests and server intervals for run phases. Polling can delay the observed result. Verify the second apply was waiting before the first completed, check both state versions in order and read the final output. Limit each local run to eight minutes, the separate browser stream to two minutes and each stack to 12,000 direct calls. Remove all test workspaces after each sample.

## Local results

**Loopback** at `2977c24567` · 112 seconds · 3198 direct calls · 0 errors · 0 retries

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Terraform login | 227 | 219, 236, 222 | 3 | 222 | 236 |
| Terraform init | 75 | 326, 322, 324 | 3 | 324 | 326 |
| List 100 workspaces | 80 | 112, 111, 121 | 3 | 112 | 121 |
| List 50 tag matches | 42 | 42, 44, 73 | 3 | 44 | 73 |
| Read one workspace | 11 | 16, 12, 12 | 3 | 12 | 16 |
| API push 1 MiB | 132 | 99, 118, 104 | 3 | 104 | 118 |
| API pull 1 MiB | 51 | 45, 43, 44 | 3 | 44 | 45 |
| CLI push 1 MiB | 316 | 299, 309, 314 | 3 | 309 | 314 |
| CLI pull 1 MiB | 113 | 110, 116, 123 | 3 | 116 | 123 |
| API push 16 MiB | 633 | 603, 625, 663 | 3 | 625 | 663 |
| API pull 16 MiB | 140 | 165, 168, 152 | 3 | 165 | 168 |
| CLI push 16 MiB | 2,322 | 2,232, 2,299, 2,292 | 3 | 2,292 | 2,299 |
| CLI pull 16 MiB | 428 | 417, 408, 408 | 3 | 408 | 417 |
| Batch of five plans | 1,437 | 1,410, 1,438, 1,451 | 3 | 1,438 | 1,451 |
| Stream and verify archive | 4,198 | 3,963, 3,880, 3,961 | 3 | 3,961 | 3,963 |
| Two serialized applies | 7,039 | 7,040, 7,053, 7,058 | 3 | 7,053 | 7,058 |

### Median throughput in MiB/s for warm operations

| State | API push | API pull | CLI push | CLI pull |
| --- | ---: | ---: | ---: | ---: |
| 1 MiB | 9.57 | 22.54 | 3.24 | 8.65 |
| 16 MiB | 25.58 | 97.16 | 6.98 | 39.25 |

### Direct repeated requests in milliseconds

| Operation | Warm n | p50 | p95 |
| --- | ---: | ---: | ---: |
| list.page | 15 | 22 | 28 |
| filter.page | 9 | 14 | 46 |
| workspace.read | 3 | 12 | 16 |
| run.create | 24 | 87 | 98 |
| run.poll | 109 | 25 | 49 |
| log.read | 1395 | 56 | 95 |

### Plan timing in milliseconds

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Queue | 156, 155, 155, 154, 154 | — | 15 | 164 | 167 |
| Runner startup | 0.00, 0.00, 0.00, 0.00, 0.00 | — | 15 | 0.00 | 0.00 |
| Verify binary | 27, 29, 28, 24, 29 | — | 15 | 24 | 25 |
| Initialize | 185, 223, 185, 185, 195 | — | 15 | 195 | 235 |
| Execute | 313, 296, 295, 295, 290 | — | 15 | 297 | 316 |
| First log byte | 609, 580, 608, 609, 609 | — | 15 | 605 | 609 |
| Terminal status | 1,370, 1,370, 1,372, 1,371, 1,371 | — | 15 | 1,384 | 1,410 |

### Signed HTTP delivery in milliseconds

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| First log byte | 506, 589, 590, 591, 591, 591, 590, 591, 589, 589 | — | 30 | 624 | 695 |
| Catch up after reconnect | 1,194, 1,231, 1,221, 1,221, 1,222 | — | 15 | 1,126 | 1,138 |
| Last byte | 3,832, 3,843, 3,870, 3,880, 3,852, 3,611, 3,590, 3,578, 3,601, 3,621 | — | 30 | 2,963 | 3,668 |
| First applied to second planning | 3,424 | 3,431, 3,433, 3,426 | 3 | 3,431 | 3,433 |

### Browser timing in milliseconds

| Measurement | First | Three repeats | Warm n | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| List ready | 230 | 218, 124, 119 | 3 | 124 | 218 |
| Filter | 43, 33, 33, 33, 34 | — | 15 | 33 | 40 |
| First archived line | 212 | 215, 217, 217 | 3 | 217 | 217 |
| Archive complete | 286 | 290, 291, 292 | 3 | 291 | 292 |
| Jump to match | 34, 32, 14 | — | 9 | 31 | 37 |

The five rounds covered 40 runs and 50 phases. All five planning intervals overlapped for at least 852 ms in every round. Same-workspace applies spent part of each round waiting for the next five-second admission check. The first run’s `applied` timestamp precedes the second run’s `planning` timestamp in all 5 pairs.

Each live HTTP reader reassembled byte ranges, verified framing, UTF-8, every sequence and the complete digest against an archived replay. Each round included five reconnects. The UI sample used the workspace directory, filters, archived log and jumps to individual matches.

## Ten live browsers

A separate stack at the same revision recorded 332 direct requests. Ten Chromium contexts watched one new run over WebSockets. Five connections were interrupted. All readers matched the archive digest and the sequence through line 50,000. The relay acknowledged 26 consecutive appends. The first took 654 ms. This is a single cohort.

| Observation in milliseconds | n | Min | p50 | p95 |
| --- | ---: | ---: | ---: | ---: |
| First append acknowledged to visible line | 10 | 31.9 | 42.7 | 78.3 |
| First socket bytes to visible line | 10 | 2.1 | 2.4 | 12.9 |
| Disconnected to resumed | 5 | 546.3 | 547.7 | 548.8 |
| Page start to complete display | 10 | 2,689.0 | 2,689.9 | 2,691.3 |

The first interval starts when the local relay observed the first append acknowledgement. The exact server publication instant was unavailable. Each page used a clock offset from the lowest round trip of five samples. The largest selected round trip was 0.59 ms. Visibility is a DOM observation. It excludes hardware display latency.

The ten live views reported 0 long tasks and 0 gaps over 34 ms in 1,584 animation callbacks. List and archive views reported 0 long tasks and 0 such gaps. Callback gaps are a proxy. Compositor frame drops were unavailable. Peak reported JavaScript heap for one live page was 30.4 MiB. Browser heap values may be rounded.

### Local resource use

| Process tree | Samples | Peak summed RSS in GiB | CPU seconds | Worker CPU seconds | Browser CPU seconds |
| --- | ---: | ---: | ---: | ---: | ---: |
| Main exercise | 445 | 3.09 | 77.5 | 48.4 | 4.9 |
| Ten live browsers | 41 | 4.57 | 16.9 | 6.4 | 6.0 |

Sampled the workload process tree at approximately 250 ms intervals. Summed RSS counts shared pages more than once. CPU totals can miss short-lived children. The peak sampled benchmark client heap was 85.1 MiB.

## Hosted CLI rehearsal

The [release rehearsal at `1423f2a`](validation.md#release-rehearsal-at-1423f2a) used stock Terraform 1.17.3 against a disposable Cloudflare deployment. Each time below is one client observation. The harness supplied `yes` at the interactive prompt. Timings include network round trips and CLI polling. No percentiles or cache assumptions apply.

| CLI operation | Elapsed ms |
| --- | ---: |
| Initialize the cloud workspace | 1,066 |
| Speculative plan | 29,310 |
| Save a plan | 19,618 |
| Show the saved plan as text | 1,881 |
| Show the saved plan as JSON | 2,070 |
| Interactive apply | 37,644 |
| Reject the stale saved plan | 2,049 |
| Destroy | 40,673 |
| Initialize with `hashicorp/random` 3.1.0 | 3,383 |
| Interactive apply with that provider | 48,568 |
| Verify no changes with that provider | 23,891 |

In another workspace, creating a state version and uploading 16,778,288 bytes took 16,881 ms. With compute offline, recovery took 3,025 ms for the 1,686-byte snapshot and 1,590 ms for the larger one. Both snapshots matched the originals. A single observation per size cannot establish a throughput trend.

## Earlier Cloudflare sample

The isolated HTTPS deployment ran `605ee17`. The benchmark checkout at `78c4f38` had the same control plane. These measurements cover the deployed API and storage path. The deployment did not run the full browser or parallel workload. The [GitHub plan](validation.md#earlier-deployment-and-github-oidc) provides a separate single container observation. The client did not capture server region, tier, CPU, internal storage operation counts or charges. No cost estimate is available.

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
