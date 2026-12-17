// Sensitivities: the ladder through the proxy (cache + limiter that never rejects)
// run once per scale: k6 run -e KEY_SCALE=0.5 ..., then 1, then 3
// proxy: --cache-proxy.rate-limiter.max-requests=1000000

import { KEY_SCALE, nextRequest } from "../lib/config.ts";
import { proxyGet } from "../lib/helpers.ts";
import { buildLadder, currentStep, record } from "../lib/ladder.ts";
import { summarize } from "../lib/results.ts";

export const options = buildLadder();

export default function (): void {
  const step = currentStep();
  record(proxyGet(nextRequest(), step), step);
}

export const handleSummary = summarize(`sensitivities-x${KEY_SCALE}`, "proxy");