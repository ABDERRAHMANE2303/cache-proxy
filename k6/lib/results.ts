import { LADDER } from "./config.ts";
import { fetchProxyStats } from "./helpers.ts";

interface Metric {
  values: Record<string, number>;
  thresholds?: Record<string, { ok: boolean }>;
}

interface Summary {
  metrics: Record<string, Metric>;
}

export interface Row {
  step: number;
  throughput: number;
  p50: number;
  p95: number;
  p99: number;
  failedPct: number;
  rejected: number;
  hitPct: number | null;
  hitP95: number | null;
  missP95: number | null;
  broken: string | null; // why the step did not hold; null when it did
}

const holds = (m: Metric) => Object.values(m.thresholds ?? {}).every((t) => t.ok);

function rowFor(metrics: Record<string, Metric>, step: number): Row | null {
  const latency = metrics[`ok_latency{step:${step}}`];
  const failed = metrics[`failed{step:${step}}`];
  if (!latency || !failed) return null; // the test stopped before this step

  const requests = metrics[`http_reqs{step:${step}}`];
  const rejected = metrics[`rejected{step:${step}}`];
  const hit = metrics[`cache_hit{step:${step}}`];
  const hitLatency = metrics[`hit_latency{step:${step}}`];
  const missLatency = metrics[`miss_latency{step:${step}}`];
  const lookups = (hit?.values.passes ?? 0) + (hit?.values.fails ?? 0);
  const throughput = (requests?.values.count ?? 0) / LADDER.stepSeconds;

  let broken: string | null = null;
  if (!holds(latency)) broken = `p95 above ${LADDER.maxP95Ms} ms`;
  else if (!holds(failed)) broken = `failures above ${LADDER.maxErrorRate * 100}%`;
  else if (throughput < step * LADDER.minDelivered)
    broken = `only ${throughput.toFixed(0)} of ${step} req/s delivered`;

  return {
    step,
    throughput,
    p50: latency.values["med"],
    p95: latency.values["p(95)"],
    p99: latency.values["p(99)"],
    failedPct: failed.values.rate * 100,
    rejected: rejected?.values.count ?? 0,
    hitPct: lookups > 0 ? hit.values.rate * 100 : null,
    hitP95: lookups > 0 ? (hitLatency?.values["p(95)"] ?? null) : null,
    missP95: lookups > 0 ? (missLatency?.values["p(95)"] ?? null) : null,
    broken,
  };
}

const ms = (v: number | null) => (v === null ? "-" : (v < 10 ? v.toFixed(1) : v.toFixed(0)) + " ms");
const pct = (v: number | null) => (v === null ? "-" : `${v.toFixed(0)}%`);

const HEAD = ["step", "req/s", "p50", "p95", "p99", "failed", "429s", "hit", "hit p95", "miss p95", "limits"];

function cells(r: Row): string[] {
  return [
    `${r.step}`,
    r.throughput.toFixed(1),
    ms(r.p50),
    ms(r.p95),
    ms(r.p99),
    `${r.failedPct.toFixed(1)}%`,
    `${r.rejected}`,
    pct(r.hitPct),
    ms(r.hitP95),
    ms(r.missP95),
    r.broken ? "BROKEN" : "ok",
  ];
}

interface RunSummary {
  name: string;
  capacity: number | null;
  atCapacity: Row | null;
  brokeAt: { step: number; reason: string | null } | null;
  proxy: {
    hits: number;
    misses: number;
    hitPct: number;
    evictions: number;
    expirations: number;
    size: number;
    capacity: number;
    rejected: number;
  } | null;
}

function verdict(s: RunSummary): string[] {
  const lines = [
    s.capacity === null
      ? `Capacity: below the first step (${LADDER.rates[0]} req/s)`
      : `Capacity: ${s.capacity} req/s (p95 < ${LADDER.maxP95Ms} ms, failures < ${LADDER.maxErrorRate * 100}%)`,
  ];
  if (s.brokeAt) lines.push(`Broke at ${s.brokeAt.step} req/s: ${s.brokeAt.reason}`);
  if (s.proxy) {
    const p = s.proxy;
    lines.push(
      `Proxy: hits=${p.hits} misses=${p.misses} (${p.hitPct.toFixed(1)}% hit) evictions=${p.evictions} ` +
        `expirations=${p.expirations} size=${p.size}/${p.capacity} rejected=${p.rejected}`,
    );
  }
  return lines;
}

function text(rows: Row[], s: RunSummary): string {
  const cell = (t: string) => t.padStart(10);
  const lines = [HEAD.map(cell).join(""), ...rows.map((r) => cells(r).map(cell).join(""))];
  return `\n${lines.join("\n")}\n\n${verdict(s).join("\n")}\n`;
}

// A small static page: the verdict and the ladder table, nothing else
function page(rows: Row[], s: RunSummary): string {
  const th = HEAD.map((h) => `<th>${h}</th>`).join("");
  const tr = rows
    .map((r) => `<tr${r.broken ? ' class="bad"' : ""}>${cells(r).map((c) => `<td>${c}</td>`).join("")}</tr>`)
    .join("");
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${s.name}</title>
<style>
body{font-family:system-ui,sans-serif;margin:2rem}
table{border-collapse:collapse}
th,td{padding:.3rem .8rem;text-align:right;border-bottom:1px solid #ddd}
.bad{background:#fde8e8}
</style></head><body>
<h1>${s.name}</h1>
${verdict(s).map((l) => `<p>${l}</p>`).join("\n")}
<table><tr>${th}</tr>${tr}</table>
</body></html>
`;
}

// Prints the ladder table and writes results/<name>.json (summary), .ladder.json (every step)
// and .html (summary + table). Run k6 from the k6/ folder.
export function summarize(name: string, target: "upstream" | "proxy") {
  return (data: Summary): Record<string, string> => {
    const rows: Row[] = [];
    for (const step of LADDER.rates) {
      const row = rowFor(data.metrics, step);
      if (row === null) break;
      rows.push(row);
    }

    let atCapacity: Row | null = null;
    let broke: Row | null = null;
    for (const row of rows) {
      if (row.broken) {
        broke = row;
        break;
      }
      atCapacity = row;
    }

    const stats = target === "proxy" ? fetchProxyStats() : null;
    const total = stats ? stats.cacheStats.hits + stats.cacheStats.misses : 0;
    const summary: RunSummary = {
      name,
      capacity: atCapacity?.step ?? null,
      atCapacity,
      brokeAt: broke ? { step: broke.step, reason: broke.broken } : null,
      proxy: stats
        ? {
            hits: stats.cacheStats.hits,
            misses: stats.cacheStats.misses,
            hitPct: total > 0 ? (stats.cacheStats.hits / total) * 100 : 0,
            evictions: stats.cacheStats.evictions,
            expirations: stats.cacheStats.expirations,
            size: stats.cacheStats.size,
            capacity: stats.cacheStats.capacity,
            rejected: stats.rejectedRequests,
          }
        : null,
    };

    return {
      stdout: text(rows, summary),
      [`results/${name}.json`]: JSON.stringify(summary, null, 2),
      [`results/${name}.ladder.json`]: JSON.stringify(rows, null, 2),
      [`results/${name}.html`]: page(rows, summary),
    };
  };
}