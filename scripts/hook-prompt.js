'use strict';

const lib = require('./lib');
const context = require('./context');
const { routeTable, formatTable } = require('./route');
const latency = require('./latency');

const SHOW_STEP = 5;
/** True when the limits line says something new: other words, or a number that moved by 5 points. The boss reads each line again on every turn. */
function newLimits(line, shown) {
  if (typeof shown !== 'string') return true;
  const words = text => text.replace(/\d+(?:\.\d+)?%/g, '%').replace(/last Codex run \w+ ago/, 'last Codex run');
  const numbers = text => (text.match(/\d+(?:\.\d+)?(?=%)/g) || []).map(Number);
  const old = numbers(shown);
  return words(line) !== words(shown) || numbers(line).some((value, i) => Math.abs(value - old[i]) >= SHOW_STEP);
}

/** Print quota context when it changed, and refresh routing only after a known session mode changes. */
function main() {
  try {
    const input = lib.readInput();
    const project = lib.findProjectConfig(input?.cwd);
    if (!project.enabled || project.host !== 'claude-code') return;
    const now = Date.now();
    if (lib.normalizeProject(project).contextSuggest !== false && context.validSession(input?.session_id)
      && !(typeof input.prompt === 'string' && input.prompt.trim().startsWith('/')) && !context.automatedPrompt(input.prompt)) {
      // Read without the lock: the state is written only in the rare case that the prompt is stopped.
      const current = lib.readState();
      const entry = Object.hasOwn(current.contexts || {}, input.session_id) ? current.contexts[input.session_id] : undefined;
      const warned = Object.hasOwn(current.coldWarned || {}, input.session_id) ? current.coldWarned[input.session_id] : undefined;
      const reason = context.coldStart(input.transcript_path, entry, warned, now);
      if (reason) {
        lib.updateState(latest => ({ coldWarned: context.recordColdWarning(latest.coldWarned, input.session_id, now) }));
        process.stdout.write(JSON.stringify({ decision: 'block', reason }));
        return;
      }
    }
    const config = lib.loadConfig(project, { tolerant: true });
    const codex = config.providers.providers.codex?.enabled === false ? null : lib.readCodexLimits(now, config.thresholds);
    const state = lib.readState();
    const limits = lib.readProviderLimits(config.providers, { claude: state.claude, codex }, now);
    const modes = lib.computeModes(limits, config.thresholds, now, config.providers);
    const mode = modes.mode;
    const known = context.validSession(input?.session_id) && Object.hasOwn(lib.object(state.sessions), input.session_id) ? lib.object(state.sessions[input.session_id]) : {};
    const limitsLine = lib.formatLimits(limits, project.profile, config.thresholds, now, config.providers);
    const show = newLimits(limitsLine, known.shown) || !!known.mode && known.mode !== mode;
    const lines = [...(config.warning ? [config.warning] : []), ...(show ? [limitsLine] : [])];
    // The jobs to hand over were named at the session start; name them again only when the limits moved them.
    let jobs = known.jobs;
    if (show && known.shown && typeof jobs === 'string' && known.mode === mode) {
      try { jobs = require('./session-routing').handoverLine(project, config, input, now); } catch { /* Keep the last known line. */ }
      if (jobs !== known.jobs) lines.push(jobs);
    }
    const table = previousPool => { const bossModel = lib.currentBossModel(project, state); return formatTable(routeTable({ ...config, ...project, bossModel, bossEffort: lib.currentBossEffort(project, state, bossModel), size: config.thresholds.gate?.defaultSize ?? 'medium', limits, history: state.history, selfTests: state.selfTests, trials: state.trials, probes: state.probes, outcomes: lib.readOutcomes(now, config.thresholds), runs: latency.readRuns(now), now, previousPool }), { ladder: false }); };
    let tableShown = false;
    if (typeof input?.session_id === 'string' && input.session_id.length > 0 && input.session_id.length <= 256) {
      lib.updateState(current => {
  const entries = current.sessions && typeof current.sessions === 'object' && !Array.isArray(current.sessions) ? current.sessions : {};
        const previous = Object.hasOwn(entries, input.session_id) ? entries[input.session_id] : null;
        const changed = !!previous?.mode && previous.mode !== mode;
        if (changed) {
          lines.push('[quota-boss] mode changed -> ' + lib.formatMode(mode) + '. New routing:');
          lines.push(table(previous.pool));
          tableShown = true;
          // Once, when Claude turns scarce while Codex still has room: offer to carry the task over.
          if (modes.claudeMode === 'emergency' && !String(previous.mode).split('+').includes('emergency')
            && modes.codexMode !== 'exhausted' && !modes.codexUnknown) lines.push(context.continueHint());
        }
        const sessions = Object.entries(entries).filter(([id, entry]) => id !== input.session_id && entry && typeof entry.updated_at === 'number');
        // After a mode change the full table is in the session, so the short line is over.
        sessions.push([input.session_id, { mode, updated_at: now, shown: show ? limitsLine : known.shown, ...(typeof jobs === 'string' && !changed ? { jobs } : {}) }]);
        sessions.sort((a, b) => a[1].updated_at - b[1].updated_at);
        const contexts = current.contexts && typeof current.contexts === 'object' && !Array.isArray(current.contexts) ? current.contexts : {};
        const measured = Object.hasOwn(contexts, input.session_id) ? context.suggestion(contexts[input.session_id], lib.normalizeProject(project).contextSuggest) : null;
        if (measured?.text) lines.push(measured.text);
        return { sessions: Object.fromEntries(sessions.slice(-50)), ...(measured ? { contexts: { ...contexts, [input.session_id]: measured.entry } } : {}) };
      });
    }
    // What did not fit into the session start beside the rules arrives here, once.
    if (context.deferTable(project, input?.cwd, false, input?.session_id) && !tableShown) lines.push(table());
    const notes = context.pendingHandoffText(project, input?.cwd, context.HOOK_BUDGET - Buffer.byteLength(lines.join('\n')) - 2, now, input?.session_id);
    if (notes) lines.push(notes);
    if (lines.length) process.stdout.write(lines.join('\n') + '\n');
  } catch { /* Hook failures must not interrupt Claude Code. */ }
}

if (require.main === module) {
  process.stdout.on('error', () => {});
  main();
}
module.exports = { main, newLimits };
