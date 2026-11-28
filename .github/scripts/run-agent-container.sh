#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
stage=inputs
proxy_log=''
proxy_ready=''
report_failure() {
  local lines=0
  if [[ -n "$proxy_log" && -f "$proxy_log" && ! -L "$proxy_log" ]]; then
    lines="$(wc -l < "$proxy_log" | tr -d '[:space:]')"
  fi
  printf 'Autofix launcher failed during %s (listener stderr lines: %s)\n' "$stage" "$lines" >&2
}
trap report_failure ERR
: "${GITHUB_WORKSPACE:?}" "${RUNNER_TEMP:?}" "${GITHUB_REPOSITORY:?}"
[[ "$GITHUB_REPOSITORY" == 'TheBushidoCollective/relik' && $# == 4 ]] || { echo 'Autofix launcher inputs refused' >&2; exit 1; }
work="$1"
prompt="$2"
omp="$3"
bun="$4"
agent="$RUNNER_TEMP/omp-agent"
[[ "$work" == "$RUNNER_TEMP/autofix-work" && "$prompt" == "$RUNNER_TEMP/autofix-prompt" ]] || { echo 'Autofix launcher paths refused' >&2; exit 1; }
[[ "$omp" == "$RUNNER_TEMP/omp-19.2.1/omp" && -x "$omp" && -x "$bun" ]] || { echo 'Autofix launcher binaries refused' >&2; exit 1; }
[[ -d "$work/.git" && -f "$prompt" && -n "${OMP_GATEWAY_TOKEN:-}" ]] || { echo 'Autofix launcher inputs missing' >&2; exit 1; }
[[ ! -L "$work" && ! -L "$prompt" && ! -e "$agent" && ! -L "$agent" ]] || { echo 'Autofix launcher paths unsafe' >&2; exit 1; }
[[ -d "$RUNNER_TEMP/omp-native" && ! -L "$RUNNER_TEMP/omp-native" ]] || { echo 'Autofix native cache missing' >&2; exit 1; }

stage=agent-setup
echo 'Autofix launcher: prepare agent policy'
# Copy only the committed public policy into a fresh, otherwise empty agent dir.
mkdir -m 700 "$agent"
for name in RULES.md config.yml models.yml; do
  source="$GITHUB_WORKSPACE/.github/omp/$name"
  [[ -f "$source" && ! -L "$source" ]] || { echo 'Autofix agent setup refused' >&2; exit 1; }
  install -m 0600 "$source" "$agent/$name"
done

network="relik-autofix-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-0}-$$"
chain="RLK$$"
nat_chain="RLN$$"
container="$network"
proxy_pid=''
subnet=''
cleanup() {
  trap - ERR
  set +e
  docker kill "$container" >/dev/null 2>&1
  if [[ -n "$subnet" ]]; then
    sudo iptables -t nat -D PREROUTING -s "$subnet" -j "$nat_chain" >/dev/null 2>&1
    sudo iptables -t nat -F "$nat_chain" >/dev/null 2>&1
    sudo iptables -t nat -X "$nat_chain" >/dev/null 2>&1
    sudo iptables -D INPUT -s "$subnet" -j "$chain" >/dev/null 2>&1
    sudo iptables -F "$chain" >/dev/null 2>&1
    sudo iptables -X "$chain" >/dev/null 2>&1
  fi
  if [[ -n "$proxy_pid" ]]; then kill "$proxy_pid" >/dev/null 2>&1; wait "$proxy_pid" 2>/dev/null; fi
  if [[ -n "$proxy_ready" && ! -L "$proxy_ready" ]]; then rm -f -- "$proxy_ready"; fi
  if [[ -n "$proxy_log" && ! -L "$proxy_log" ]]; then rm -f -- "$proxy_log"; fi
  docker network rm "$network" >/dev/null 2>&1
}
trap cleanup EXIT

stage=network-create
echo 'Autofix launcher: create internal network'
docker network create --internal "$network" >/dev/null
network_info="$(docker network inspect --format '{{(index .IPAM.Config 0).Gateway}} {{(index .IPAM.Config 0).Subnet}}' "$network")"
read -r gateway subnet <<< "$network_info"
stage=network-validate
echo 'Autofix launcher: validate bridge address'
python3 - "$gateway" "$subnet" <<'PY'
import ipaddress, sys
ip, network = ipaddress.ip_address(sys.argv[1]), ipaddress.ip_network(sys.argv[2])
if ip.version != 4 or ip not in network:
    raise SystemExit(1)
PY
stage=gateway-dns
echo 'Autofix launcher: resolve gateway address'
upstream_ip="$(python3 - <<'PY'
import ipaddress, socket
addresses = {item[4][0] for item in socket.getaddrinfo(
    'gateway.omp.waldrip.net', 443, family=socket.AF_INET, type=socket.SOCK_STREAM
) if ipaddress.ip_address(item[4][0]).is_global}
if not addresses:
    raise SystemExit(1)
print(sorted(addresses)[0])
PY
)"
port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
stage=firewall
echo 'Autofix launcher: configure firewall'
sudo iptables -N "$chain"
sudo iptables -A "$chain" -d "$gateway" -p tcp --dport "$port" -j ACCEPT
sudo iptables -A "$chain" -j DROP
sudo iptables -I INPUT 1 -s "$subnet" -j "$chain"
stage=proxy-start
echo 'Autofix launcher: start TLS listener'
proxy_log_candidate="$RUNNER_TEMP/autofix-proxy.err"
proxy_ready_candidate="$RUNNER_TEMP/autofix-proxy.ready"
[[ ! -e "$proxy_log_candidate" && ! -L "$proxy_log_candidate" && ! -e "$proxy_ready_candidate" && ! -L "$proxy_ready_candidate" ]] || { echo 'Autofix listener log path refused' >&2; exit 1; }
(set -o noclobber; : > "$proxy_log_candidate"; : > "$proxy_ready_candidate")
proxy_log="$proxy_log_candidate"
proxy_ready="$proxy_ready_candidate"
env -i PATH="$PATH" python3 "$GITHUB_WORKSPACE/packages/relic-ops/bin/autofix-proxy.py" "$gateway" "$port" "$upstream_ip" >"$proxy_ready" 2>"$proxy_log" &
proxy_pid=$!
stage=proxy-readiness
echo 'Autofix launcher: check TLS listener readiness'
python3 - "$proxy_pid" "$proxy_ready" <<'PY'
import os, pathlib, sys, time
pid, path = int(sys.argv[1]), pathlib.Path(sys.argv[2])
for _ in range(50):
    if path.read_text() == 'ready\n':
        break
    try:
        os.kill(pid, 0)
    except OSError:
        raise SystemExit(1)
    time.sleep(.1)
else:
    raise SystemExit(1)
PY
stage=gateway-redirect
echo 'Autofix launcher: configure gateway redirect'
# OMP's native transport does not consistently honor HTTP_PROXY. Map the
# gateway hostname to the bridge and redirect its TLS port to the SNI filter.
sudo iptables -t nat -N "$nat_chain"
sudo iptables -t nat -A "$nat_chain" -d "$gateway" -p tcp --dport 443 -j REDIRECT --to-ports "$port"
sudo iptables -t nat -I PREROUTING 1 -s "$subnet" -j "$nat_chain"


# The inner script expands variables only inside the container.
# shellcheck disable=SC2016
stage=container
echo 'Autofix launcher: start isolated container'
if ! timeout --kill-after=5s 45m docker run --rm --name "$container" \
  --log-driver=none --user "$(id -u):$(id -g)" --read-only --cap-drop ALL \
  --security-opt no-new-privileges --pids-limit 256 --memory 3g --cpus 2 \
  --ulimit fsize=1048576:1048576 --network "$network" \
  --add-host "gateway.omp.waldrip.net:$gateway" \
  --tmpfs /tmp:rw,nosuid,nodev,size=256m --tmpfs /home/agent:rw,nosuid,nodev,size=128m \
  --mount "type=bind,src=$work,dst=/workspace" \
  --mount "type=bind,src=$agent,dst=$agent" \
  --mount "type=bind,src=$prompt,dst=/prompt,readonly" \
  --mount "type=bind,src=$omp,dst=/usr/local/bin/omp,readonly" \
  --mount "type=bind,src=$RUNNER_TEMP/omp-native,dst=$RUNNER_TEMP/omp-native,readonly" \
  --mount "type=bind,src=$bun,dst=/usr/local/bin/bun,readonly" \
  --workdir /workspace \
  --env HOME=/home/agent --env LANG=C.UTF-8 --env GITHUB_REPOSITORY=TheBushidoCollective/relik \
  --env "PI_CODING_AGENT_DIR=$agent" --env OMP_SKIP_SETUP=1 --env PI_NO_TITLE=1 \
  --env OMP_GATEWAY_TOKEN \
  --env "PI_NATIVES_DIR=$RUNNER_TEMP/omp-native" \
  relik-autofix-sandbox /bin/bash -c '
    set -euo pipefail
    [[ $$ == 1 && "$(id -u)" != 0 && ! -S /var/run/docker.sock ]]
    ! command -v sudo >/dev/null 2>&1
    ! env | cut -d= -f1 | grep -Eq "^(ACTIONS_|GITHUB_TOKEN$|GH_TOKEN$|OMP_VAULT_|GOOGLE_APPLICATION_CREDENTIALS$|CLOUDSDK_AUTH_ACCESS_TOKEN_FILE$)"
    set +e
    timeout --kill-after=5s 45m omp -p --auto-approve --no-title --no-session --max-time 45m \
      --config "$PI_CODING_AGENT_DIR/config.yml" --model @task < /prompt > /tmp/agent-output 2>&1
    code=$?
    rm -f /tmp/agent-output
    exit "$code"
  ' >/dev/null 2>&1; then
  echo 'Autofix sandbox failed' >&2
  report_failure
  exit 1
fi
