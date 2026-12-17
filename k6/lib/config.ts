import { md5 } from "k6/crypto";

export const PAYCORE_URL = __ENV.PAYCORE_URL ?? "http://localhost:8000";
export const PROXY_URL = __ENV.PROXY_URL ?? "http://localhost:8081";
export const REQUEST_TIMEOUT = "10s";

// Multiplies the number of distinct URLs in the workload (see MIX)
export const KEY_SCALE = Number(__ENV.KEY_SCALE ?? 1);

// The load ladder, identical for every run.
// One ramping-arrival-rate scenario: the rate jumps to the next step and holds.
export const LADDER = {
  rates: [50, 100, 150, 200, 300, 400, 600, 800, 1200], // requests per second
  stepSeconds: 20, // includes the ramp to the step's rate
  rampSeconds: 2,
  warmup: { rate: 50, seconds: 60 },
  maxP95Ms: 1000,
  maxErrorRate: 0.01,
  minDelivered: 0.95, // a step must deliver at least this share of its rate
  preAllocatedVUs: 200,
  maxVUs: 2000, // the pool k6 may grow into; running out shows as dropped iterations
};

// Seed data sizes (PayCore benchmark fixture)
const PAYMENTS = 1000000;
const CUSTOMERS = 10000;
const MERCHANTS = 1000;

// Seed ids are md5('<prefix>-<n>')::uuid, so they can be rebuilt here
function toUuid(hex: string): string {
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20)}`
  );
}
const paymentId = (n: number) => toUuid(md5(`paycore-benchmark-payment-${n}`, "hex"));
const customerId = (n: number) => toUuid(md5(`paycore-benchmark-customer-${n}`, "hex"));
const merchantId = (n: number) => toUuid(md5(`paycore-benchmark-merchant-${n}`, "hex"));

// The workload: one row per kind of request.
// weight = share of the traffic, keys = number of distinct URLs of that kind
const LIST_PATHS = [
  "/api/merchants",
  "/api/merchants?category=RESTAURANT",
  "/api/merchants?status=INACTIVE",
  "/api/customers?status=INACTIVE",
];

interface Kind {
  name: string;
  weight: number;
  keys: number;
  url: (i: number) => string;
}

function scaled(base: number, limit: number): number {
  return Math.min(Math.max(1, Math.round(base * KEY_SCALE)), limit);
}

const MIX: Kind[] = [
  { name: "lists", weight: 10, keys: LIST_PATHS.length, url: (i) => LIST_PATHS[i] },
  { name: "merchant-by-id", weight: 10, keys: scaled(400, MERCHANTS), url: (i) => `/api/merchants/${merchantId(i + 1)}` },
  { name: "customer-by-id", weight: 10, keys: scaled(800, CUSTOMERS), url: (i) => `/api/customers/${customerId(i + 1)}` },
  { name: "payment-by-id", weight: 20, keys: scaled(1500, PAYMENTS), url: (i) => `/api/payments/${paymentId(i + 1)}` },
  { name: "payment-transactions", weight: 15, keys: scaled(1000, PAYMENTS), url: (i) => `/api/payments/${paymentId(i + 1)}/transactions` },
  { name: "customer-payments", weight: 20, keys: scaled(500, CUSTOMERS), url: (i) => `/api/payments?customerId=${customerId(i + 1)}` },
  { name: "merchant-payments", weight: 15, keys: scaled(250, MERCHANTS), url: (i) => `/api/payments?merchantId=${merchantId(i + 1)}` },
];

const TOTAL_WEIGHT = MIX.reduce((sum, kind) => sum + kind.weight, 0);

function randInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

// 80% of the requests go to the first 20% of the keys
function skewedIndex(size: number): number {
  const hot = Math.max(1, Math.floor(size * 0.2));
  if (hot >= size) return randInt(0, size - 1);
  return Math.random() < 0.8 ? randInt(0, hot - 1) : randInt(hot, size - 1);
}

function pickKind(): Kind {
  let dart = Math.random() * TOTAL_WEIGHT;
  for (const kind of MIX) {
    if (dart < kind.weight) return kind;
    dart -= kind.weight;
  }
  return MIX[MIX.length - 1];
}

export interface Call {
  name: string;
  path: string;
}

export function nextRequest(): Call {
  const kind = pickKind();
  return { name: kind.name, path: kind.url(skewedIndex(kind.keys)) };
}