import exec from "k6/execution";
import { Counter, Rate, Trend } from "k6/metrics";
import type { Options } from "k6/options";
import { LADDER } from "./config.ts";

const okLatency = new Trend("ok_latency", true);
const hitLatency = new Trend("hit_latency", true);
const missLatency = new Trend("miss_latency", true);
const failed = new Rate("failed");
const cacheHit = new Rate("cache_hit");
const rejected = new Counter("rejected");

interface Reply {
  status: number;
  timings: { duration: number };
  headers: { [name: string]: string };
}

// Which step the test is in right now ("warmup" or the step's rate), from the elapsed time.
// Every request and metric sample carries it as the `step` tag.
export function currentStep(): string {
  const { rates, stepSeconds, warmup } = LADDER;
  const elapsed = (Date.now() - exec.scenario.startTime) / 1000;
  if (elapsed < warmup.seconds) return "warmup";
  const i = Math.floor((elapsed - warmup.seconds) / stepSeconds);
  return String(rates[Math.min(i, rates.length - 1)]);
}

// 200 -> latency (and hit or miss when the proxy says so), 429 -> rejected, anything else -> failed
export function record(res: Reply, step: string): void {
  const tags = { step };
  if (res.status === 200) {
    const ms = res.timings.duration;
    okLatency.add(ms, tags);
    failed.add(false, tags);
    const xCache = res.headers["X-Cache"];
    if (xCache === "HIT") {
      cacheHit.add(true, tags);
      hitLatency.add(ms, tags);
    } else if (xCache === "MISS") {
      cacheHit.add(false, tags);
      missLatency.add(ms, tags);
    }
  } else if (res.status === 429) {
    rejected.add(1, tags);
  } else {
    failed.add(true, tags);
  }
}

// A warm-up, then the rate jumps step by step inside one scenario. A step that breaks the
// limits aborts the test: the capacity is the last step that passed.
export function buildLadder(): Pick<Options, "scenarios" | "thresholds" | "summaryTrendStats"> {
  const { rates, stepSeconds, rampSeconds, warmup, maxP95Ms, maxErrorRate, preAllocatedVUs, maxVUs } = LADDER;

  const stages = [{ duration: `${warmup.seconds}s`, target: warmup.rate }];
  for (const rate of rates) {
    stages.push({ duration: `${rampSeconds}s`, target: rate });
    stages.push({ duration: `${stepSeconds - rampSeconds}s`, target: rate });
  }

  const thresholds: NonNullable<Options["thresholds"]> = {};
  for (const rate of rates) {
    const step = String(rate);
    thresholds[`ok_latency{step:${step}}`] = [{ threshold: `p(95)<${maxP95Ms}`, abortOnFail: true }];
    thresholds[`failed{step:${step}}`] = [{ threshold: `rate<${maxErrorRate}`, abortOnFail: true }];

    // always true: they only make k6 keep these per-step figures for results.ts
    thresholds[`http_reqs{step:${step}}`] = ["count>=0"];
    thresholds[`rejected{step:${step}}`] = ["count>=0"];
    thresholds[`cache_hit{step:${step}}`] = ["rate>=0"];
    thresholds[`hit_latency{step:${step}}`] = ["med>=0"];
    thresholds[`miss_latency{step:${step}}`] = ["med>=0"];
  }

  return {
    scenarios: {
      ladder: {
        executor: "ramping-arrival-rate",
        startRate: warmup.rate,
        timeUnit: "1s",
        preAllocatedVUs,
        maxVUs,
        stages,
      },
    },
    thresholds,
    summaryTrendStats: ["avg", "min", "med", "max", "p(90)", "p(95)", "p(99)"],
  };
}