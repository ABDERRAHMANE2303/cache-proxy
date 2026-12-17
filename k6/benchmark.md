# k6 benchmarks

These benchmarks measure the **impact** of the cache proxy, not its correctness (unit and integration tests cover that).

## Approach

1. **Baseline: find what PayCore can sustain.** An open-model load ladder raises the request rate step by step. Each step has its own limits; when one is broken the test stops. The capacity is the last step that passed.
2. **Sensitivities: repeat the same ladder through the proxy** at different key-space sizes (`KEY_SCALE` 0.5, 1, 3). The key-space size drives the hit ratio, so this shows how the benefit of the cache changes with it.

Everything else is identical between runs (same workload, same ladder), so the only variables are the target and the number of distinct URLs.

| Phase | Script | Target | Proxy settings |
| --- | --- | --- | --- |
| 01 | `baseline.ts` | PayCore directly (`:8000`) | none |
| 02 | `sensitivities.ts` | proxy (`:8081`), cache and limiter | `max-requests=1000000`, `KEY_SCALE` = 0.5, 1, 3 |

The limiter is part of the proxy but its limit is never reached, so it is not tested separately here (unit tests cover it). All virtual users share one IP, so multi-IP load is not worth adding at these rates.

## The ladder (`lib/ladder.ts`)

- **Open model:** requests arrive at a fixed rate whatever the server does, so overload shows up as latency and errors instead of being hidden. The rate is the setting; k6 takes virtual users from its pool as needed.
- **One scenario** (`ramping-arrival-rate`): the rate jumps to the next step and holds. Nothing restarts between steps.
- **Warm-up first:** 60 s at 50 req/s, excluded from the limits. It warms Postgres and fills the cache.
- **Steps:** 50, 100, 150, 200, 300, 400, 600, 800, 1200 req/s, 20 s each, the first 2 s being the ramp to the new rate (see `LADDER` in `lib/config.ts`).
- **Step tag:** each request is tagged with the step it was sent in (computed from the elapsed time), so every figure can be read per step.
- **Stop conditions, per step:** p95 of successful requests above 1000 ms, or failure rate above 1%. k6 then aborts and exits with code 99. That is expected: it means the breaking point was reached.
- **Delivered load:** a step also counts as broken if fewer than 95% of its requests were delivered (k6 ran out of virtual users or the server stalled). This is checked at the end, not during the run.
- **What counts as what** (`record()`): a `200` feeds `ok_latency`, a `429` is counted in `rejected` and is not an error, anything else (including timeouts) is a failure.
- **Timeouts:** requests time out after 10 s, so a stalled server shows up as failures quickly.

## The workload (`lib/config.ts`)

One definition shared by every run: a weighted mix of endpoint kinds, each with a number of distinct URLs and 80/20 popularity (80% of requests go to the 20% hottest URLs).

| Kind | Weight | Distinct URLs |
| --- | --- | --- |
| lists | 10% | 4 |
| merchant by id | 10% | 400 |
| customer by id | 10% | 800 |
| payment by id | 20% | 1500 |
| payment transactions | 15% | 1000 |
| customer payments | 20% | 500 |
| merchant payments | 15% | 250 |

At the default scale the hot URLs (about 890) fit in the cache (capacity 1000). `KEY_SCALE` multiplies the number of URLs.

## Results

Each run writes three files to `results/`:

| File | Content |
| --- | --- |
| `<name>.json` | The summary: capacity, the step at capacity (throughput, p50/p95/p99, hit ratio, hit and miss p95), the step that broke and why, and the proxy's final counters (hits, misses, evictions, expirations, size, rejected) |
| `<name>.ladder.json` | Every step, for deeper analysis |
| `<name>.html` | The summary and the ladder table, nothing else |
| `<name>.resources.json` | CPU (% of the whole machine) and RAM (MB) of PayCore, the proxy, k6 and PostgreSQL, plus other, iowait, idle, swap, CPU frequency and temperature, from `monitor.sh` |

Names: `baseline`, `sensitivities-x0.5`, `sensitivities-x1`, `sensitivities-x3`. The same table is printed at the end of the run.

What to compare:

- Capacity (last passing step) per run, and latency at the same offered load
- Hit ratio and the share of requests that never reach PayCore
- Proxy overhead: miss latency vs direct latency
- CPU and memory per process (k6, proxy, PayCore, PostgreSQL), per run: `<name>.resources.json`

Rule of thumb for reading the results: the proxy's capacity is about PayCore's capacity divided by the miss ratio, so it falls towards the baseline as misses grow.

## Project layout

```
k6/
├── run.sh                  # runs the phases, starting a fresh proxy for each
├── monitor.sh              # CPU and memory sampling, sourced by run.sh
├── lib/
│   ├── config.ts           # targets, ladder parameters, workload
│   ├── ladder.ts           # metrics, record(), the ramping scenario and limits
│   ├── helpers.ts          # request wrappers, proxy stats fetch
│   └── results.ts          # end-of-test table, capacity, summary / ladder json, html
├── scripts/
│   ├── baseline.ts
│   └── sensitivities.ts
└── results/                # <name>.json, <name>.ladder.json, <name>.html per run
```

## Running

```bash
./k6/run.sh all             # both phases
./k6/run.sh 01              # baseline only
./k6/run.sh 02              # sensitivities (three runs)
SKIP_BUILD=1 ./k6/run.sh 02 # reuse the existing jar
```

PayCore must already be running. `run.sh` starts and stops the proxy for each run, so every run starts with an empty cache and limiter. k6 must run from the `k6/` folder (`run.sh` does this) with `results/` existing.

## Resource monitoring (`monitor.sh`)

Sampled once a second while k6 runs (warm-up included in the averages).

- **CPU** is a share of the whole machine (all logical CPUs = 100%), from `/proc/stat` and each process's own CPU ticks, so the groups, `other`, `iowait` and `idle` add up to 100%. `other` is everything that is not one of the four groups.
- **Groups:** `paycore` (the process listening on its port), `proxy`, `k6`, `postgres` (every process of the `postgres` user; PostgreSQL in Docker is not seen).
- **RAM** in MB, PSS when readable, otherwise RSS (the `basis` field says which). PostgreSQL is usually `rss`, which counts shared memory once per backend, so read it as an upper bound.
- **System:** lowest available memory, swap used at start and end, average and minimum CPU frequency and peak package temperature (to spot throttling).

## Test environment

- Machine: Intel i7-1280P, 32 GB RAM, Ubuntu, default Linux scheduling
- Everything (k6, proxy, PayCore, PostgreSQL) on one machine: loopback, no network latency
- PayCore data: 10,000 customers, 1,000 merchants, 1,000,000 payments
- PayCore: plain PostgreSQL, no indexes on foreign keys, Hikari pool size 30
- Runs repeated: ___

## Known limits

- k6 and the system under test share the machine, so near the top they compete for CPU.
- A passing step is not proof of sustainable capacity: steps are short (20 s), so repeat runs.
- Loopback latencies are lower than over a network: compare runs with each other.
- Steps shorter than the cache TTL (60 s) do not see expirations on their own; the warm-up and earlier steps do.