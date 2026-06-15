# safe-skills (MVP)

Combines two tools so you **scan before you install**:

- [NVIDIA/SkillSpector](https://github.com/NVIDIA/SkillSpector) — security scanner for agent skills
- [vercel-labs/skills](https://github.com/vercel-labs/skills) — the `npx skills` installer

`safe-skills add <source>` runs SkillSpector on the skill source first, and only
hands off to `npx skills add` if the scan stays below your risk threshold.

This is an MVP "shell-out gate": it orchestrates the two real tools, it does not
bundle or reimplement them.

> Independent, unofficial project. Not affiliated with or endorsed by Vercel or
> NVIDIA. "skills" and "SkillSpector" belong to their respective authors; this
> tool only invokes them.

## Requirements

- Node 18+ — the `safe-skills.js` wrapper uses only Node builtins
- [`skillspector`](https://github.com/NVIDIA/SkillSpector) on `PATH` (or set `SAFE_SKILLS_SCANNER`)
- [`skills`](https://github.com/vercel-labs/skills) — run via `npx` by default, or point `SAFE_SKILLS_INSTALLER` at a local install

## Install

Assumes only **Python** and **npm** are on your machine (no git, uv, or curl needed).

```bash
cd safe-skills
./install.sh
```

The script:

1. Finds a Python in SkillSpector's supported range (**3.12 or 3.13**; 3.14+ is
   rejected by SkillSpector) and creates a local `.venv`.
2. Installs **SkillSpector** into it from the GitHub `main` tarball via `pip`
   (no `git` required).
3. Installs the **skills** installer into local `node_modules` via `npm`.
4. Generates `./bin/safe-skills`, a launcher that wires both backends into
   `safe-skills.js`.

Then run via the launcher (no env vars needed):

```bash
./bin/safe-skills add vercel-labs/agent-skills
# optional: put it on PATH
export PATH="$PWD/bin:$PATH"
```

Script env overrides: `SKILLSPECTOR_PYTHON` (force an interpreter),
`SKILLSPECTOR_URL` (override the SkillSpector source).

<details><summary>Manual install (without the script)</summary>

```bash
# SkillSpector (scanner) — needs Python 3.12 or 3.13
python3.13 -m venv .venv && . .venv/bin/activate
pip install https://github.com/NVIDIA/SkillSpector/archive/refs/heads/main.tar.gz
# skills (installer)
npm install
# run, pointing the wrapper at both backends
SAFE_SKILLS_SCANNER=.venv/bin/skillspector \
SAFE_SKILLS_INSTALLER=node_modules/.bin/skills \
  node safe-skills.js add vercel-labs/agent-skills
```

`SAFE_SKILLS_SCANNER` / `SAFE_SKILLS_INSTALLER` are each a **single executable
path** (spaces allowed; not split on whitespace).
</details>

## Usage

```bash
# scan, then install if it passes (static scan, blocks HIGH/CRITICAL)
node safe-skills.js add vercel-labs/agent-skills

# scan ONLY one skill from a multi-skill repo (not the whole repo), then install it
node safe-skills.js add wshobson/agents --skill code-review-excellence -g -a pi -y

# forward installer flags through unchanged
node safe-skills.js add vercel-labs/agent-skills --skill frontend-design -a claude-code

# stricter gate
node safe-skills.js add owner/repo --threshold medium

# include SkillSpector's LLM analysis (needs an API key configured for SkillSpector)
node safe-skills.js add owner/repo --llm

# install anyway, despite findings (also skips the [y/N] prompt)
node safe-skills.js add owner/repo --force
```

When the scan flags issues and `--force` is not set, safe-skills prints the
findings and prompts `[y/N]`, reading one line from stdin: `y`/`yes` installs;
anything else — including EOF (e.g. `</dev/null`) — aborts. For unattended/CI
use, pass `--force` to proceed, or let the non-zero exit fail the job.

### Reserved flags (consumed by safe-skills; everything else passes through)

| Flag | Default | Meaning |
|------|---------|---------|
| `--threshold <low\|medium\|high\|critical>` | `high` | Lowest finding severity that blocks install |
| `--llm` | off | Run SkillSpector's LLM stage (else `--no-llm`) |
| `--force` | off | Install despite findings and skip the prompt (required for non-interactive use) |

### Exit codes

`0` installed · `1` blocked by scan or declined at the prompt · `2` usage error ·
`3` scanner/installer error. After a passing gate, safe-skills returns the
installer's own exit status.

## Example output

Verified end-to-end against **SkillSpector v2.1.4** and **skills v1.5.11**.

Precise per-skill scan — install one skill from a 156-skill repo without tripping
on unrelated findings:

```text
$ safe-skills add wshobson/agents --skill code-review-excellence -g -a pi -y
safe-skills: scanning wshobson/agents → code-review-excellence ...
safe-skills: score 0/100, LOW (SAFE)
safe-skills: gate: no issues at or above "high".
safe-skills: installing ...
✓ code-review-excellence (copied) → ~/.pi/agent/skills/code-review-excellence
```

Risky skill — **declined at the prompt**, findings de-duplicated:

```text
$ safe-skills add ./evil-skill
safe-skills: scanning ./evil-skill ...
safe-skills: score 84/100, CRITICAL (DO_NOT_INSTALL)
safe-skills: gate: 1 issue(s) at or above "high":
  HIGH E2 ×1, 1 file: Code accesses environment variables that may contain secrets
safe-skills: install anyway despite findings? [y/N] n
safe-skills: aborted — findings not accepted (use --force for non-interactive).
# exit 1, installer never runs (a non-interactive `</dev/null` aborts the same way)
```

## How it works

1. Resolve the source. With `--skill <name>` (or a GitHub `tree/<ref>/<path>`
   URL), check out the repo and locate just that skill's directory so only it is
   scanned — not the whole repo. Local paths and single skills scan in place.
2. `skillspector scan <skill dir> --format json --output <tmp> [--no-llm]`.
3. Parse `risk_assessment` + `issues`; flag issues at/above `--threshold`,
   de-duplicated into `SEVERITY ID ×count, N files`.
4. Gate: clean → continue. Findings → print them, then prompt `[y/N]`, reading
   one line from stdin (`y`/`yes` proceeds; anything else, including EOF, blocks;
   `--force` skips the prompt).
5. Install from the **original** source: `npx skills add <source> [your args...]`,
   so update provenance (e.g. `skills update`) is preserved.

## Test

```bash
npm test   # or: bash test/run.sh
```

Tests use fake `skillspector`/`skills` binaries (via `SAFE_SKILLS_SCANNER` /
`SAFE_SKILLS_INSTALLER`) to verify the gate without installing the real tools.

## Notes & limitations

- For a remote `--skill`/sub-path install the repo is checked out twice: once to
  scan just the target skill, then again by the installer (so `skills update`
  provenance points at the real source, not a temp dir). Local sources clone zero
  times.
- Per-skill scanning needs `git` for remote sources. Without it, the scan falls
  back to handing the whole source to SkillSpector (and labels it as such).
- The gate compares each **issue's** severity to `--threshold`; the printed
  `score`/`severity` is SkillSpector's overall (score-based) assessment, shown as
  context. The explicit `gate:` line states exactly what blocked.
- Gate logic keys off `risk_assessment.{score,severity,recommendation}` and
  `issues[].severity`; if that schema changes, parsing fails loudly rather than
  guessing. Verified against SkillSpector v2.1.4.
