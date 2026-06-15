#!/usr/bin/env bash
# Installs safe-skills' two backends, assuming only Python and NPM are present:
#   - SkillSpector (Python) into a local venv  -> .venv/bin/skillspector
#   - skills (Node)        into local node_modules -> node_modules/.bin/skills
# Then generates ./bin/safe-skills, a launcher that wires both into safe-skills.js.
#
# Env overrides:
#   SKILLSPECTOR_PYTHON   force a specific python interpreter
#   SKILLSPECTOR_URL      override the SkillSpector source (default: main tarball)
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILLSPECTOR_URL="${SKILLSPECTOR_URL:-https://github.com/NVIDIA/SkillSpector/archive/refs/heads/main.tar.gz}"

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
err() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# --- pick a Python in SkillSpector's supported range (>=3.12, <3.14) ---
compatible() { "$1" -c 'import sys;raise SystemExit(0 if (3,12)<=sys.version_info[:2]<(3,14) else 1)' 2>/dev/null; }
PYTHON=""
for cand in "${SKILLSPECTOR_PYTHON:-}" python3.13 python3.12 python3 python; do
  [ -n "$cand" ] && command -v "$cand" >/dev/null 2>&1 && compatible "$cand" && { PYTHON="$cand"; break; }
done
[ -n "$PYTHON" ] || err "no Python in range >=3.12,<3.14 found (SkillSpector requirement). Install Python 3.12 or 3.13, or set SKILLSPECTOR_PYTHON."
say "Using Python: $($PYTHON --version 2>&1) ($PYTHON)"

command -v npm >/dev/null 2>&1 || err "npm not found on PATH."

# --- SkillSpector into a local venv (git-free: pip installs from a tarball URL) ---
say "Creating venv at .venv"
"$PYTHON" -m venv "$DIR/.venv" || err "could not create venv (is the python venv module installed?)."
say "Installing SkillSpector (this pulls semgrep/yara and can take a few minutes)"
"$DIR/.venv/bin/python" -m pip install --quiet --upgrade pip
"$DIR/.venv/bin/python" -m pip install --quiet "$SKILLSPECTOR_URL"
"$DIR/.venv/bin/skillspector" --version >/dev/null || err "SkillSpector did not install correctly."

# --- skills installer into local node_modules (pinned in package.json) ---
say "Installing the skills installer via npm"
( cd "$DIR" && npm install --silent --no-audit --no-fund )

# --- launcher ---
say "Writing launcher: bin/safe-skills"
mkdir -p "$DIR/bin"
cat > "$DIR/bin/safe-skills" <<'LAUNCH'
#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export SAFE_SKILLS_SCANNER="${SAFE_SKILLS_SCANNER:-$DIR/.venv/bin/skillspector}"
export SAFE_SKILLS_INSTALLER="${SAFE_SKILLS_INSTALLER:-$DIR/node_modules/.bin/skills}"
exec node "$DIR/safe-skills.js" "$@"
LAUNCH
chmod +x "$DIR/bin/safe-skills"

say "Done. Try it:"
echo "  $DIR/bin/safe-skills add vercel-labs/agent-skills"
echo "  # or put it on PATH:  export PATH=\"$DIR/bin:\$PATH\""
