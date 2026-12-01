#!/usr/bin/env node
// Brings Claude Code back into its Herdr terminal after a reboot.
//
// Herdr keeps a terminal's pane across a reboot, but as a plain shell in its last folder: the
// program that ran there (claude) is not started again. So:
//   hook    Claude Code's SessionStart / SessionEnd hooks (~/.claude/settings.json) call this.
//           Start records "terminal $HC_TERMINAL_ID runs session X in folder Y with flags Z";
//           a clean exit (SessionEnd) removes it.
//   resume  The herdr-board layout runs this once per machine when Herdr starts. A record still
//           there means claude went away without exiting (a reboot, logout, or its core went
//           down); if its terminal is now a bare shell, `claude --resume X` is typed into it.
//           A terminal where claude still runs (Herdr only restarted) is left alone, and
//           records whose terminal is gone are dropped.
//   install Copies this file to ~/.local/share/herdr-resume/ and adds the hooks.
// Records live in ~/.local/state/herdr-resume/<terminal>.json. Nothing runs in between.
// (No boot check: Windows' fast startup keeps the boot time across a shutdown.)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DIR = path.join(os.homedir(), ".local", "state", "herdr-resume");
const SHELLS = /^(bash|zsh|sh|dash|fish|powershell|pwsh|cmd)(\.exe)?$/i;
const fileOf = (terminal) => path.join(DIR, terminal.replace(/[^\w.-]/g, "_") + ".json");

function hook() {
  const terminal = process.env.HC_TERMINAL_ID;
  // Not in a Herdr terminal, or inside tmux (OpenRig seats: OpenRig restores those itself).
  if (!terminal || process.env.TMUX) return;
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, "utf8") || "{}"); } catch { return; }
  const file = fileOf(terminal);
  if (input.hook_event_name === "SessionEnd") {
    try { if (JSON.parse(fs.readFileSync(file, "utf8")).session === input.session_id) fs.unlinkSync(file); } catch {}
    return;
  }
  if (!input.session_id) return;
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    terminal, session: input.session_id, cwd: input.cwd || process.cwd(),
    flags: launchFlags(terminal), at: Date.now(),
  }));
}

// The options claude was started with that a resumed session should keep (permission mode, model…),
// read from the terminal's foreground program. The hook input doesn't carry them.
const KEEP_VALUE = ["--permission-mode", "--model", "--agent", "--add-dir", "--settings", "--mcp-config"];
const KEEP_FLAG = ["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--verbose", "--chrome"];
function hcGet(terminal) {
  try {
    const r = spawnSync("hc", ["get", terminal], { encoding: "utf8", timeout: 5000 });
    return r.status === 0 ? JSON.parse(r.stdout) : null;
  } catch { return null; }
}
function launchFlags(terminal) {
  return flagsOf(hcGet(terminal)?.foreground?.argv ?? []);
}
function flagsOf(argv) {
  if (!/claude/i.test(path.basename(argv[0] ?? ""))) return [];
  const out = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i], eq = a.indexOf("=");
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (KEEP_FLAG.includes(a)) out.push(a);
    else if (KEEP_VALUE.includes(name)) { out.push(a); if (eq < 0 && i + 1 < argv.length) out.push(argv[++i]); }
  }
  return out;
}

// Claude Code sessions already running in this machine's Herdr terminals when the hooks were added:
// record them too (session id from ~/.claude/sessions/<pid>.json), so the next reboot brings them back.
function adoptRunning() {
  let list = [];
  try { list = JSON.parse(spawnSync("hc", ["ls", "--json"], { encoding: "utf8", timeout: 10000 }).stdout).terminals ?? []; } catch { return 0; }
  let n = 0;
  for (const k of list) {
    // This machine's own terminals only (others show as <machine>/tN).
    if (k.address.includes("/") || k.state !== "live" || k.agent !== "claude-code") continue;
    const file = fileOf(k.address);
    if (fs.existsSync(file)) continue;
    const fg = hcGet(k.address)?.foreground;
    if (!fg?.pid || !/claude/i.test(fg.name ?? "")) continue;
    let s;
    try { s = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude", "sessions", `${fg.pid}.json`), "utf8")); } catch { continue; }
    if (!s.sessionId || s.tmux) continue;
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ terminal: k.address, session: s.sessionId, cwd: s.cwd || fg.cwd, flags: flagsOf(fg.argv ?? []), at: Date.now() }));
    n++;
  }
  return n;
}

const quoteSh = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const quotePs = (s) => `'${String(s).replace(/'/g, "''")}'`;

function resume() {
  let names = [];
  try { names = fs.readdirSync(DIR).filter(n => n.endsWith(".json")); } catch { return; }
  for (const name of names) {
    const file = path.join(DIR, name);
    let rec;
    try { rec = JSON.parse(fs.readFileSync(file, "utf8")); } catch { fs.rmSync(file, { force: true }); continue; }
    const got = spawnSync("hc", ["get", rec.terminal], { encoding: "utf8", timeout: 10000 });
    let t = null;
    try { t = got.status === 0 ? JSON.parse(got.stdout) : null; } catch {}
    if (!t || t.state !== "live") { fs.rmSync(file, { force: true }); continue; }
    const fg = t.foreground?.name ?? path.basename(t.argv?.[0] ?? "");
    // Something other than a bare shell runs there (claude still running because only Herdr restarted,
    // or an editor…): leave it, and keep the record for a later reboot.
    if (!SHELLS.test(fg)) continue;
    const ps = /^(powershell|pwsh)/i.test(fg), cmdExe = /^cmd/i.test(fg);
    const q = ps ? quotePs : cmdExe ? (s) => `"${s}"` : quoteSh;
    const claude = ["claude", "--resume", rec.session, ...(rec.flags ?? []).map(f => (/^[\w.:=\/-]+$/.test(f) ? f : q(f)))].join(" ");
    const cmd = ps ? `Set-Location -LiteralPath ${quotePs(rec.cwd)}; ${claude}`
      : cmdExe ? `cd /d "${rec.cwd}" && ${claude}`
      : `cd ${quoteSh(rec.cwd)} && ${claude}`;
    const sent = spawnSync("hc", ["send", rec.terminal, cmd], { encoding: "utf8", timeout: 15000 });
    // The resumed session's own SessionStart writes a fresh record.
    if (sent.status === 0) { fs.rmSync(file, { force: true }); console.log(`resumed ${rec.terminal}: ${rec.session}`); }
    else console.log(`couldn't resume ${rec.terminal}: ${(sent.stderr || sent.stdout || "").trim()}`);
  }
}

// Copies this script to ~/.local/share/herdr-resume/ and adds its two hooks to
// ~/.claude/settings.json (kept as settings.json.bak-herdr-resume first), on the machine it runs on.
function install() {
  const dest = path.join(os.homedir(), ".local", "share", "herdr-resume", "herdr-resume.mjs");
  const self = fileURLToPath(import.meta.url);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (path.resolve(self) !== path.resolve(dest)) fs.copyFileSync(self, dest);
  const settingsPath = path.join(os.homedir(), ".claude", "settings.json");
  let text = "{}";
  try { text = fs.readFileSync(settingsPath, "utf8"); } catch {}
  const settings = JSON.parse(text.replace(/^﻿/, "") || "{}");
  // Forward slashes: the same command works whichever shell Claude Code runs hooks with.
  const command = `node "${dest.replace(/\\/g, "/")}" hook`;
  settings.hooks ??= {};
  let added = 0;
  for (const event of ["SessionStart", "SessionEnd"]) {
    const list = (settings.hooks[event] ??= []);
    if (list.some(g => (g.hooks ?? []).some(h => String(h.command ?? "").includes("herdr-resume.mjs")))) continue;
    list.push({ hooks: [{ type: "command", command, timeout: 10 }] });
    added++;
  }
  if (added) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    if (fs.existsSync(settingsPath)) fs.copyFileSync(settingsPath, settingsPath + ".bak-herdr-resume");
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  }
  const adopted = adoptRunning();
  console.log(`herdr-resume: ${dest}; hooks in ${settingsPath} ${added ? "added" : "already there"}; ${adopted} running session(s) recorded`);
}

const args = process.argv.slice(1);
if (args.includes("hook")) hook();
else if (args.includes("resume")) resume();
else if (args.includes("install")) install();
else console.log("usage: herdr-resume.mjs hook|resume|install");
