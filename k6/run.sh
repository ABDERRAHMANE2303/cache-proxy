#!/usr/bin/env bash
# Usage: ./run.sh <01|02|all>...
#   01  baseline: PayCore directly
#   02  sensitivities: proxy at KEY_SCALE 0.5, 1, 3
#   SKIP_BUILD=1 reuses the existing jar
# Each run is also monitored (monitor.sh): results/<name>.resources.json

set -uo pipefail

K6_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$K6_DIR")"
JAR="$ROOT_DIR/target/cache-proxy-0.0.1-SNAPSHOT.jar"
export PAYCORE_URL="${PAYCORE_URL:-http://localhost:8000}"
export PROXY_URL="${PROXY_URL:-http://localhost:8081}"
PROXY_PID=""
source "$K6_DIR/monitor.sh"

stop_proxy() {
  if [[ -n "$PROXY_PID" ]] && kill -0 "$PROXY_PID" 2>/dev/null; then
    kill "$PROXY_PID"
    wait "$PROXY_PID" 2>/dev/null
  fi
  PROXY_PID=""
}
cleanup() {
  monitor_stop
  stop_proxy
}
trap cleanup EXIT
trap 'exit 130' INT TERM

start_proxy() {
  if curl -s -o /dev/null --max-time 2 "$PROXY_URL/actuator/health"; then
    echo "ERROR: something already answers on $PROXY_URL"
    return 1
  fi
  java -jar "$JAR" --cache-proxy.upstream.base-url="$PAYCORE_URL" "$@" >/tmp/cache-proxy.log 2>&1 &
  PROXY_PID=$!
  for _ in $(seq 1 60); do
    curl -sf -o /dev/null "$PROXY_URL/actuator/health" && return 0
    kill -0 "$PROXY_PID" 2>/dev/null || break
    sleep 1
  done
  echo "ERROR: the proxy did not start, see /tmp/cache-proxy.log"
  stop_proxy
  return 1
}

# run_k6 <script> [KEY_SCALE]   (the script writes results/<name>.json, .ladder.json, .html;
# the monitor writes results/<name>.resources.json)
run_k6() {
  local name="$1"
  [[ -n "${2:-}" ]] && name="$1-x$2"
  echo
  echo "=== $name ==="
  monitor_start "$name"
  KEY_SCALE="${2:-1}" k6 run "scripts/$1.ts"
  monitor_stop
}

phase_01() {
  run_k6 baseline
}

phase_02() {
  for scale in 0.5 1 3; do
    start_proxy --cache-proxy.rate-limiter.max-requests=1000000 || return
    run_k6 sensitivities "$scale"
    stop_proxy
  done
}

if [[ $# -eq 0 ]]; then
  echo "Usage: ./run.sh <01|02|all>..."
  exit 1
fi
PHASES=("$@")
[[ "$1" == "all" ]] && PHASES=(01 02)

command -v k6 >/dev/null || { echo "ERROR: k6 is not installed"; exit 1; }
curl -s -o /dev/null --max-time 10 "$PAYCORE_URL/api/merchants" || { echo "ERROR: PayCore does not answer on $PAYCORE_URL"; exit 1; }

cd "$K6_DIR" && mkdir -p results

if [[ "${SKIP_BUILD:-0}" != "1" && "${PHASES[*]}" != "01" ]]; then
  echo "Building the proxy..."
  (cd "$ROOT_DIR" && mvn -q clean package -DskipTests) || { echo "ERROR: build failed"; exit 1; }
fi

for p in "${PHASES[@]}"; do
  "phase_$p" || echo "phase $p did not complete"
done
echo
echo "Done. Results are in $K6_DIR/results (exit code 99 from k6 means a step broke the limits, which is expected)"