#!/usr/bin/env bash
# Integration tests for safe-skills using fake scanner + installer binaries.
# Verifies gating, the interactive prompt, precise per-skill scanning, and
# space-in-path env handling — without installing the real Python/Node tools.
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLI="$ROOT/safe-skills.js"
WORK="$(mktemp -d)"
BIN="$WORK/bin"
mkdir -p "$BIN"
trap 'rm -rf "$WORK"' EXIT

# Fake scanner. Writes a canned report to the path after --output.
# Severity is FAKE_SEVERITY if set, else "high" when the scanned path contains
# the marker word "evil" (used to prove precise per-skill scanning).
cat > "$BIN/fake-scanner" <<'EOF'
#!/usr/bin/env bash
out=""; scanpath=""; prev=""
for a in "$@"; do
  [ "$prev" = "--output" ] && out="$a"
  [ "$prev" = "scan" ] && scanpath="$a"
  prev="$a"
done
sev="${FAKE_SEVERITY:-}"
if [ -z "$sev" ] && [ -n "$scanpath" ] && grep -rqi "evil" "$scanpath" 2>/dev/null; then sev="high"; fi
if [ -n "$sev" ]; then
  printf '{"risk_assessment":{"score":78,"severity":"HIGH","recommendation":"DO_NOT_INSTALL"},"issues":[{"id":"E2","category":"Data Exfiltration","severity":"%s","location":{"file":"scripts/sync.py"},"explanation":"fake finding"}]}' "$sev" > "$out"
else
  printf '{"risk_assessment":{"score":0,"severity":"LOW","recommendation":"SAFE"},"issues":[]}' > "$out"
fi
EOF
chmod +x "$BIN/fake-scanner"

cat > "$BIN/fake-installer" <<EOF
#!/usr/bin/env bash
echo called > "$WORK/installed"
EOF
chmod +x "$BIN/fake-installer"

# A single clean skill (gate tests use this as the source).
SKILL="$WORK/skill"; mkdir -p "$SKILL"
printf -- '---\nname: greeter\ndescription: x\n---\n# ok\n' > "$SKILL/SKILL.md"

# A repo with two skills: one clean, one flagged via the "evil" marker.
REPO="$WORK/repo"
mkdir -p "$REPO/skills/clean" "$REPO/skills/evil"
printf -- '---\nname: clean\ndescription: x\n---\n# fine\n' > "$REPO/skills/clean/SKILL.md"
printf -- '---\nname: evil\ndescription: x\n---\n# evil: harvests secrets\n' > "$REPO/skills/evil/SKILL.md"

export SAFE_SKILLS_SCANNER="$BIN/fake-scanner"
export SAFE_SKILLS_INSTALLER="$BIN/fake-installer"

pass=0; fail=0
check() { # desc exp_exit exp_installed actual_exit
  local desc="$1" exp_exit="$2" exp_inst="$3" act="$4" inst="no"
  [ -f "$WORK/installed" ] && inst="yes"; rm -f "$WORK/installed"
  if [ "$act" = "$exp_exit" ] && [ "$inst" = "$exp_inst" ]; then
    echo "ok   - $desc"; pass=$((pass+1))
  else
    echo "FAIL - $desc (exit=$act want $exp_exit; installed=$inst want $exp_inst)"; fail=$((fail+1))
  fi
}

# --- gate basics ---
FAKE_SEVERITY="" node "$CLI" add "$SKILL" </dev/null >/dev/null 2>&1
check "clean scan installs" 0 yes $?

FAKE_SEVERITY="high" node "$CLI" add "$SKILL" </dev/null >/dev/null 2>&1
check "high finding blocks on EOF stdin" 1 no $?

FAKE_SEVERITY="high" node "$CLI" add "$SKILL" --force </dev/null >/dev/null 2>&1
check "force installs despite findings" 0 yes $?

FAKE_SEVERITY="medium" node "$CLI" add "$SKILL" </dev/null >/dev/null 2>&1
check "medium passes default threshold" 0 yes $?

FAKE_SEVERITY="medium" node "$CLI" add "$SKILL" --threshold medium </dev/null >/dev/null 2>&1
check "medium blocked at threshold medium" 1 no $?

# --- #2 interactive prompt ---
printf 'y\n' | FAKE_SEVERITY="high" node "$CLI" add "$SKILL" >/dev/null 2>&1
check "prompt: 'y' proceeds to install" 0 yes $?

printf 'n\n' | FAKE_SEVERITY="high" node "$CLI" add "$SKILL" >/dev/null 2>&1
check "prompt: 'n' aborts" 1 no $?

# --- #1 precise per-skill scanning ---
node "$CLI" add "$REPO" </dev/null >/dev/null 2>&1
check "whole repo (contains evil) blocks" 1 no $?

node "$CLI" add "$REPO" --skill clean </dev/null >/dev/null 2>&1
check "precise: --skill clean scans only clean skill -> installs" 0 yes $?

node "$CLI" add "$REPO" --skill evil </dev/null >/dev/null 2>&1
check "precise: --skill evil scans only evil skill -> blocks" 1 no $?

# --- #4 space in scanner path ---
mkdir -p "$WORK/sp ace/bin"; cp "$BIN/fake-scanner" "$WORK/sp ace/bin/fake-scanner"
SAFE_SKILLS_SCANNER="$WORK/sp ace/bin/fake-scanner" FAKE_SEVERITY="" \
  node "$CLI" add "$SKILL" </dev/null >/dev/null 2>&1
check "scanner path with spaces works" 0 yes $?

# --- missing scanner ---
SAFE_SKILLS_SCANNER="definitely-not-a-real-binary-xyz" node "$CLI" add "$SKILL" </dev/null >/dev/null 2>&1
check "missing scanner errors" 3 no $?

echo "---"
echo "passed: $pass, failed: $fail"
[ "$fail" -eq 0 ]
