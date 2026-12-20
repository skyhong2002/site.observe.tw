#!/usr/bin/env bash
# Chromium needs chroot within its own user namespace while the outer container drops all caps.
set -euo pipefail
umask 077
profile=$(mktemp)
trap 'rm -f "$profile"' EXIT
curl -fsSL https://raw.githubusercontent.com/microsoft/playwright/v1.64.1/utils/docker/seccomp_profile.json -o "$profile"
python3 - "$profile" <<'PY'
import hashlib, json, pathlib, sys
raw = pathlib.Path(sys.argv[1]).read_bytes()
if hashlib.sha256(raw).hexdigest() != 'cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849':
    sys.exit('Unexpected Playwright seccomp profile')
profile = json.loads(raw)
profile['syscalls'].append({'names': ['chroot'], 'action': 'SCMP_ACT_ALLOW'})
json.dump(profile, sys.stdout)
PY
