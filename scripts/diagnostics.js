'use strict';
const fs = require('node:fs');
const path = require('node:path');
const child = require('node:child_process');
const lib = require('./lib');
function version(text) { return typeof text === 'string' ? text.match(/\b\d+\.\d+\.\d+\b/)?.[0] : undefined; }
function older(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}
/** `opencode models` lists only providers that can answer, so one free call shows missing keys and retired models. */
function openCodeOffers(providers, listModels) {
  const offers = Object.entries(providers).filter(([, p]) => p?.enabled !== false && p?.cli?.command === 'opencode' && p.cli.args?.[1] === '-m' && typeof p.cli.args[2] === 'string');
  for (let i = offers.length - 1; i >= 0; i--) {
    const [id, p] = offers[i];
    const model = p.cli.args[2].includes('{model}') ? p.cli.defaultModel : p.cli.args[2];
    if (!model) offers.splice(i, 1);
    else offers[i] = [id, model];
  }
  if (!offers.length) return [];
  const listed = listModels();
  const models = new Set(String(listed.stdout).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/).map(line => line.trim()).filter(line => /^[^\s/]+\/\S+$/.test(line)));
  // An empty or unreadable listing says nothing about keys or models.
  if (listed.error || listed.status !== 0 || !models.size) return ['OpenCode offers: could not check. Is OpenCode installed?'];
  const known = new Set([...models].map(model => model.split('/')[0]));
  return offers.map(([id, model]) => {
    const name = lib.sanitizeLabel(id), provider = model.split('/')[0];
    const state = models.has(model) ? 'OK' : known.has(provider) ? 'model no longer offered, remove it with: quota-boss remove-api ' + name
      : provider === 'opencode' ? 'not listed by OpenCode, check with: opencode models'
      : 'no key stored, add one with: opencode auth login -p ' + lib.sanitizeLabel(provider);
    return 'OpenCode offer ' + name + ': ' + state;
  });
}

/** Codex models listed for the user that are newer than every configured Codex model of the same family. Only a hint: nothing is changed. */
function newerCodexModels(models, cache, slugs = false) {
  const { newerFirst, familyKey } = require('./route');
  const own = Object.entries(models || {}).filter(([, m]) => m?.pool === 'codex').map(([id]) => id);
  return (Array.isArray(cache) ? cache : []).map(item => item?.slug).filter(slug => typeof slug === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug) && !own.includes(slug))
    .filter(slug => { const family = own.filter(id => familyKey(id) === familyKey(slug)); return family.length && family.every(id => newerFirst(slug, id) < 0); })
    .map(slug => slugs ? slug : 'Info: Codex offers ' + slug + ', newer than every configured model of its family. Routing ignores it until it is in config/models.json; update Quota Boss or add it there.');
}

/**
 * One line per new model a CLI lists for the user: plan-models `new` names of every provider plus the newer Codex slugs.
 * provisional: the catalog's entry states by id. Only a hint: nothing is changed.
 */
function newModelLines(config, planModels, codexCache, provisional = {}) {
  const models = Object.fromEntries(Object.entries(config?.models?.models || {}).filter(([, m]) => m?.provisional !== true));
  const providers = config?.providers?.providers || {};
  const seen = new Set(), lines = [];
  const name = pool => lib.sanitizeLabel(Object.hasOwn(providers, pool) && providers[pool]?.label || pool) || 'A provider';
  const entries = Object.entries(provisional || {});
  const add = (pool, id) => {
    const key = pool + '|' + id;
    if (seen.has(key) || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(id)) return;
    seen.add(key);
    const entry = entries.find(([entryId, item]) => item?.pool === pool && (entryId === id || item.cliModel === id))?.[1];
    lines.push('Info: ' + name(pool) + ' offers ' + id + (entry?.active ? '; rated provisionally from public benchmarks, so it gets trial work on small and normal jobs until a Quota Boss update rates it.'
      : entry?.switchedOff ? ', rated provisionally but switched off. Turn it on with: quota-boss use ' + id + ' on.'
      : entry?.unsafe ? ', rated provisionally but not routed automatically for ' + name(pool) + '. Routing ignores it until a Quota Boss update rates it.'
      : ', not rated yet. Routing ignores it until a Quota Boss update rates it.'));
  };
  const cache = Array.isArray(codexCache) ? codexCache : [];
  const newer = new Set(newerCodexModels(models, cache, true));
  for (const item of cache) {
    const slug = item?.slug;
    if (typeof slug === 'string' && (newer.has(slug) || Object.hasOwn(provisional || {}, slug) && provisional[slug]?.pool === 'codex' && !Object.hasOwn(models, slug))) add('codex', slug);
  }
  for (const [pool, entry] of Object.entries(planModels?.providers || {})) for (const id of entry?.new ?? []) if (!Object.hasOwn(models, id)) add(pool, id);
  return lines;
}

function skillCount(folder) {
  let dir, count = 0;
  try {
    if (!fs.lstatSync(folder).isDirectory()) return 0;
    dir = fs.opendirSync(folder);
    for (let i = 0; i < 500; i++) {
      const entry = dir.readSync();
      if (!entry) break;
      if (!entry.isDirectory()) continue;
      try { if (fs.lstatSync(path.join(folder, entry.name, 'SKILL.md')).isFile()) count++; } catch {}
    }
  } catch { /* Unreadable optional folders contribute nothing. */ }
  finally { if (dir) dir.closeSync(); }
  return count;
}

const plural = (count, noun) => count + ' ' + noun + (count === 1 ? '' : 's');

function startupLines(project, paths, settings, listed) {
  const { count, median } = require('./context').sessionStarts(project);
  const lines = [count ? 'Session start: about ' + Math.round(median / 1000) + 'k tokens (median of ' + count + ' sessions in this project). Every message reads them again.'
    : 'Session start: not measured yet (open a boss-mode session in Claude Code first).'];
  const parts = [];
  if (!listed.error && listed.status === 0 && typeof listed.stdout === 'string') {
    const servers = listed.stdout.slice(0, 65536).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/).filter(line => /^\s*\S.*:\s+\S.*\s-\s+\S/.test(line)); // "name: target - status"; names may contain spaces
    parts.push(plural(servers.length, 'MCP server'));
  }
  parts.push(plural(skillCount(path.join(paths.claudeDir, 'skills')) + skillCount(path.join(project.directory, '.claude', 'skills')), 'skill'));
  const plugins = settings?.enabledPlugins;
  parts.push(plural(plugins && typeof plugins === 'object' && !Array.isArray(plugins) ? Object.values(plugins).filter(value => value === true).length : 0, 'plugin'));
  let bytes = 0;
  for (const file of [path.join(paths.claudeDir, 'CLAUDE.md'), path.join(project.directory, 'CLAUDE.md'), path.join(project.directory, '.claude', 'CLAUDE.md')]) {
    try { const stat = fs.lstatSync(file); if (stat.isFile()) bytes += stat.size; } catch {}
  }
  parts.push('CLAUDE.md files about ' + (bytes / 4000).toFixed(1) + 'k tokens');
  lines.push('Loaded at start: ' + parts.join(', ') + '. Quota Boss itself adds about 1k to 2k, and about 3k more while your Claude limit runs low.');
  if (plugins?.['codex@openai-codex'] === true) lines.push('OpenAI Codex plugin: works next to Quota Boss and uses the same Codex quota shown in status. Its review gate, when turned on, runs Codex after every reply and can use that quota up fast.');
  if (median >= 30000) lines.push('Tip: type /context in Claude Code to see what fills the start, and turn off what you do not use with /mcp and /plugin.');
  return lines;
}

function doctor(probe = false, options = {}) {
  const run = options.spawnSync || child.spawnSync;
  const paths = lib.getPaths();
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const find = options.findExecutable || (name => lib.findExecutable(name, env, platform));
  const call = (cmd, args, timeout = 5000, maxBuffer = 65536) => lib.runExecutable(find(cmd), args,
    { platform, env, spawnSync: run, encoding: 'utf8', timeout, maxBuffer });
  const lines = ['Node ' + process.versions.node + (Number(process.versions.node.split('.')[0]) >= 18 ? ' OK' : ' requires >=18')];
  let problems = 0;
  const oneLine = value => String(value).replace(/[\x00-\x1f\x7f]/g, ' ');
  const problem = (what, fix) => { problems++; lines.push('Problem: ' + oneLine(what) + '. Fix: ' + oneLine(fix) + '.'); };
  // install.js lives in the package checkout, rather than in the installed scripts directory.
  const installFix = 'node install.js';
  let project = { ...lib.normalizeProject(null), directory: process.cwd() };
  try { project = lib.findProjectConfig(); } catch { /* Report the named config error below. */ }
  const host = project.enabled ? project.host : 'claude-code';
  let initialConfig;
  try { initialConfig = lib.loadConfig(project); } catch { /* Validated below. */ }
  const settings = lib.readJson(path.join(paths.claudeDir, 'settings.json'), {});
  const commands = [settings?.statusLine?.command];
  for (const entries of Object.values(settings?.hooks || {})) if (Array.isArray(entries)) {
    for (const entry of entries) if (Array.isArray(entry?.hooks)) commands.push(...entry.hooks.map(hook => hook?.command));
  }
  if (host === 'claude-code') for (const command of commands) {
    if (typeof command !== 'string') continue;
    const normalized = command.replace(/\\/g, '/');
    if (!normalized.includes(lib.trustedHomeText(paths.quotaBossHome) + '/scripts/')
      && !/\/(quota-boss|harness)\/scripts\/(statusline|hook-)/.test(normalized)) continue;
    const node = command.match(/^"([^"]+)"\s/);
    if (node) {
      try { lib.regularStat(node[1]); }
      catch { problem('node path in settings no longer exists - rerun install', installFix); break; }
    }
  }
  if (host === 'claude-code') {
    const scriptPath = name => lib.trustedHomeText(paths.quotaBossHome) + '/scripts/' + name;
    const hasScript = (command, name) => typeof command === 'string' && command.replace(/\\/g, '/').includes(scriptPath(name));
    const hasHook = (event, name) => (Array.isArray(settings?.hooks?.[event]) ? settings.hooks[event] : []).some(entry => Array.isArray(entry?.hooks) && entry.hooks.some(hook => hasScript(hook?.command, name)));
    const settingsName = path.join(paths.claudeDir, 'settings.json');
    if (!hasHook('SessionStart', 'hook-session.js') || !hasHook('UserPromptSubmit', 'hook-prompt.js')) problem('Quota Boss hooks are missing from ' + settingsName, installFix);
    if (!(Array.isArray(settings?.hooks?.PreToolUse) ? settings.hooks.PreToolUse : []).some(entry => entry?.matcher === require('./hosts').PRE_TOOL_MATCHER && Array.isArray(entry.hooks) && entry.hooks.some(hook => hasScript(hook?.command, 'hook-agent.js')))) lines.push('Info: Quota Boss PreToolUse hook is missing; reinstall to enforce on-demand rules.');
    if (!hasScript(settings?.statusLine?.command, 'statusline.js')) problem('Quota Boss status line is missing from ' + settingsName, installFix);
    const agents = ['opus-worker', 'sonnet-worker', 'haiku-worker', 'codex-worker', 'gpt-advisor', 'researcher', 'reviewer', 'claude-worker', 'cli-worker', 'consensus', 'scout', 'self-worker', 'Explore'];
    if (agents.some(name => !fs.existsSync(path.join(paths.claudeDir, 'agents', name + '.md')))) problem('Quota Boss agents are missing from ' + path.join(paths.claudeDir, 'agents'), installFix);
  } else if (host === 'codex') {
    if (!require('./codex-hooks').present()) lines.push('Info: Quota Boss SessionStart hook is missing from hooks.json; run quota-boss on --host codex.');
    const hosts = require('./hosts');
    try {
      const agent = hosts.agentsText(project.directory, '');
      if (!agent.previous.includes(hosts.START) || !agent.previous.slice(agent.previous.indexOf(hosts.START) + hosts.START.length, agent.previous.indexOf(hosts.END)).trim())
        problem('Quota Boss managed block is missing or empty in ' + agent.file, 'quota-boss on --host codex');
    } catch {
      problem('Quota Boss managed block is malformed in ' + path.join(project.directory, 'AGENTS.md'), 'repair the quota-boss markers in AGENTS.md, then run quota-boss on --host codex');
    }
  }
  if (!(options.findExecutable ? find('quota-boss') : lib.ownCommand(env, platform))) lines.push('Info: the quota-boss command is not on your PATH. Until then use: ' + lib.selfCommand('<command>', env, platform));
  const required = new Set(host === 'claude-code' ? ['claude'] : host === 'codex' ? ['codex'] : []);
  for (const [id, provider] of Object.entries(initialConfig?.providers.providers || {})) {
    if (provider.enabled === false || provider.kind === 'manual' || provider.tos === 'avoid') continue;
    const cmd = provider.cli?.command || (['claude', 'codex'].includes(id) ? id : null);
    if (cmd) required.add(cmd);
    if (cmd && !['claude', 'codex'].includes(cmd) && !find(cmd)) problem(lib.sanitizeLabel(cmd) + ' CLI not found', 'install the official CLI for provider ' + lib.sanitizeLabel(id));
  }
  if (host !== 'claude-code' && initialConfig?.providers.providers.claude?.enabled === false && !find('claude')) lines.push('claude: not installed (Claude is off as a worker)');
  const versions = {};
  for (const cmd of ['claude', 'codex'].filter(cmd => required.has(cmd))) {
    const result = call(cmd, ['--version']);
    versions[cmd] = !result.error && result.status === 0 ? version(result.stdout) : undefined;
    lines.push(cmd + ': ' + (versions[cmd] || 'unavailable'));
    if (required.has(cmd) && (result.error || result.status !== 0)) problem(cmd + ' CLI not found', 'npm install -g ' + (cmd === 'codex' ? '@openai/codex' : '@anthropic-ai/claude-code') + (cmd === 'claude' && host !== 'claude-code' ? ', or quota-boss use claude off' : ''));
  }
  const cache = lib.readJson(path.join(paths.codexDir, 'models_cache.json'), {});
  const cachedVersion = version(cache?.client_version);
  if (versions.codex && cachedVersion && older(versions.codex, cachedVersion)) problem('update Codex CLI (model cache requires ' + cachedVersion + ')', 'npm install -g @openai/codex');
  const mcp = call('claude', ['mcp', 'get', 'codex']);
  lines.push('Codex MCP bridge: ' + (!mcp.error && mcp.status === 0 ? 'registered (optional)' : 'not used (workers call `codex exec`)'));
  const listed = call('claude', ['mcp', 'list']);
  const servers = !listed.error && listed.status === 0 && typeof listed.stdout === 'string'
    ? listed.stdout.slice(0, 65536).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/)
      .map(line => line.match(/^\s*(codebase-memory(?:-mcp)?|serena|gitnexus)\s*:/)?.[1]).filter(Boolean) : [];
  const projectDir = project.directory;
  const intel = lib.detectCodeIntel(projectDir, servers);
  lines.push('Code intelligence: ' + Object.entries(intel).map(([name, present]) => name + '=' + (present ? 'present' : 'absent')).join(', '));
  if (listed.error || listed.status !== 0) lines.push('Code-intel MCP registration: unavailable (could not check).');
  if (!Object.values(intel).some(Boolean)) lines.push('Optional: uv tool install graphifyy && graphify install (Graphify, Apache-2.0). Suggestion only; nothing is installed.');
  if (host === 'claude-code') lines.push(...startupLines(project, paths, settings, listed));
  const manifest = lib.readJson(path.join(paths.quotaBossHome, 'install-manifest.json'));
  if (manifest?.version === 1 && manifest.home === paths.quotaBossHome) lines.push('Install manifest: OK');
  else problem('Install manifest is missing or invalid', installFix);
  for (const file of lib.ignoredProjectFiles()) lines.push('Repository config ' + path.basename(file) + ': ignored for security');
  let config;
  let invalidFile = paths.projectsFile;
  try {
    const project = lib.findProjectConfig();
    if (project.file) {
      const raw = project.raw;
      if (raw.host !== undefined && !lib.HOSTS.includes(raw.host) || raw.profile !== undefined && !lib.PROFILES.includes(raw.profile)
        || raw.allowTrainingProviders !== undefined && typeof raw.allowTrainingProviders !== 'boolean'
        || raw.enabled !== undefined && typeof raw.enabled !== 'boolean') throw new Error('Invalid project config');
    }
    for (const name of ['models', 'thresholds']) {
      for (const dir of [paths.defaultConfigDir, path.join(__dirname, '..', 'defaults'), path.join(paths.quotaBossHome, 'config')]) {
        const file = path.join(dir, name + '.json');
        invalidFile = file;
        if (fs.existsSync(file)) {
          const raw = lib.readProviderConfig(file);
          if (name === 'models' && raw.models !== undefined && (!raw.models || typeof raw.models !== 'object' || Array.isArray(raw.models))) throw new Error('Invalid model config');
        }
      }
    }
    invalidFile = path.join(paths.quotaBossHome, 'config', 'providers.json');
    config = lib.loadConfig(project);
    invalidFile = path.join(paths.quotaBossHome, 'config', 'models.json');
    if (!config.models.models || Array.isArray(config.models.models) || typeof config.models.models !== 'object') throw new Error('Invalid model config');
    for (const [id, model] of Object.entries(config.models.models)) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id) || !model || !lib.validProviderId(model.pool)
        || typeof model.label !== 'string' || !lib.sanitizeLabel(model.label)
        || !Number.isFinite(model.cost) || model.cost < 0
        || !model.scores || Array.isArray(model.scores) || typeof model.scores !== 'object'
        || Object.entries(model.scores).some(([category, score]) => !lib.CATEGORIES.includes(category) || !Number.isFinite(score) || score < 0 || score > 10)
        || model.confidence !== undefined && (!model.confidence || Array.isArray(model.confidence) || typeof model.confidence !== 'object'
          || Object.entries(model.confidence).some(([category, level]) => !lib.CATEGORIES.includes(category) || !['high', 'medium', 'low'].includes(level)))) throw new Error('Invalid model config');
    }
    if (config.models.categories !== undefined && (!Array.isArray(config.models.categories)
      || config.models.categories.some(c => !lib.CATEGORIES.includes(c)))) throw new Error('Invalid categories');
    invalidFile = path.join(paths.quotaBossHome, 'config', 'thresholds.json');
    for (const group of ['claude', 'claudeWeekly', 'codex', 'codexWeekly']) {
      const value = config.thresholds[group];
      if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.values(value).some(n => !Number.isFinite(n) || n < 0 || n > 100))) throw new Error('Invalid thresholds');
    }
    lines.push('Config: OK');
  } catch { config = null; problem('Config: invalid (' + invalidFile + '; ' + path.basename(invalidFile) + ')', 'fix or delete the file; defaults are in defaults/'); }
  if (config) lines.push(...openCodeOffers(config.providers.providers, () => call('opencode', ['models'], 20000, 4 * 1024 * 1024)));
  if (config) {
    const state = lib.readState();
    const note = require('./route').route({ ...config, ...project, bossModel: lib.currentBossModel(project, state) }).note;
    if (note) {
      const [what, fix] = note.slice(6).split('. Add it to ');
      problem(what, 'add it to ' + fix.replace(/\.$/, ''));
    }
    let provisional = {};
    try { provisional = require('./catalog').status(project).entries; } catch { /* no catalog: every new model is unrated */ }
    lines.push(...newModelLines(config, lib.readPlanModels(), lib.readCodexModels(), provisional));
    for (const [id, p] of Object.entries(config.providers.providers)) if (p.enabled !== false && p.evidence === 'docs')
      lines.push(id + ': ' + require('./self-test').providerEvidence(id, p, config.models, state.selfTests));
  }
  if (!probe) lines.push('Probes skipped (use --probe to spend quota).');
  else if (config) {
    for (const [model, value] of Object.entries(config.models.models)) {
      if (value?.pool !== 'codex' || config.providers.providers.codex?.enabled === false || config.providers.providers.codex?.tos === 'avoid') continue;
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model)) { lines.push('Probe: invalid model id skipped'); continue; }
      const result = call('codex', ['exec', '-m', model, '-s', 'read-only', '--skip-git-repo-check', '--ephemeral', 'Reply with exactly: OK'], 90000);
      const available = !result.error && result.status === 0 && typeof result.stdout === 'string' && result.stdout.trim() === 'OK';
      if (!available) lib.appendOutcome({ model, category: 'mechanical', tier: 'trivial', result: 'unavailable' }, config.models);
      lines.push('Probe ' + lib.sanitizeLabel(model) + ': ' + (available ? 'OK' : 'unavailable'));
    }
  }
  lines.push(problems ? problems + ' problem(s) found.' : 'No problems found.');
  return lines.join('\n');
}

/** Issue-safe report: never include arbitrary config labels, CLI output or journal text. */
function redactReport(text, env = process.env) {
  const os = require('node:os');
  const privateValues = [os.homedir(), os.hostname()];
  try { privateValues.push(os.userInfo().username); } catch {}
  for (const [key, value] of Object.entries(env)) if (/key|token|secret|password|credential|session|user|home|host|project/i.test(key) && value.length >= 4) privateValues.push(value);
  for (const value of privateValues.filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(value).join('<redacted>');
  return text.replace(/\b(?:Bearer\s+\S+|(?:sk|ghp|github_pat)[-_][\w-]+)/gi, '<redacted>')
    .replace(/((?:api[_ -]?key|token|secret|password|session[_ -]?id)\s*[=:]\s*)\S+/gi, '$1<redacted>')
    .replace(/[\w.+-]+@[\w.-]+/g, '<redacted>')
    .replace(/(?:[A-Za-z]:[\\/]|\\\\|\/)[^\r\n]*/g, '<redacted>');
}
function report(options = {}) {
  const now = options.now ?? Date.now(), env = options.env || process.env;
  const project = lib.normalizeProject((options.findProjectConfig || lib.findProjectConfig)());
  const config = (options.loadConfig || lib.loadConfig)(project);
  const state = (options.readState || lib.readState)();
  const platform = options.platform || process.platform;
  const find = options.findExecutable || (name => lib.findExecutable(name, env, platform));
  const shipped = name => lib.readJson(path.join(__dirname, '..', 'defaults', name + '.json'), null)
    || lib.readJson(path.join(__dirname, '..', 'config', name + '.json'), {});
  const known = shipped('providers').providers || {};
  const models = shipped('models').models || {};
  // install.js copies scripts and defaults, but does not copy package.json.
  const packageVersion = version(lib.readJson(path.join(__dirname, '..', 'package.json'), {}).version) || 'unknown';
  const customModels = new Map();
  let customProvider = 0;
  const lines = ['quota-boss ' + packageVersion, 'Node ' + process.versions.node,
    'OS ' + platform + ' ' + process.arch,
    'Hosts detected: ' + ['claude', 'codex'].filter(id => find(id)).map(id => id === 'claude' ? 'claude-code' : id).join(', ').replace(/^$/, 'none'),
    'Boss mode: ' + (project.enabled ? 'on' : 'off') + '; profile=' + project.profile];
  for (const [id, provider] of Object.entries(config.providers.providers)) {
    // Custom identifiers can contain personal data; retain their count, not their names.
    const safeId = Object.hasOwn(known, id) ? id : 'custom-provider-' + ++customProvider;
    const command = provider.cli?.command || (['claude', 'codex'].includes(id) ? id : null);
    const executable = command && find(command);
    let cliVersion;
    if (executable) {
      const result = lib.runExecutable(executable, ['--version'], { platform, env, spawnSync: options.spawnSync || child.spawnSync, encoding: 'utf8', timeout: 1000, maxBuffer: 65536 });
      if (!result.error && result.status === 0) cliVersion = version(result.stdout);
    }
    const tests = Object.entries(config.models.models).filter(([, model]) => model.pool === id).map(([key]) => state.selfTests?.[key]).filter(Boolean);
    const passed = tests.filter(value => value.result === 'pass');
    const fingerprint = command ? lib.cliFingerprint(command, find) : null;
    const evidence = passed.some(value => require('./self-test').validSelfTest(value, fingerprint)) ? 'pass' : passed.length ? 'stale' : 'none';
    lines.push(safeId + ': enabled=' + (provider.enabled !== false ? 'yes' : 'no') + '; CLI found=' + (executable ? 'yes' : 'no') + '; version=' + (cliVersion || 'unavailable') + '; self-test=' + evidence);
  }
  const counts = new Map();
  for (const entry of (options.readOutcomes || lib.readOutcomes)(now, { history: { outcomeDays: 7 } })) {
    if (entry.t < now - 7 * 86400000 || entry.t > now || !['fail', 'limited', 'unavailable'].includes(entry.result)) continue;
    if (!Object.hasOwn(models, entry.model) && !customModels.has(entry.model)) customModels.set(entry.model, 'custom-model-' + (customModels.size + 1));
    const model = Object.hasOwn(models, entry.model) ? entry.model : customModels.get(entry.model);
    const key = model + ' ' + entry.result + (entry.result === 'fail' && entry.kind ? ' ' + entry.kind : '');
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  lines.push('Feedback failure classes (last 7 days):');
  for (const [key, count] of [...counts].sort()) lines.push(key + ': ' + count);
  if (!counts.size) lines.push('none');
  return redactReport(lines.join('\n'), env);
}

module.exports = { report, redactReport, doctor, version, older, openCodeOffers, newerCodexModels, newModelLines };
