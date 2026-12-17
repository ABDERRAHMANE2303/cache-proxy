// Baseline: the ladder on PayCore directly (no proxy)

import { nextRequest } from "../lib/config.ts";
import { upstreamGet } from "../lib/helpers.ts";
import { buildLadder, currentStep, record } from "../lib/ladder.ts";
import { summarize } from "../lib/results.ts";

export const options = buildLadder();

export default function (): void {
  const step = currentStep();
  record(upstreamGet(nextRequest(), step), step);
}

export const handleSummary = summarize("baseline", "upstream");