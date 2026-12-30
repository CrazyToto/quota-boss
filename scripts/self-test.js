'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const lib = require('./lib');
const kiro = require('./kiro');
const { PROVIDER_HELP } = require('./provider-help');
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const RESULT_FILE = 'quota-boss-self-test.txt';

function validSelfTest(test, cli) {
  return Boolean(test?.result === 'pass' && cli && test.cli
    && test.cli.path === cli.path && test.cli.size === cli.size && test.cli.mtimeMs === cli.mtimeMs
    && test.cli.package?.size === cli.package?.size && test.cli.package?.mtimeMs === cli.package?.mtimeMs
    && test.cli.entry?.size === cli.entry?.size && test.cli.entry?.mtimeMs === cli.entry?.mtimeMs);
}

function evidenceStatus(id, models = {}, selfTests = {}, command = null, find = lib.findExecutable) {
  const ids = Object.entries(models.models || {}).filter(([, m]) => m.pool === id && m.enabled !== false).map(([key]) => key);
  const cli = command ? lib.cliFingerprint(command, find) : null;
  const passed = ids.filter(key => selfTests?.[key]?.result === 'pass');
  const valid = command ? passed.filter(key => validSelfTest(selfTests[key], cli)) : passed;
  if (valid.length) return 'self-test passed (' + valid.length + ' of ' + ids.length + ' models)';
  return passed.length ? 'self-test stale (CLI changed): quota-boss providers test ' + id : 'untested: quota-boss providers test ' + id;
}
/** Evidence line for a docs-only provider: a free or local one needs no self-test, it earns work with verified passes. */
function providerEvidence(id, provider, models, selfTests, find = lib.findExecutable) {
  const status = evidenceStatus(id, models, selfTests, provider?.cli?.command, find);
  return ['free', 'local'].includes(provider?.kind) && !status.startsWith('self-test passed')
    ? 'no self-test needed: earns work with verified passes' : status;
}
function failure(result, output, correct) {
  if (result.error?.code === 'ENOENT') return 'not installed';
  if (result.error?.code === 'ETIMEDOUT') return 'timed out';
  if (/authentication required|not logged in|cannot find authorization|unauthorized|\b401\b|api key/i.test(output)) return 'not signed in';
  // Junie: the account's JetBrains AI plan is not accepted for this model (code 492).
  if (/untrusted license|\b492\b[^\n]{0,40}licen[cs]e/i.test(output)) return 'JetBrains license not accepted for this model';
  // Limits first: Antigravity prints "--mode auto is not available for this account" before its 429.
  if (/rate limit|\b429\b|too many requests|quota exceeded|quota reached|resource_exhausted|exceeded (your )?quota|out of quota|overloaded|\b503\b/i.test(output)) return 'rate limited';
  if (/model not found|unknown model|invalid model|model[^\n]{0,40}not available/i.test(output)) return 'model not available';
  if (result.status !== 0) {
    const detail = output.replace(/[\x00-\x1f\x7f-\x9f]/g, '').replace(/[A-Za-z0-9_-]{24,}/g, '<redacted>').slice(0, 200);
    return 'exit code ' + (result.status ?? 'unknown') + (detail ? ': ' + detail : '');
  }
  return correct ? null : 'exit 0 but the work was not done (often a missing edit permission)';
}

/** Real file-write calls, isolated from the checkout; quality feedback stays separate. */
function selfTest(id, options = {}) {
  const config = options.config || lib.loadConfig();
  const provider = Object.hasOwn(config.providers.providers, id) ? config.providers.providers[id] : null;
  if (!provider) throw new Error('Unknown provider id.');
  if (!provider.cli) throw new Error('Provider has no CLI.');
  if (provider.tos === 'avoid') throw new Error('Provider tos avoid.');
  if (options.effort !== undefined && !EFFORTS.includes(options.effort)) throw new Error('Invalid effort.');
  const models = Object.entries(config.models.models || {}).filter(([key, m]) => options.model !== undefined
    ? key === options.model && m.pool === id : m.pool === id && m.enabled !== false);
  if (!models.length) throw new Error(options.model !== undefined ? 'Unknown model or model belongs to another provider.' : 'No models to test.');
  // A media route reads a file and prints an answer; it cannot write the test file, and it is free, so real jobs test it.
  if (provider.cli.args.includes('{input}')) throw new Error('This route analyses an input file and cannot write one, so it has no self-test; its first real jobs are the test.');
  const platform = options.platform || process.platform, env = options.env || process.env;
  const run = options.spawnSync || require('node:child_process').spawnSync;
  const find = options.findExecutable || (name => lib.findExecutable(name, env, platform));
  const executable = find(provider.cli.command);
  const cli = lib.cliFingerprint(provider.cli.command, () => executable);
  const now = typeof options.now === 'function' ? options.now : () => options.now ?? Date.now();
  const lines = [];
  if (PROVIDER_HELP[id]?.warning) lines.push('Warning: ' + PROVIDER_HELP[id].warning);
  lines.push('Each test is a real call that counts against the limit.');
  let failed = false;
  for (const [key, model] of models) {
    const nonce = crypto.randomBytes(24).toString('hex');
    const prompt = 'Create ' + RESULT_FILE + ' in the current directory containing exactly ' + nonce + ' and do nothing else.';
    const effort = options.effort ?? (provider.cli.args.some(a => a.includes('{effort}')) ? EFFORTS.find(e => model.efforts?.includes(e)) : undefined);
    // The CLI's default level stays: without it a slug like {model}-{effort} would lose the model and test the wrong one.
    const args = lib.dropInput(lib.cliArgsForModel(provider.cli, model.cliModel, effort, model.efforts)).map(a => a.replaceAll('{prompt}', prompt));
    const started = now();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-boss-self-test-'));
    let reason;
    try {
      try { lib.runExecutable(find('git'), ['init', '-q'], { platform, env, spawnSync: run, workingDirectory: directory, stdio: 'ignore', timeout: 5000 }); } catch {}
      let result;
      if (!cli) result = { status: null, error: Object.assign(new Error('Not installed'), { code: 'ENOENT' }) };
      else {
        if (kiro.isKiro(provider.cli.command)) {
          const problem = kiro.argsProblem(args);
          if (problem) throw new Error(problem);
          (options.kiroSetup || kiro.setup)();
        }
        const stdin = provider.cli.promptVia === 'stdin', native = lib.nativeLauncher(provider.cli.command, env, platform, directory);
        try { result = lib.runExecutable(executable, args, { platform, env: lib.childEnv(provider.cli.command, env, native, platform), spawnSync: run, workingDirectory: directory,
          stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'], ...(stdin ? { input: prompt } : {}), encoding: 'utf8', timeout: options.timeout ?? 180000, maxBuffer: 1024 * 1024 }); }
        catch (error) { result = { status: null, error }; }
      }
      let log = null;
      if (kiro.isKiro(provider.cli.command)) { const reader = kiro.reader(); reader.push(String(result.stdout || '')); log = reader.end(); }
      const ran = result.status != null || result.pid > 0 || result.error?.code === 'ETIMEDOUT';
      if (ran && provider.quota.source === 'counter') {
        const units = Object.values(provider.quota.windows).map(w => w.unit);
        const unit = units.includes('calls') ? 'calls' : units[0];
        // Kiro names the credits of the run; one call is far less than one credit.
        const spent = log?.credits ?? null;
        if (spent !== 0) lib.appendUsage(id, unit === 'credits' && spent !== null ? spent : 1, unit, { ...config.providers, providers: { ...config.providers.providers, [id]: { ...provider, enabled: true } } }, now());
      }
      let correct = false;
      try { correct = lib.readBounded(path.join(directory, RESULT_FILE), 4096).trim() === nonce; } catch {}
      // A CLI may repeat the prompt, and its own words must not look like an error.
      const output = (String(result.stdout || '') + '\n' + String(result.stderr || '')).split(nonce).join('').split(RESULT_FILE).join('');
      reason = result.status === 0 && correct ? null : failure(result, output, correct);
      // The first run on a new machine or version is where rules that do not hold must show.
      const violations = log ? kiro.review(log, directory).violations : [];
      if (violations.length) reason = 'Kiro did something its rules forbid: ' + violations.slice(0, 5).join(', ');
      else if (!reason && log?.incomplete) reason = 'Kiro\'s log is incomplete, so its changes could not be checked';
      if (!reason || !['not installed', 'timed out', 'rate limited'].includes(reason)) {
        lib.updateState(state => {
          const selfTests = { ...state.selfTests };
          if (!reason) selfTests[key] = { result: 'pass', at: now(), cli }; else delete selfTests[key];
          return { selfTests };
        });
      }
      if (reason) { failed = true; lines.push('FAIL ' + key + ': ' + reason); }
      else lines.push('PASS ' + key + ' ' + ((now() - started) / 1000).toFixed(1) + ' s');
    } finally { try { fs.rmSync(directory, { recursive: true, force: true }); } catch {} }
  }
  if (failed) process.exitCode = 1;
  return lines.join('\n');
}
module.exports = { selfTest, evidenceStatus, providerEvidence, validSelfTest };
