import http from "k6/http";
import { PAYCORE_URL, PROXY_URL, REQUEST_TIMEOUT } from "./config.ts";
import type { Call } from "./config.ts";

export function upstreamGet(call: Call, step: string) {
  return http.get(`${PAYCORE_URL}${call.path}`, {
    tags: { name: call.name, step },
    timeout: REQUEST_TIMEOUT,
  });
}

export function proxyGet(call: Call, step: string) {
  return http.get(`${PROXY_URL}/proxy${call.path}`, {
    tags: { name: call.name, step },
    timeout: REQUEST_TIMEOUT,
  });
}

export interface ProxyStats {
  rejectedRequests: number;
  cacheStats: {
    hits: number;
    misses: number;
    evictions: number;
    expirations: number;
    capacity: number;
    size: number;
  };
}

// The proxy's own counters at the end of the run; null if it cannot be reached
export function fetchProxyStats(): ProxyStats | null {
  try {
    const res = http.get(`${PROXY_URL}/cache/stats`, { timeout: "5s" });
    if (res.status !== 200) return null;
    return res.json() as unknown as ProxyStats;
  } catch {
    return null;
  }
}