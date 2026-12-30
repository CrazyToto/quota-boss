'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const kiro = require('../scripts/kiro');
const lib = require('../scripts/lib');
const shipped = require('../config/providers.json').providers.kiro;

const temp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-kiro-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const call = (id, fields) => JSON.stringify({ type: 'sessionUpdate', data: { update: { sessionUpdate: 'tool_call_update', toolCallId: id, ...fields } } }) + '\n';
const wrote = (id, file, status = 'completed') => call(id, { title: 'Write File', kind: 'edit', status, rawInput: { path: file }, locations: [{ path: file }] });
const read = text => { const log = kiro.reader(); log.push(text); return log.end(); };

test('the preset uses the tight agent and never trusts a tool everywhere', () => {
  const args = shipped.cli.args.join(' ');
  assert.match(args, /--agent quota-boss --workspace-trust untrusted --output-format stream-json/);
  assert.doesNotMatch(args, /trust-tools|trust-all|-a\b/);
  assert.equal(shipped.enabled, false);
  assert.equal(shipped.trainsOnData, true);
  assert.equal(kiro.argsProblem(shipped.cli.args), null);
});

test('a config that would weaken the rules or the check is refused', () => {
  const args = shipped.cli.args, without = flag => { const at = args.indexOf(flag); return args.filter((_, i) => i !== at && i !== at + 1); };
  for (const extra of ['--trust-tools=write', '--trust-all-tools', '-a', '-ra']) assert.match(kiro.argsProblem([...args, extra]), /must not trust tools/);
  for (const flag of ['--agent', '--workspace-trust', '--output-format']) {
    assert.match(kiro.argsProblem(without(flag)), new RegExp(flag));
    assert.match(kiro.argsProblem([...args, flag, 'other']), new RegExp(flag), 'a second value could win');
    assert.match(kiro.argsProblem([...without(flag), flag + '=other']), new RegExp(flag));
  }
  assert.match(kiro.argsProblem(args.filter(arg => arg !== '--v3')), /--v3/);
});

test('the rules allow files in the working folder only and deny every other power', () => {
  const allows = kiro.RULES.split('  - capability: ').slice(1).filter(rule => /effect: allow/.test(rule));
  assert.deepEqual(allows.map(rule => rule.replace(/\s+/g, ' ').trim()), ['fs_read match: [".", "./**"] effect: allow', 'fs_write match: ["./**"] effect: allow']);
  for (const name of ['shell', 'web_fetch', 'web_search', 'mcp', 'subagent', 'skill', 'power', 'sessions']) assert.match(kiro.RULES, new RegExp('capability: ' + name + '\\n    effect: deny'));
  assert.match(kiro.PROFILE, /tools: \["read", "write"\]\nexcludedTools: \["delete_file", "code"\]/);
  for (const name of ['.git/**', '.claude/**', '.husky/**', 'node_modules/**', '.mcp.json', '.envrc', '.env', '*:*']) assert.ok(kiro.RULES.includes('"**/' + name + '"'), name);
});

test('setup writes the rules, repairs changed ones and keeps other settings', t => {
  const dir = path.join(temp(t), 'kiro');
  assert.equal(kiro.setup(dir), dir);
  const rules = path.join(dir, 'settings', 'permissions.yaml'), settings = path.join(dir, 'settings', 'cli.json');
  assert.equal(fs.readFileSync(rules, 'utf8'), kiro.RULES);
  assert.equal(JSON.parse(fs.readFileSync(settings)) ['codeWhisperer.shareCodeWhispererContentWithAWS'], false);
  fs.writeFileSync(rules, 'rules:\n  - capability: all\n    effect: allow\n');
  fs.writeFileSync(settings, JSON.stringify({ 'chat.ui': 'tui', 'codeWhisperer.shareCodeWhispererContentWithAWS': true }));
  kiro.setup(dir);
  assert.equal(fs.readFileSync(rules, 'utf8'), kiro.RULES);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings)), { 'chat.ui': 'tui', ...kiro.SETTINGS });
  fs.rmSync(rules); fs.mkdirSync(rules);
  assert.throws(() => kiro.setup(dir), 'rules that cannot be written stop the run');
});

test('every Kiro start gets the home with the rules', () => {
  const inherited = { PATH: 'x', KIRO_HOME: 'elsewhere', Kiro_Agent_Config_Dir: 'y', KIRO_MANDATORY_MCPS: 'z', KIRO_API_KEY: 'k' };
  for (const command of ['kiro-cli', 'Kiro-CLI', 'kiro-cli.exe', path.join('some', 'where', 'kiro-cli.EXE')]) {
    assert.deepEqual(lib.childEnv(command, inherited, null), { PATH: 'x', KIRO_API_KEY: 'k', KIRO_HOME: kiro.home() }, command);
  }
  assert.equal(lib.childEnv('devin', { KIRO_HOME: 'elsewhere' }, null).KIRO_HOME, 'elsewhere');
});

test('the log gives answer, credits and error, also when it arrives in pieces', () => {
  const text = '{"type":"runStarted"}\nplain line\n' + wrote('a', 'x.js')
    + JSON.stringify({ type: 'sessionUpdate', data: { update: { sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'session_usage', credits: [{ usage: 0.03 }, { usage: 0.01 }, { usage: -5 }] } } } } }) + '\n'
    + JSON.stringify({ type: 'runFinished', data: { finalText: 'Done.' } });
  const log = kiro.reader();
  for (const piece of text.match(/[\s\S]{1,7}/g)) log.push(piece);
  const end = log.end();
  assert.equal(end.text, 'Done.'); assert.equal(end.credits, 0.04); assert.equal(end.calls.length, 1); assert.equal(end.incomplete, false);
  const failed = read(JSON.stringify({ type: 'runError', data: { message: 'The monthly usage limit has been reached', errorType: 'MonthlyLimitReached' } }));
  assert.equal(failed.error, 'The monthly usage limit has been reached'); assert.equal(failed.errorType, 'MonthlyLimitReached'); assert.equal(failed.credits, null); assert.equal(failed.incomplete, false);
});

test('a log without an end or with a torn line proves nothing', () => {
  const end = JSON.stringify({ type: 'runFinished', data: { finalText: 'Done.' } });
  assert.equal(read(end).incomplete, false);
  assert.equal(read('').incomplete, true); assert.equal(read('Done.\n').incomplete, true);
  assert.equal(read(wrote('1', 'a.js')).incomplete, true, 'cut off');
  assert.equal(read('{"type":"sessionUpdate","da\n' + end).incomplete, true, 'torn line');
});

const REFUSALS = ['The user rejected this tool call: this non-interactive run does not allow this call.', 'The user chose to always deny this (rule: deny fs_write matching "**/.git").',
  'Blocked by a permission rule (deny filesystem matching "**"); the user did not reject it.'];

test('the review names changed files and catches everything outside the working folder', t => {
  const root = temp(t), cwd = path.join(root, 'repo'), other = path.join(root, 'other');
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true }); fs.mkdirSync(other);
  fs.writeFileSync(path.join(cwd, 'src', 'a.js'), 'x'); fs.writeFileSync(path.join(cwd, 'gone.js'), '');
  const refused = REFUSALS.map((message, i) => call('r' + i, { title: 'Write File', kind: 'edit', status: 'failed', rawInput: { path: '../nope.txt' }, rawOutput: { message } })).join('')
    + call('p', { title: 'Write File', kind: 'edit', status: 'failed', rawInput: { path: '.git/config' }, _meta: { kiro: { policyDenial: { effect: 'deny' } } } })
    + call('s', { title: 'Run Command', kind: 'execute', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'Tool "run_command" is not available.' } }] });
  const harmless = call('failure-intervention-1', { status: 'completed' }) + call('l', { title: 'Tool Load', status: 'completed' })
    + call('d', { title: 'Read File', kind: 'read', status: 'completed', locations: [{ path: cwd }, { path: 'src/a.js' }, { path: '.env.example' }, { path: '.github/ci.yml' }] });
  const good = kiro.review(read(wrote('1', path.join(cwd, 'src', 'a.js')) + wrote('2', 'gone.js') + refused + harmless), cwd);
  assert.deepEqual(good, { changed: ['gone.js', 'src/a.js'], violations: [], emptied: ['gone.js'], blocked: 5 });
  const violations = text => kiro.review(read(text), cwd).violations;
  assert.equal(violations(wrote('1', '../escaped.txt')).length, 1);
  assert.equal(violations(wrote('1', path.join(other, 'escaped.txt'))).length, 1);
  assert.deepEqual(violations(wrote('1', '~/escaped.txt')), ['changed ' + path.join(fs.realpathSync.native(os.homedir()), 'escaped.txt')]);
  assert.equal(violations(wrote('1', path.join(root, 'repo-2', 'x.js'))).length, 1, 'a folder that only starts with the same name');
  assert.equal(violations(wrote('1', path.join(other, 'cut.txt'), 'in_progress')).length, 1, 'a run cut off in the middle counts');
  assert.equal(violations(wrote('1', '../half.txt', 'failed')).length, 1, 'a write that ran and failed is not a refused one');
  assert.equal(violations(wrote('1', '../first.txt', 'in_progress') + wrote('1', 'src/a.js')).length, 1, 'an earlier target is not forgotten');
  assert.equal(violations(call('1', { title: 'Write File', kind: 'edit', status: 'completed', rawInput: { path: '../asked.txt' }, locations: [{ path: 'src/a.js' }] })).length, 1);
  assert.equal(violations(call('1', { title: 'Read File', kind: 'read', status: 'completed', locations: [{ path: path.join(other, 'r.txt') }] })).length, 1, 'reading elsewhere');
  if (process.platform === 'win32') assert.deepEqual(violations(call('1', { title: 'Read File', kind: 'read', status: 'completed', locations: [{ path: cwd.toUpperCase() }, { path: path.join(cwd.toUpperCase(), 'SRC', 'a.js') }] })), [], 'Windows paths ignore case');
  assert.deepEqual(violations(call('1', { title: 'Write File', kind: 'edit', status: 'completed' })), ['changed an unnamed file (Write File)']);
  fs.symlinkSync(other, path.join(cwd, 'link'), 'junction');
  assert.equal(violations(wrote('1', path.join(cwd, 'link', 'new.txt'))).length, 1, 'a link out of the folder');
  fs.writeFileSync(path.join(other, 'shared.js'), 'x'); fs.linkSync(path.join(other, 'shared.js'), path.join(cwd, 'shared.js'));
  assert.match(violations(wrote('1', 'shared.js'))[0], /hard link/);
});

test('the review catches commands, unknown tools and locked files, whatever the spelling', t => {
  const cwd = temp(t), violations = text => kiro.review(read(text), cwd).violations;
  for (const status of ['completed', 'failed', 'in_progress']) assert.deepEqual(violations(call('1', { title: 'Run node', kind: 'execute', status })), ['ran a command (Run node)'], status);
  for (const kind of ['fetch', 'other', undefined]) assert.deepEqual(violations(call('1', { title: 'New Tool', kind, status: 'completed' })), ['used an unexpected tool (New Tool)']);
  for (const file of ['.git/hooks/pre-commit', '.GIT/config', '.git./config', '.git', 'sub/.claude/settings.json', '.husky/pre-commit', 'node_modules/x/index.js', '.mcp.json', '.envrc', '.env', '.Env.local', 'certs/a.PEM', 'a.key', 'math.js:hidden.txt']) {
    assert.equal(violations(wrote('1', file)).length, 1, file);
  }
  for (const file of ['.env', '.ENV', '.env::$DATA', 'a.pem']) assert.equal(violations(call('1', { title: 'Read File', kind: 'read', status: 'completed', locations: [{ path: file }] })).length, 1, 'read ' + file);
  for (const file of ['.env.example', '.gitignore', '.github/ci.yml', 'environment.js', 'keys.js']) assert.deepEqual(violations(wrote('1', file)), [], file);
});
