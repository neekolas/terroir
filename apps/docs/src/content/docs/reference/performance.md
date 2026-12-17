---
title: Performance baseline
description: See what 100 workspaces, five concurrent plans and ten live viewers cost in a local run and which operations were measured on Cloudflare.
---

The 17 December 2026 local exercise covered **100 workspaces, five simultaneous plans and ten viewers reading 50,000 log lines**. All viewers received the exact archive bytes, including five forced reconnects. Two applies in the same workspace committed in order. No operation hung.

These measurements describe one setup. Correctness failures and hangs block validation. There is no latency target.

## Local operations

The application at `7f010a9` ran on an Apple M4 Max with 64 GiB of memory, local HTTPS, a shared runner and a preinstalled Terraform 1.17.3 binary. The configuration used `terraform_data` without external provider work.

Times are milliseconds. The first request can use existing caches. After a warm-up, three repeats give a median and a nearest-rank p95. With only three measurements the p95 is the slowest repeat.

| Operation | First | Warm p50 | Warm p95 |
| --- | ---: | ---: | ---: |
| CLI login with synthetic identity | 222 | 224 | 225 |
| CLI initialization | 76 | 323 | 335 |
| List 100 workspaces | 75 | 118 | 133 |
| Render workspace list | 228 | 127 | 130 |
| Push 16 MiB via API | 622 | 639 | 643 |
| Pull and verify 16 MiB via API | 151 | 140 | 152 |
| Complete five parallel plans | 1,455 | 1,467 | 1,471 |
| Complete two serialized applies | 7,092 | 7,068 | 7,073 |

All five plans overlapped for at least 859 ms in every round. The warm median time to the first plan log byte was 602 ms across 15 plans.

## Ten live viewers

Ten Chromium contexts watched the same run. The local relay measured the first append acknowledgement. Visibility is the time the page showed a line in the DOM. Each viewer compared its stream with the complete archived log.

| Browser observation | Samples | p50 in ms | p95 in ms |
| --- | ---: | ---: | ---: |
| First append acknowledged to visible line | 10 | 59.1 | 69.0 |
| First socket bytes to visible line | 10 | 3.6 | 13.5 |
| Disconnect to resumed stream | 5 | 546.1 | 549.7 |
| Page start to complete log | 10 | 2,699.7 | 2,700.6 |

The main exercise recorded 3,221 direct calls. The separate live browser exercise recorded 332 calls. Both finished without errors or retries. Peak summed resident memory was 3.12 GiB and 4.52 GiB, respectively. Those process trees include the client and can count shared memory more than once.

## Earlier Cloudflare deployment

An isolated deployment at `605ee17` used real Worker and storage bindings. The hosted exercise measured 418 direct API requests with zero errors or retries. It did not run the full parallel plan or browser workload.

| Operation | Warm p50 in ms | Warm p95 in ms |
| --- | ---: | ---: |
| List 100 workspaces | 2,345 | 2,368 |
| Read one workspace | 307 | 326 |
| Push 16 MiB via API | 16,949 | 17,257 |
| Pull and verify 16 MiB via API | 2,244 | 5,288 |

A separate 95 MiB limit check uploaded in 87.287 seconds and downloaded in 3.395 seconds. The bytes matched. A separate GitHub Actions plan took 16.27 seconds, including 4.583 seconds of runner startup. Allow for container startup and network transfer when estimating hosted performance.

For raw repeat values, phase timings, CPU samples and methodology, see the [benchmark record](https://github.com/neekolas/terroir/blob/main/docs/sprint/benchmarks.md). Check the [release limitations](/reference/compatibility/) before planning production capacity.
