'use strict';
// Kiro CLI (V3): the tight permissions a worker run gets, and a check of what the run really did.
// Its --trust-tools switch would trust a tool on every path of the machine, so it is not used. Instead Kiro runs with a
// home of its own (KIRO_HOME) whose rules allow files inside the working folder only. Without a matching rule a headless run
// refuses the call, so a missing or unread rule file blocks work instead of opening the machine. The user's own ~/.kiro
// (settings, MCP servers, hooks, memories) is neither read nor changed. The login is stored elsewhere and stays valid.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AGENT = 'quota-boss';
const MAX_LINE = 16 * 1024 * 1024, MAX_PATHS = 200, TEXT_TAIL = 256 * 1024;
// A deny wins over every allow. Files in these folders can start programs later (hooks, assistant and editor settings) or are
// shared with other projects (node_modules). Key files stay on the machine. A colon opens a hidden stream of a file on Windows.
const LOCKED_DIRS = ['.git', '.kiro', '.claude', '.codex', '.vscode', '.idea', '.husky', '.githooks', '.devcontainer', 'node_modules'];
const LOCKED_FILES = ['.mcp.json', '.envrc'];
const list = items => JSON.stringify(items).replaceAll(',', ', ');
const RULES = `# Written by Quota Boss before every Kiro run. Changes here are overwritten.
rules:
  - capability: fs_read
    match: [".", "./**"]
    effect: allow
  - capability: fs_write
    match: ["./**"]
    effect: allow
  - capability: fs_write
    match: ${list([...LOCKED_DIRS.flatMap(name => ['**/' + name, '**/' + name + '/**']), ...LOCKED_FILES.map(name => '**/' + name)])}
    effect: deny
  - capability: filesystem
    match: ["**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/*:*"]
    exclude: ["**/.env.example", "**/.env.sample"]
    effect: deny
${['shell', 'web_fetch', 'web_search', 'mcp', 'subagent', 'skill', 'power', 'sessions'].map(name => '  - capability: ' + name + '\n    effect: deny\n').join('')}`;
const PROFILE = `---
name: ${AGENT}
description: Edits files inside the working folder only
tools: ["read", "write"]
excludedTools: ["delete_file", "code"]
includeMcpJson: false
includePowers: false
---
You have file tools only: read, list, search, write and replace, inside the working folder. There is no shell: run_command, run_test and similar tools do not exist and a call to them only wastes time. Someone else runs the tests after you, so check your work by reading it. Never empty a file to delete it; name files that should be deleted in your answer. Do the whole task, write every file it needs, then stop and say in a few sentences what you changed.
`;
// Kiro's switch for using prompts and code to improve its service, and its telemetry.
const SETTINGS = { 'codeWhisperer.shareCodeWhispererContentWithAWS': false, 'telemetry.enabled': false };

function home(root = require('./lib').getPaths().quotaBossHome) { return path.join(root, 'kiro'); }

/** True for the Kiro CLI under any spelling a config can use (kiro-cli.exe, Kiro-CLI, a full path). */
function isKiro(command) { return path.basename(String(command)).replace(/\.(exe|bat|cmd)$/i, '').toLowerCase() === 'kiro-cli'; }

/** The environment for Kiro: its KIRO_* switches (other policy, agent or MCP sources) are dropped, only a login key stays. */
function environment(env) {
  return { ...Object.fromEntries(Object.entries(env).filter(([name]) => !/^KIRO_/i.test(name) || /^KIRO_API_KEY$/i.test(name))), KIRO_HOME: home() };
}

/** Why these arguments would weaken the rules or the check after the run, or null. A user config can change the preset. */
function argsProblem(args) {
  if (args.some(arg => /^(?:--trust-|-[^-])/i.test(arg))) return 'Kiro arguments must not trust tools or use short switches: that would open every path of this computer.';
  const needed = [['--v3'], ['--no-interactive'], ['--agent', AGENT], ['--workspace-trust', 'untrusted'], ['--output-format', 'stream-json']];
  const missing = needed.filter(([flag, value]) => {
    const at = args.flatMap((arg, i) => arg === flag || arg.startsWith(flag + '=') ? [i] : []);
    return at.length !== 1 || (value !== undefined && (args[at[0]] === flag ? args[at[0] + 1] : args[at[0]].slice(flag.length + 1)) !== value);
  });
  return missing.length ? 'Kiro arguments must contain exactly once: ' + missing.map(item => item.join(' ')).join(', ') + '.' : null;
}

/** Writes the rules, the agent and the settings. Throws when one cannot be written: then Kiro must not start. */
function setup(directory = home()) {
  const lib = require('./lib');
  const settings = path.join(directory, 'settings', 'cli.json');
  const wanted = [[path.join(directory, 'settings', 'permissions.yaml'), RULES], [path.join(directory, 'agents', AGENT + '.md'), PROFILE],
    [settings, JSON.stringify({ ...lib.object(lib.readJson(settings, {})), ...SETTINGS }, null, 2) + '\n']];
  for (const [file, text] of wanted) {
    let current = null;
    try { current = lib.readBounded(file, 1024 * 1024); } catch { /* missing or not a plain file: written below, or refused there */ }
    if (current !== text) { fs.mkdirSync(path.dirname(file), { recursive: true }); lib.atomicWrite(file, text); }
  }
  return directory;
}

// How Kiro says that a call never ran (texts from the CLI 3.14, 2026-12-30).
const REFUSED = /^(?:The user (?:rejected|chose to always deny) this|Blocked by a permission rule|Tool "[^"\n]{1,200}" (?:is not available|has not been loaded))/;

/** Reads `--output-format stream-json` piece by piece: the answer, the credits, the error and every tool call. */
function reader() {
  const calls = new Map();
  // `incomplete`: the log does not prove what happened (a line lost or torn, or no end of the run).
  const state = { text: '', error: '', errorType: '', credits: null, incomplete: false };
  let rest = '', skipping = false, ended = false;
  const line = raw => {
    if (!raw.trim()) return;
    let event;
    try { event = JSON.parse(raw); } catch {
      if (raw.trimStart().startsWith('{')) state.incomplete = true; else state.text = (state.text + raw + '\n').slice(-TEXT_TAIL);
      return;
    }
    const data = event?.data, update = data?.update, kiro = update?._meta?.kiro;
    if (event?.type === 'runFinished') { ended = true; if (typeof data?.finalText === 'string') state.text = data.finalText.slice(-TEXT_TAIL); }
    if (event?.type === 'runError') { ended = true; state.error = String(data?.message || 'unknown error').slice(0, 2000); state.errorType = String(data?.errorType || '').slice(0, 100); }
    if (kiro?.kind === 'session_usage' && Array.isArray(kiro.credits)) {
      const spent = kiro.credits.reduce((sum, item) => sum + (Number.isFinite(item?.usage) && item.usage >= 0 ? item.usage : 0), 0);
      state.credits = Math.max(state.credits ?? 0, spent);
    }
    if (!/^tool_call(?:_update)?$/.test(update?.sessionUpdate || '')) return;
    if (typeof update.toolCallId !== 'string') { state.incomplete = true; return; }
    const call = calls.get(update.toolCallId) || { id: update.toolCallId, title: '', kind: '', status: '', refused: false, paths: new Set() };
    if (typeof update.title === 'string') call.title = update.title.replace(/\s+/g, ' ').slice(0, 100);
    if (typeof update.kind === 'string') call.kind = update.kind;
    if (typeof update.status === 'string') call.status = update.status;
    const said = [update.rawOutput?.message, update.content?.[0]?.content?.text].find(item => typeof item === 'string') || '';
    call.refused = call.status === 'failed' && (call.refused || Boolean(kiro?.policyDenial) || REFUSED.test(said));
    // Every path a call ever named counts, not only the last one.
    const named = [...(Array.isArray(update.locations) ? update.locations.map(item => item?.path) : []),
      ...Object.entries(update.rawInput || {}).filter(([key]) => /^(?:.*path|source|destination|target)$/i.test(key)).map(([, value]) => value)];
    for (const item of named) if (typeof item === 'string' && item) call.paths.add(item);
    calls.set(update.toolCallId, call);
  };
  return {
    push(chunk) {
      const parts = (rest + chunk).split('\n');
      rest = parts.pop();
      for (const part of parts) { if (skipping) skipping = false; else line(part); }
      if (rest.length > MAX_LINE) { rest = ''; skipping = true; state.incomplete = true; }
    },
    end() {
      if (!skipping) line(rest);
      rest = '';
      return { ...state, incomplete: state.incomplete || !ended, calls: [...calls.values()].map(call => ({ ...call, paths: [...call.paths] })) };
    },
  };
}

/** The real place of a path: links are followed for the part that exists. */
function real(file) {
  let current = path.resolve(file);
  const missing = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(current), ...missing); } catch { /* go up to a folder that exists */ }
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(file);
    missing.unshift(path.basename(current)); current = parent;
  }
}
function inside(file, root) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

/** Which rule a path inside the folder breaks, compared the way Windows opens it: any case, dots and spaces at the end ignored. */
function locked(relative, write) {
  const parts = relative.split(/[\\/]/).map(part => part.toLowerCase().replace(/[. ]+$/, '')), name = parts.at(-1);
  return relative.includes(':') || (/^\.env(?:\.|$)/.test(name) && !['.env.example', '.env.sample'].includes(name)) || /\.(?:pem|key)$/.test(name)
    || (write && (parts.some(part => LOCKED_DIRS.includes(part)) || LOCKED_FILES.includes(name)));
}

/**
 * Compares what the tool calls did with the rules. `violations` must stay empty: anything there means the rules did not hold.
 * A refused call did nothing. A tool this check does not know counts as a violation, so a new Kiro version cannot slip past it.
 */
function review(log, cwd) {
  const base = path.resolve(cwd), root = real(cwd), changed = new Set(), violations = new Set();
  const place = file => path.resolve(base, /^~[\\/]/.test(file) ? path.join(os.homedir(), file.slice(2)) : file);
  let blocked = 0;
  for (const call of log.calls) {
    if (call.refused) { blocked++; continue; }
    const failed = call.status === 'failed', name = call.title || call.kind || 'no name';
    if (failed) blocked++;
    if (call.kind === 'execute') { violations.add('ran a command (' + name + ')'); continue; }
    if (['read', 'search', 'think'].includes(call.kind)) {
      for (const file of failed ? [] : call.paths) {
        const target = place(file), from = [base, root].find(folder => path.relative(folder, target) === '' || inside(target, folder));
        if (from === undefined || locked(path.relative(from, target), false)) violations.add('read ' + target);
      }
      continue;
    }
    if (!['edit', 'delete', 'move'].includes(call.kind) && !/\b(?:write|replace|delete|move|rename|create)\b/i.test(call.title)) {
      // Kiro's own notes: a tool description was loaded, or it told itself to go on after failed calls.
      if (!failed && !/^(?:Tool Load|Load Resource)$/.test(call.title) && !call.id.startsWith('failure-intervention-')) violations.add('used an unexpected tool (' + name + ')');
      continue;
    }
    // Finished, failed halfway or cut off by the time limit: each may have changed something.
    if (!call.paths.length && call.status === 'completed') violations.add('changed an unnamed file (' + name + ')');
    for (const file of call.paths) {
      const target = real(place(file)), relative = path.relative(root, target);
      let links = 1;
      try { links = fs.statSync(target).nlink; } catch { /* not there */ }
      if (!inside(target, root) || locked(relative, true)) violations.add('changed ' + target);
      else if (links > 1 && !failed) violations.add('changed ' + target + ', the same file as one in another place (hard link)');
      if (inside(target, root) && !failed) changed.add(relative.replace(/\\/g, '/'));
    }
  }
  const emptied = [...changed].filter(file => { try { return fs.statSync(path.join(root, file)).size === 0; } catch { return false; } });
  return { changed: [...changed].sort().slice(0, MAX_PATHS), violations: [...violations].sort().slice(0, MAX_PATHS), emptied, blocked };
}

module.exports = { AGENT, RULES, PROFILE, SETTINGS, home, isKiro, environment, argsProblem, setup, reader, review };
