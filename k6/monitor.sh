#!/usr/bin/env bash
# Resource monitor, sourced by run.sh.
#   monitor_start <name>   start sampling (once a second) in the background
#   monitor_stop           stop, write results/<name>.resources.json and print a table
#
# Groups: paycore (the process listening on PAYCORE_URL's port), proxy ($PROXY_PID),
#         k6, postgres (every process of the user "postgres").
# CPU is the share of the WHOLE machine (all logical CPUs = 100%), from /proc/stat and the
# processes' own CPU ticks, so groups + other + iowait + idle add up to 100%.
# RAM is in MB: PSS when readable, otherwise RSS (the json says which; PSS of postgres
# needs root, and summed RSS over its backends counts shared memory several times).
# Averages cover the whole run, warm-up included.

MON_PID=""
MON_NAME=""
MON_FILE=""
MON_GROUPS=(paycore proxy k6 postgres)
PAYCORE_PORT=""
KB=0
BASIS=pss

_mon_pids() { # <group>: the pids of the group, one per line
  case "$1" in
    paycore) ss -ltnp sport = ":$PAYCORE_PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u ;;
    proxy) [[ -n "${PROXY_PID:-}" ]] && echo "$PROXY_PID" ;;
    k6) pgrep -x k6 ;;
    postgres) pgrep -u postgres ;;
  esac
}

_mon_mem() { # <pid>: sets KB (and BASIS = pss or rss)
  local k v _
  KB=""
  BASIS=pss
  { while read -r k v _; do [[ $k == Pss: ]] && { KB=$v; break; }; done < "/proc/$1/smaps_rollup"; } 2>/dev/null
  if [[ -z "$KB" ]]; then
    BASIS=rss
    { while read -r k v _; do [[ $k == VmRSS: ]] && { KB=$v; break; }; done < "/proc/$1/status"; } 2>/dev/null
  fi
  KB=${KB:-0}
}

# One tab-separated row per second:
# time busy iowait mem_avail_kb swap_used_kb freq_mhz temp_c, then per group: cpu mem_kb basis
# (cpu, busy and iowait are in hundredths of a percent of the machine)
_mon_sample_loop() { # <samples file>
  local out="$1" g pid line stat rest cur d ticks kb_sum basis cpu_h
  local user nice system idle iowait irq softirq steal _
  local total dtotal didle dio busy_h io_h
  local t_prev=0 idle_prev=0 io_prev=0 first=1
  local k v avail st sf freq sum n z tz temp_c f
  local -a fa
  local -A prev=()

  tz=""
  for z in /sys/class/thermal/thermal_zone*; do
    [[ -r $z/type ]] || continue
    read -r v < "$z/type"
    [[ $v == x86_pkg_temp ]] && { tz="$z/temp"; break; }
  done

  while :; do
    read -r _ user nice system idle iowait irq softirq steal _ < /proc/stat
    total=$((user + nice + system + idle + iowait + irq + softirq + steal))
    dtotal=$((total - t_prev))
    didle=$((idle - idle_prev))
    dio=$((iowait - io_prev))
    t_prev=$total
    idle_prev=$idle
    io_prev=$iowait

    line=""
    for g in "${MON_GROUPS[@]}"; do
      ticks=0
      kb_sum=0
      basis="-"
      for pid in $(_mon_pids "$g"); do
        { stat=$(<"/proc/$pid/stat"); } 2>/dev/null || continue
        rest=${stat##*) }
        read -ra fa <<<"$rest"
        cur=$((fa[11] + fa[12])) # utime + stime
        if [[ -n "${prev[$pid]:-}" ]]; then
          d=$((cur - prev[$pid]))
        elif ((first)); then
          d=0 # already running when sampling began: count only what comes next
        else
          d=$cur # started during the run
        fi
        prev[$pid]=$cur
        ((d < 0)) && d=0
        ticks=$((ticks + d))
        _mon_mem "$pid"
        kb_sum=$((kb_sum + KB))
        if [[ $BASIS == rss ]]; then basis=r; elif [[ $basis != r ]]; then basis=p; fi
      done
      cpu_h=$((dtotal > 0 ? ticks * 10000 / dtotal : 0))
      line+="${cpu_h}"$'\t'"${kb_sum}"$'\t'"${basis}"$'\t'
    done

    if ((first || dtotal <= 0)); then
      first=0
      sleep 1
      continue
    fi
    busy_h=$(((dtotal - didle - dio) * 10000 / dtotal))
    io_h=$((dio * 10000 / dtotal))

    avail=0 st=0 sf=0
    while read -r k v _; do
      case $k in
        MemAvailable:) avail=$v ;;
        SwapTotal:) st=$v ;;
        SwapFree:) sf=$v ;;
      esac
    done < /proc/meminfo

    sum=0 n=0
    for f in /sys/devices/system/cpu/cpu[0-9]*/cpufreq/scaling_cur_freq; do
      [[ -r $f ]] || continue
      read -r v < "$f"
      sum=$((sum + v))
      n=$((n + 1))
    done
    freq=$((n > 0 ? sum / n / 1000 : 0))

    temp_c=0
    if [[ -n $tz ]]; then
      read -r v < "$tz"
      temp_c=$((v / 1000))
    fi

    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$EPOCHSECONDS" "$busy_h" "$io_h" "$avail" \
      "$((st - sf))" "$freq" "$temp_c" "${line%$'\t'}" >> "$out"
    sleep 1
  done
}

_mon_report() { # <name> <samples file> <json out>
  awk -F'\t' -v name="$1" -v out="$3" '
  {
    n++
    if (n == 1) { ts0 = $1; swap0 = $5; availmin = $4 }
    tsN = $1; swapN = $5
    if ($4 < availmin) availmin = $4
    busy += $2; iow += $3
    if ($3 > iowp) iowp = $3
    idle_h = 10000 - $2 - $3
    if (n == 1 || idle_h < idlemin) idlemin = idle_h
    if ($6 > 0) { nf++; fsum += $6; if (nf == 1 || $6 < fmin) fmin = $6 }
    if ($7 > tmax) tmax = $7
    tracked = 0
    for (g = 1; g <= 4; g++) {
      base = 5 + 3 * g
      c = $(base); m = $(base + 1)
      tracked += c
      if (m > 0) { cnt[g]++; cpu[g] += c; mem[g] += m }
      if (c > cpup[g]) cpup[g] = c
      if (m > memp[g]) memp[g] = m
      if ($(base + 2) == "r") rss[g] = 1
    }
    o = $2 - tracked
    if (o < 0) o = 0
    oth += o
    if (o > othp) othp = o
  }
  END {
    if (n == 0) exit
    split("paycore proxy k6 postgres", G, " ")
    printf "{\n  \"name\": \"%s\",\n  \"samples\": %d,\n  \"duration_s\": %d,\n", name, n, tsN - ts0 > out
    printf "  \"cpu_pct_of_machine\": {\n" > out
    for (g = 1; g <= 4; g++) {
      ca[g] = (cnt[g] ? cpu[g] / cnt[g] / 100 : 0)
      printf "    \"%s\": {\"avg\": %.2f, \"peak\": %.2f},\n", G[g], ca[g], cpup[g] / 100 > out
    }
    printf "    \"other\": {\"avg\": %.2f, \"peak\": %.2f},\n", oth / n / 100, othp / 100 > out
    printf "    \"iowait\": {\"avg\": %.2f, \"peak\": %.2f},\n", iow / n / 100, iowp / 100 > out
    printf "    \"idle\": {\"avg\": %.2f, \"min\": %.2f}\n  },\n", 100 - (busy + iow) / n / 100, idlemin / 100 > out
    printf "  \"ram_mb\": {\n" > out
    for (g = 1; g <= 4; g++) {
      ma[g] = (cnt[g] ? mem[g] / cnt[g] / 1024 : 0)
      printf "    \"%s\": {\"avg\": %.0f, \"peak\": %.0f, \"basis\": \"%s\"}%s\n", G[g], ma[g], memp[g] / 1024, (rss[g] ? "rss" : "pss"), (g < 4 ? "," : "") > out
    }
    printf "  },\n" > out
    fa = (nf ? sprintf("%.0f", fsum / nf) : "null")
    fm = (nf ? sprintf("%.0f", fmin) : "null")
    tp = (tmax > 0 ? sprintf("%d", tmax) : "null")
    printf "  \"system\": {\n    \"mem_available_min_mb\": %.0f,\n    \"swap_used_mb_start\": %.0f,\n    \"swap_used_mb_end\": %.0f,\n", availmin / 1024, swap0 / 1024, swapN / 1024 > out
    printf "    \"cpu_freq_mhz_avg\": %s,\n    \"cpu_freq_mhz_min\": %s,\n    \"temp_c_peak\": %s\n  }\n}\n", fa, fm, tp > out

    printf "\nresources (cpu = %% of the whole machine, ram in MB)\n"
    printf "%-10s %9s %9s %9s %9s\n", "", "cpu avg", "cpu peak", "ram avg", "ram peak"
    for (g = 1; g <= 4; g++)
      printf "%-10s %8.1f%% %8.1f%% %9.0f %9.0f\n", G[g], ca[g], cpup[g] / 100, ma[g], memp[g] / 1024
    printf "%-10s %8.1f%% %8.1f%%\n", "other", oth / n / 100, othp / 100
    printf "%-10s %8.1f%%   (iowait %.1f%%)\n", "idle", 100 - (busy + iow) / n / 100, iow / n / 100
    if (nf) printf "cpu freq avg %s MHz, peak temp %s C\n", fa, tp
  }' "$2"
}

monitor_start() { # <name>
  MON_NAME="$1"
  MON_FILE="$(mktemp /tmp/monitor.XXXXXX)"
  PAYCORE_PORT="$(sed -E 's#^[a-z]+://[^:/]+:([0-9]+).*#\1#' <<<"${PAYCORE_URL:-http://localhost:8000}")"
  _mon_sample_loop "$MON_FILE" &
  MON_PID=$!
}

monitor_stop() {
  [[ -n "$MON_PID" ]] || return 0
  kill "$MON_PID" 2>/dev/null
  wait "$MON_PID" 2>/dev/null
  MON_PID=""
  if [[ -s "$MON_FILE" ]]; then
    _mon_report "$MON_NAME" "$MON_FILE" "${RESULTS_DIR:-results}/$MON_NAME.resources.json"
  else
    echo "monitor: no samples collected"
  fi
  rm -f "$MON_FILE"
}