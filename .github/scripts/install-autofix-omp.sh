#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${RUNNER_TEMP:?}"
version=19.2.1
case "$(uname -s)/$(uname -m)" in
  Linux/x86_64) asset=omp-linux-x64; sha256=e8b937f9bf023baa147bdd300ad5421af0a6ef8b1f350c47a9a93d5fca94feca ;;
  Linux/aarch64) asset=omp-linux-arm64; sha256=92d4cce4b14814f6b838aa86cec6359f0cb089cbcc300e8463cbb5326991fe0 ;;
  Darwin/arm64) asset=omp-darwin-arm64; sha256=43943119837612b2da72250ab7efe22ff8ca239eabebd4f702f34e3a144fdd3d ;;
  Darwin/x86_64) asset=omp-darwin-x64; sha256=4face26750f5679857a606a61df22b1587925d4b308d5938de470d8c780cd871 ;;
  *) echo 'Unsupported OMP platform' >&2; exit 1 ;;
esac
install_dir="$RUNNER_TEMP/omp-$version"
[[ ! -e "$install_dir" && ! -L "$install_dir" ]] || { echo 'OMP install path refused' >&2; exit 1; }
mkdir -m 700 "$install_dir"
temporary="$install_dir/omp.download"
trap 'rm -f -- "$temporary"' EXIT
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
  "https://github.com/can1357/oh-my-pi/releases/download/v$version/$asset" --output "$temporary"
python3 - "$temporary" "$sha256" <<'PY'
import hashlib, pathlib, sys
if hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest() != sys.argv[2]:
    raise SystemExit('OMP checksum refused')
PY
chmod 0555 "$temporary"
mv "$temporary" "$install_dir/omp"
# OMP 19 extracts a large native addon at startup. Prime it without credentials
# on the runner so the sandbox can mount it read-only with its file limit intact.
mkdir -m 700 "$RUNNER_TEMP/omp-native" "$RUNNER_TEMP/omp-prime-home"
env -i PATH="$PATH" HOME="$RUNNER_TEMP/omp-prime-home" \
  PI_CODING_AGENT_DIR="$RUNNER_TEMP/omp-prime-home/agent" \
  PI_NATIVES_DIR="$RUNNER_TEMP/omp-native" OMP_SKIP_SETUP=1 \
  "$install_dir/omp" config path >/dev/null
