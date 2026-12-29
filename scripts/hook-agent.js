'use strict';
const fs = require('node:fs');
const path = require('node:path');
const lib = require('./lib');
const hosts = require('./hosts');
const TAIL_BYTES = 8 * 1024 * 1024;
const DENY_LIMIT = 9850; // JSON-escaped reason; the wrapper adds under 100 characters

/** A marker from before compaction no longer counts. Never read more than the tail. */
function loaded(file, deadline) {
  if (typeof file !== 'string' || !file) throw new Error('Missing transcript');
  const fd = lib.openRegular(file);
  try {
    const size = fs.fstatSync(fd).size, offset = Math.max(0, size - TAIL_BYTES);
    const bytes = Buffer.alloc(Math.min(size, TAIL_BYTES));
    const count = fs.readSync(fd, bytes, 0, bytes.length, offset);
    const lines = bytes.subarray(0, count).toString('utf8').split('\n');
    if (offset) lines.shift();
    for (let i = lines.length - 1; i >= 0; i--) {
      if (Date.now() > deadline) throw new Error('Transcript scan timed out');
      let line;
      try { line = JSON.parse(lines[i]); } catch { /* Ignore malformed boundary records. */ }
      if (line?.subtype === 'compact_boundary' || line?.isCompactSummary === true) return false;
      if (lines[i].includes(hosts.RULES_LOADED)) return true;
    }
    return false;
  } finally { fs.closeSync(fd); }
}
// A saved tool output (Claude Code persists large results) read whole lands in the session at full size.
const SAVED_OUTPUT_BYTES = 40 * 1024, MAX_SCAN_BYTES = 16 * 1024 * 1024, READ_DEFAULT_LINES = 2000;
function sameFile(a, b) {
  const norm = value => { const resolved = path.resolve(value); return process.platform === 'win32' ? resolved.toLowerCase() : resolved; };
  return norm(a) === norm(b);
}
/** Returns the denial reason for a whole read of a large saved output of this session, else null. */
function savedOutputReason(input) {
  const file = input?.tool_input?.file_path, transcript = input?.transcript_path;
  if (typeof file !== 'string' || typeof transcript !== 'string' || !transcript.endsWith('.jsonl')) return null;
  const folder = path.dirname(file);
  if (path.basename(folder).toLowerCase() !== 'tool-results' || !sameFile(path.dirname(folder), transcript.slice(0, -6))) return null;
  let size;
  try { size = fs.statSync(file).size; } catch { return null; }
  if (size < SAVED_OUTPUT_BYTES) return null;
  // Count what the requested line range really holds, so a range that covers the whole file is not a way around the guard.
  const { offset, limit } = input.tool_input;
  if (offset !== undefined || limit !== undefined) {
    if (size > MAX_SCAN_BYTES) return null;
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
    const start = Math.max(0, (Number.isInteger(offset) ? offset : 1) - 1);
    const count = Number.isInteger(limit) && limit > 0 ? limit : READ_DEFAULT_LINES;
    size = Buffer.byteLength(text.split('\n').slice(start, start + count).join('\n'));
    if (size < SAVED_OUTPUT_BYTES) return null;
  }
  return '[quota-boss] This read covers ' + Math.round(size / 1024) + ' KB of a saved command output and would add all of it to the session. Grep it for what you need, read only the lines you need with offset and limit, or read only the source files the task needs.';
}
// Claude Code asks about (and headless runs deny) a heredoc whose body holds JSON such as {"a": 1}, even with
// Bash(node:*) allowed, so a relay's runner call fails. The hook moves the heredoc body into a prompt file and
// hands Claude Code the same runner call with --prompt-file instead; the normal permission check then decides.
const RUNNER = /^node "([^"\n]+)\/scripts\/(cli-run|codex-run)\.js"((?: [^ "\n]+| "[^"\n]*")*) <<'(QUOTA_BOSS_PROMPT|QB_SPEC_EOF)'\n([^\r\0]*)\n\4\n*$/;
// One token: a flag, a double-quoted value without anything bash expands, or a plain word that cannot start an option.
const TOKEN = / (--[a-z][a-z-]*|"[^"$`\\\n]*"|[A-Za-z0-9._:/@+=][A-Za-z0-9._:/@+=-]*)/y;
// The flags each runner takes; true = no value. A command with any other flag stays as it is.
const RUNNER_FLAGS = {
  'cli-run': { provider: false, model: false, effort: false, category: false, tier: false, size: false, cwd: false, 'expect-changes': true },
  'codex-run': { model: false, effort: false, sandbox: false, resume: false, category: false, tier: false, size: false, cwd: false, search: false },
};
/** The same runner call with its heredoc moved to a prompt file, or null when the command is not exactly that form. */
function runnerRewrite(input, save = lib.savePrompt) {
  const command = input?.tool_input?.command;
  if (input?.tool_name !== 'Bash' || typeof command !== 'string') return null;
  const match = RUNNER.exec(command);
  if (!match) return null;
  // Only this install's runners, written the way the agent files write them.
  const home = path.join(__dirname, '..').split(path.sep).join('/');
  const same = process.platform === 'win32' ? match[1].toLowerCase() === home.toLowerCase() : match[1] === home;
  if (!same || /[$`\\"!]/.test(home)) return null;
  // Bash ends the heredoc at the first line equal to its delimiter; anything after it would be a second command.
  if (match[5].split('\n').includes(match[4])) return null;
  const tokens = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < match[3].length) {
    const found = TOKEN.exec(match[3]);
    if (!found) return null;
    tokens.push(found[1]);
  }
  const flags = RUNNER_FLAGS[match[2]], seen = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const name = tokens[i].startsWith('--') ? tokens[i].slice(2) : null;
    if (!name || !Object.hasOwn(flags, name) || seen.has(name)) return null;
    seen.add(name);
    if (flags[name]) continue;
    const value = tokens[++i];
    if (value === undefined || value.startsWith('-') || value === '""') return null;
  }
  return 'node "' + match[1] + '/scripts/' + match[2] + '.js"' + match[3] + ' --prompt-file ' + save(match[5] + '\n');
}
// The boss writing a large job itself is the biggest measured leak (savings --details): handing it out saves its quota.
const NUDGE = '[quota-boss] Large job:';
/** Tool calls since the last real user prompt, read from the transcript tail (a compaction starts a new task); null on a timeout. */
function sincePrompt(file, deadline) {
  const fd = lib.openRegular(file);
  try {
    const size = fs.fstatSync(fd).size, offset = Math.max(0, size - TAIL_BYTES);
    const bytes = Buffer.alloc(Math.min(size, TAIL_BYTES));
    const lines = bytes.subarray(0, fs.readSync(fd, bytes, 0, bytes.length, offset)).toString('utf8').split('\n');
    if (offset) lines.shift();
    const entries = [];
    for (let i = lines.length - 1; i >= 0; i--) {
      if (Date.now() > deadline) return null;
      if (!lines[i].includes('"user"') && !lines[i].includes('tool_use') && !lines[i].includes('compact')) continue;
      let line;
      try { line = JSON.parse(lines[i]); } catch { continue; }
      if (line?.subtype === 'compact_boundary' || line?.isCompactSummary === true) break;
      if (line?.type === 'user' && !line.isMeta) {
        const content = line.message?.content;
        const text = typeof content === 'string' ? content : Array.isArray(content) && !content.some(b => b?.type === 'tool_result')
          ? content.filter(b => b?.type === 'text').map(b => b.text).join('') : null;
        if (text !== null && !/^\s*<(local-command|command-)/.test(text)) return { entries: entries.reverse(), prompt: line.uuid || String(i) };
      }
      if (line?.type === 'assistant') entries.push(line);
    }
    return { entries: entries.reverse(), prompt: 'start' };
  } finally { fs.closeSync(fd); }
}
/** One hint per user prompt once the boss's own writes reach a large job that a worker should have, without a worker or a route call. */
function largeWorkHint(input, deadline, project, paths = lib.getPaths()) {
  const savings = require('./savings');
  if (!savings.EDIT_TOOLS.has(input?.tool_name) || typeof input.transcript_path !== 'string') return null;
  const found = sincePrompt(input.transcript_path, deadline);
  if (!found) return null;
  const now = Date.now(), stamp = new Date(now).toISOString();
  const pending = { type: 'assistant', timestamp: stamp, message: { content: [{ type: 'tool_use', id: 'pending', name: input.tool_name, input: input.tool_input || {} }] } };
  const work = savings.bossWork([...found.entries, pending], { now: now + 1000, days: 1 });
  if (work.delegated || work.routed || work.files < savings.LARGE_FILES && work.lines < savings.LARGE_LINES) return null;
  const state = path.join(paths.quotaBossHome, 'large-hint.json'), key = String(input.session_id || '') + '|' + found.prompt;
  if (lib.readJson(state, {})?.key === key) return null;
  lib.writeJson(state, { key });
  // While a large build is the boss's own job there is nothing to hand over, so the hint would only cost a turn.
  const row = require('./session-routing').largeWorker(project, lib.loadConfig(project, { tolerant: true }), now);
  if (!row) return null;
  return NUDGE + ' since the last prompt you wrote ' + work.lines + ' lines in ' + Math.max(work.files, 1) + '+ files yourself. Large normal builds go to '
    + lib.sanitizeLabel(row.label) + ' (' + row.via + (row.effort ? ', ' + row.effort : '') + ') right now. Unless this is CRITICAL or nearly done, load the boss rules and'
    + ' hand the remaining work, bundled with related medium jobs, to that worker in one handover; that saves your quota.';
}
function main() {
  try {
    const deadline = Date.now() + 3000;
    const input = lib.readInput();
    if (input?.tool_name === 'Bash') {
      const command = runnerRewrite(input);
      if (command) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input.tool_input, command } } }));
      return;
    }
    if (input?.tool_name === 'Read') {
      const reason = savedOutputReason(input);
      const project = reason && lib.findProjectConfig(input.cwd);
      if (project?.enabled && project.host === 'claude-code') process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
      return;
    }
    const project = lib.findProjectConfig(input?.cwd);
    if (require('./savings').EDIT_TOOLS.has(input?.tool_name)) {
      const hint = project.enabled && project.host === 'claude-code' && largeWorkHint(input, deadline, project);
      if (hint) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: hint } }));
      return;
    }
    if (!project.enabled || project.host !== 'claude-code' || project.rules !== 'tiny') return;
    const agents = fs.readdirSync(path.join(__dirname, '..', 'agents'), { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.md')).map(entry => entry.name.slice(0, -3));
    if (!agents.includes(input?.tool_input?.subagent_type) || loaded(input.transcript_path, deadline)) return;
    let reason = hosts.rules('claude-code', project) + '\nSend this job again in the handover form from these rules.';
    // Claude Code caps model-visible hook text at 10,000 characters; a long install path can push the rules past it.
    if (JSON.stringify(reason).length > DENY_LIMIT) reason = 'Load the boss rules first: run node "' + lib.substituteHome('{{QUOTA_BOSS_HOME}}')
      + '/scripts/quota-boss.js" rules --host claude-code, then send this job again in the handover form from these rules.';
    if (Date.now() > deadline) return;
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
  } catch { /* Hook failures must not interrupt Claude Code. */ }
}
if (require.main === module) {
  process.stdout.on('error', () => {});
  main();
}
module.exports = { main, loaded, sincePrompt, largeWorkHint, NUDGE, savedOutputReason, runnerRewrite, TAIL_BYTES, SAVED_OUTPUT_BYTES, DENY_LIMIT };
