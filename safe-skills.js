#!/usr/bin/env node
// safe-skills: scan an agent skill with NVIDIA SkillSpector before installing
// it with `npx skills` (vercel-labs/skills).

"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

const SEVERITY = { low: 1, medium: 2, high: 3, critical: 4 };

let TEMP = null; // temp clone to clean up
process.on("exit", () => {
  if (TEMP) try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {}
});

function die(msg, code) { process.stderr.write(`safe-skills: ${msg}\n`); process.exit(code); }
function info(msg) { process.stderr.write(`safe-skills: ${msg}\n`); }

function usage() {
  process.stdout.write(
    `safe-skills — scan a skill with SkillSpector, then install with \`skills\`.

Usage:
  safe-skills add <source> [installer args...]

When --skill is given (or the source is a GitHub sub-path URL), only that one
skill is scanned, not the whole repo. The install still runs against the original
source so update provenance is preserved.

Reserved options (everything else is passed through to \`skills add\`):
  --threshold <low|medium|high|critical>  Min issue severity that blocks (default: high)
  --llm                                   Enable SkillSpector LLM analysis (default: static only)
  --force                                 Install despite findings (non-interactive)
  -h, --help                              Show this help

On findings without --force, you are prompted [y/N]; a non-interactive stdin blocks.

Env overrides (each is a single executable path; spaces allowed):
  SAFE_SKILLS_SCANNER     Scanner binary   (default: "skillspector")
  SAFE_SKILLS_INSTALLER   Installer binary (default: "npx skills")
`
  );
  process.exit(0);
}

function frontmatterName(file) {
  let t;
  try { t = fs.readFileSync(file, "utf8"); } catch { return null; }
  if (!t.startsWith("---")) return null;
  const end = t.indexOf("\n---", 3);
  const fm = end === -1 ? t : t.slice(0, end);
  const m = fm.match(/^name:\s*(.+?)\s*$/m);
  return m ? m[1].replace(/^["']|["']$/g, "") : null;
}

// Depth-limited search for the directory of the skill named `name`.
function findSkillDir(root, name) {
  const q = [[root, 0]];
  while (q.length) {
    const [dir, depth] = q.shift();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    if (entries.some((e) => e.isFile() && e.name === "SKILL.md")) {
      if (path.basename(dir) === name || frontmatterName(path.join(dir, "SKILL.md")) === name) return dir;
    }
    if (depth < 5) for (const e of entries) if (e.isDirectory() && !e.name.startsWith(".")) q.push([path.join(dir, e.name), depth + 1]);
  }
  return null;
}

function parseTreeUrl(source) {
  const m = source.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/tree\/[^/]+\/(.+)$/);
  return m ? { repoUrl: `https://github.com/${m[1]}/${m[2]}.git`, subpath: m[3] } : null;
}

function repoUrlFor(source) {
  return /^[\w.-]+\/[\w.-]+$/.test(source) ? `https://github.com/${source}.git` : source;
}

function gitClone(url) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "safe-skills-"));
  const r = spawnSync("git", ["clone", "--depth", "1", url, tmp], { stdio: ["ignore", "ignore", "ignore"] });
  if (r.error || r.status !== 0) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} return null; }
  return tmp;
}

// Decide what to scan. Returns { scanPath, label }; sets TEMP for any clone.
function resolveScanPath(source, skillName) {
  if (fs.existsSync(source)) {
    if (skillName) {
      const d = findSkillDir(source, skillName);
      return d ? { scanPath: d, label: `${source} → ${skillName}` }
               : { scanPath: source, label: `${source} (whole path; skill "${skillName}" not found)` };
    }
    return { scanPath: source, label: source };
  }
  const tree = parseTreeUrl(source);
  if (tree) {
    const tmp = gitClone(tree.repoUrl);
    if (!tmp) return { scanPath: source, label: `${source} (whole source; clone failed)` };
    TEMP = tmp;
    const sub = path.join(tmp, tree.subpath);
    return fs.existsSync(sub) ? { scanPath: sub, label: `${source} (sub-path)` }
                              : { scanPath: tmp, label: `${source} (whole repo; sub-path missing)` };
  }
  const tmp = gitClone(repoUrlFor(source));
  if (!tmp) return { scanPath: source, label: `${source} (whole source; precise scan unavailable — install git for per-skill scans)` };
  TEMP = tmp;
  if (skillName) {
    const d = findSkillDir(tmp, skillName);
    return d ? { scanPath: d, label: `${source} → ${skillName}` }
             : { scanPath: tmp, label: `${source} (whole repo; skill "${skillName}" not located)` };
  }
  return { scanPath: tmp, label: `${source} (whole repo)` };
}

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    let done = false;
    rl.question(question, (a) => { done = true; rl.close(); resolve(a); });
    rl.on("close", () => { if (!done) resolve(null); });
  });
}

// Collapse findings into (severity, id) groups with counts + distinct files.
function summarize(blocking) {
  const groups = new Map();
  for (const f of blocking) {
    const key = `${f.severity}|${f.id}`;
    let g = groups.get(key);
    if (!g) { g = { severity: f.severity, id: f.id, msg: f.explanation || f.finding || f.category || "", files: new Set(), count: 0 }; groups.set(key, g); }
    g.count++;
    if (f.location && f.location.file) g.files.add(f.location.file);
  }
  return [...groups.values()].sort(
    (a, b) => (SEVERITY[String(b.severity).toLowerCase()] || 0) - (SEVERITY[String(a.severity).toLowerCase()] || 0)
  );
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") usage();
  if (argv[0] !== "add") die(`unknown command "${argv[0]}" (only "add" is supported)`, 2);

  const rest = argv.slice(1);
  let threshold = "high", useLlm = false, force = false, skillName = null, source = null;
  const passthrough = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--threshold") { threshold = String(rest[++i] || "").toLowerCase(); if (!SEVERITY[threshold]) die(`invalid --threshold "${threshold}"`, 2); }
    else if (a === "--llm") useLlm = true;
    else if (a === "--force") force = true;
    else if (a === "--skill" || a === "-s") { const v = rest[++i]; if (!skillName && v && v !== "*") skillName = v; passthrough.push(a, v); }
    else if (source === null && !a.startsWith("-")) source = a;
    else passthrough.push(a);
  }
  if (!source) die("missing <source> (it must come before any flags)", 2);

  const scannerCmd = process.env.SAFE_SKILLS_SCANNER ? [process.env.SAFE_SKILLS_SCANNER] : ["skillspector"];
  const installerCmd = process.env.SAFE_SKILLS_INSTALLER ? [process.env.SAFE_SKILLS_INSTALLER] : ["npx", "skills"];

  // --- Stage 1: scan (precise when possible) ---
  const { scanPath, label } = resolveScanPath(source, skillName);
  const reportPath = path.join(os.tmpdir(), `safe-skills-report-${process.pid}.json`);
  const scanArgs = [...scannerCmd.slice(1), "scan", scanPath, "--format", "json", "--output", reportPath];
  if (!useLlm) scanArgs.push("--no-llm");

  info(`scanning ${label} ...`);
  const scan = spawnSync(scannerCmd[0], scanArgs, { stdio: ["ignore", "ignore", "inherit"] });
  if (scan.error && scan.error.code === "ENOENT") die(`scanner "${scannerCmd[0]}" not found. Install SkillSpector or set SAFE_SKILLS_SCANNER.`, 3);

  let data;
  try { data = JSON.parse(fs.readFileSync(reportPath, "utf8")); }
  catch { die("scanner produced no readable JSON report (scan failed?)", 3); }
  finally { try { fs.rmSync(reportPath, { force: true }); } catch {} }
  if (!data.risk_assessment || !Array.isArray(data.issues)) die("unexpected scanner JSON (missing risk_assessment/issues)", 3);

  const risk = data.risk_assessment;
  const blocking = data.issues.filter((f) => (SEVERITY[String(f.severity).toLowerCase()] || 0) >= SEVERITY[threshold]);

  info(`score ${risk.score ?? "?"}/100, ${risk.severity ?? "?"} (${risk.recommendation ?? "?"})`);
  if (blocking.length) {
    info(`gate: ${blocking.length} issue(s) at or above "${threshold}":`);
    const groups = summarize(blocking);
    for (const g of groups.slice(0, 10)) {
      const files = g.files.size ? `, ${g.files.size} file${g.files.size > 1 ? "s" : ""}` : "";
      process.stderr.write(`  ${String(g.severity).toUpperCase()} ${g.id} \u00d7${g.count}${files}: ${g.msg}\n`);
    }
    if (groups.length > 10) process.stderr.write(`  ... and ${groups.length - 10} more pattern(s)\n`);
  } else {
    info(`gate: no issues at or above "${threshold}".`);
  }

  // --- gate ---
  if (blocking.length && !force) {
    const ans = await ask("safe-skills: install anyway despite findings? [y/N] ");
    if (!/^y(es)?$/i.test(String(ans || "").trim())) die("aborted — findings not accepted (use --force for non-interactive).", 1);
    info("proceeding despite findings (confirmed).");
  } else if (blocking.length && force) {
    info("--force set; installing despite findings.");
  }

  // free the temp clone before handing off
  if (TEMP) { try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch {} TEMP = null; }

  // --- Stage 2: install from the original source (preserves update provenance) ---
  info("installing ...");
  const install = spawnSync(installerCmd[0], [...installerCmd.slice(1), "add", source, ...passthrough], { stdio: "inherit" });
  if (install.error && install.error.code === "ENOENT") die(`installer "${installerCmd[0]}" not found.`, 3);
  process.exit(install.status ?? 0);
}

main();
