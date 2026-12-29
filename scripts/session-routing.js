'use strict';
const lib = require('./lib');
const { route, routeTable, formatTable } = require('./route');
const latency = require('./latency');

/** Fresh compact table and limits shared by SessionStart and on-demand Claude rules. */
function readLimits(config, now = Date.now()) {
  const codex = config.providers.providers.codex?.enabled === false ? null : lib.readCodexLimits(now, config.thresholds);
  const state = lib.readState();
  return { state, limits: lib.readProviderLimits(config.providers, { claude: state.claude, codex }, now) };
}
/** True while the Claude pool is saving: then the boss needs the table from the start to hand work down. */
function claudeSaving(config, now = Date.now()) {
  return lib.computeModes(readLimits(config, now).limits, config.thresholds, now, config.providers).claudeMode !== 'normal';
}
function routeParams(project, config, input, codexHost, now, { state, limits }) {
  const bossModel = lib.cleanModelId(codexHost ? input?.model : input?.model?.id ?? input?.model) ?? lib.currentBossModel(project, state);
  return { ...config, ...project, bossModel, bossEffort: lib.currentBossEffort(project, state, bossModel), size: config.thresholds.gate?.defaultSize ?? 'medium', limits, history: state.history, selfTests: state.selfTests, trials: state.trials, probes: state.probes, outcomes: lib.readOutcomes(now, config.thresholds), runs: latency.readRuns(now), now };
}
function build(project, config, input = {}, codexHost = false, now = Date.now()) {
  const current = readLimits(config, now), { limits } = current;
  const routing = codexHost || project.host === 'codex' ? route : routeTable;
  const table = formatTable(routing(routeParams(project, config, input, codexHost, now, current)), { ladder: false });
  return { table, limits: lib.formatLimits(limits, project.profile, config.thresholds, now, config.providers) };
}
/**
 * One line for the short start: the non-critical jobs that go to a worker right now. Without it a boss loads
 * 9 KB of rules on every large job, often only to read that the job is its own.
 */
function handoverLine(project, config, input = {}, now = Date.now()) {
  const { rows } = routeTable({ ...routeParams(project, config, input, false, now, readLimits(config, now)), size: 'medium' });
  const jobs = pick => ['normal', 'trivial'].map(tier => [tier, rows.filter(row => row.tier === tier && row.model && pick(row)).map(row => row.category)])
    .filter(([, list]) => list.length).map(([tier, list]) => tier + ' ' + list.join(', ')).join('; ');
  const any = jobs(row => row.via !== 'self'), large = jobs(row => row.via === 'self' && row.large);
  return '[quota-boss] Routing now: ' + (any || large ? 'hand over ' + [any, large && 'only when large: ' + large].filter(Boolean).join('; ') + '. All other' : 'all')
    + ' NORMAL and TRIVIAL work is yours at any size.';
}
/** The worker row for a large normal build, or null while that is the boss's own job. */
function largeWorker(project, config, now = Date.now()) {
  const { rows } = route({ ...routeParams(project, config, {}, false, now, readLimits(config, now)), size: 'large' });
  const row = rows.find(item => item.tier === 'normal' && item.category === 'implementation');
  return row?.model && row.via !== 'self' ? row : null;
}
module.exports = { build, readLimits, claudeSaving, handoverLine, largeWorker };
