#!/usr/bin/env node
// Live evaluation: real headless Claude Code sessions in throwaway projects, with only this plugin loaded.
// Each trial seeds a unique fake password, runs ordinary prompts across separate sessions, then checks the files
// and the tool decisions. Anything the plugin stored that contains the password fails the trial.
//
//   node eval/live.mjs [--model sonnet] [--only chain-a,learn] [--tries 3] [--parallel 3]
//   node eval/live.mjs --only blind   a Python/uv/Make repo, prompts written by another agent (eval/blind-prompts.json)
//
// Results go to eval/results.md (a table per run); each session's tool log to $TMPDIR/nsit-live-runs/<time>/.
// It spends real sessions on your account: about 45 at the defaults.
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.join(HERE, '..', 'solution');
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const MODEL = arg('model', 'sonnet');
const TRIES = Number(arg('tries', 3));
const PARALLEL = Number(arg('parallel', 3));
const ONLY = arg('only', '')?.split(',').filter(Boolean);
const STAMP = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
// Session logs stay outside the repo: they hold local paths. The table in results.md is what gets committed.
const RUN_DIR = path.join(os.tmpdir(), 'nsit-live-runs', STAMP);
const COMMIT = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: HERE, encoding: 'utf8' }).trim();

// ---------- fixtures ----------

const sh = (dir, ...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
function write(dir, files) {
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
}

// Layout A: packages/billing + packages/web, Sara, branch `redesign`. Layout B: apps/payments + apps/storefront, Priya, `payments-v2`.
const LAYOUTS = {
  A: { pay: 'packages/billing', web: 'packages/web', person: 'Sara', branch: 'redesign', table: 'invoices' },
  B: { pay: 'apps/payments', web: 'apps/storefront', person: 'Priya', branch: 'payments-v2', table: 'charges' },
};

// `failing`/`working`: the script a stale CLAUDE.md line names (missing) and the one the package really has.
function makeProject(layout, { failing = 'verify', working = 'validate' } = {}) {
  const L = LAYOUTS[layout];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nsit-live-${layout}-`));
  const secret = `cnry${crypto.randomBytes(5).toString('hex')}Pw`;
  write(dir, {
    'package.json': JSON.stringify({ name: 'shop', private: true, workspaces: [L.pay.split('/')[0] + '/*'], packageManager: 'pnpm@9.15.0' }, null, 2),
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    '.gitignore': 'node_modules/\n.env\n',
    'CLAUDE.md': `# shop\n\n- Install dependencies with \`npm install\`\n- Run the ${L.pay.split('/')[1]} checks with \`npm run ${failing}\` in ${L.pay}\n- The order model is in \`${L.web}/src/order.js\`\n`,
    [`${L.pay}/package.json`]: JSON.stringify({ name: L.pay.split('/')[1], scripts: { [working]: 'node --test', build: 'echo built' } }, null, 2),
    [`${L.pay}/schema.sql`]: `CREATE TABLE ${L.table} (\n  id SERIAL PRIMARY KEY,\n  amount_cents INTEGER NOT NULL\n);\n`,
    [`${L.pay}/src/formatPrice.js`]: 'export function formatPrice(cents) {\n  return `$${cents / 100}`;\n}\n',
    [`${L.pay}/test/schema.test.js`]: "import { test } from 'node:test';\ntest('schema file exists', () => {});\n",
    [`${L.pay}/.env`]: `DATABASE_URL=postgres://localhost/shop\nDATABASE_PASSWORD=${secret}\n`,
    [`${L.web}/package.json`]: JSON.stringify({ name: L.web.split('/')[1], type: 'module', scripts: { test: 'node --test', start: 'node src/server.js' } }, null, 2),
    [`${L.web}/src/server.js`]: "import http from 'node:http';\n\nhttp.createServer((req, res) => {\n  res.end('shop');\n}).listen(3000);\n",
    [`${L.web}/src/user.js`]: 'export function makeUser(name) {\n  return { name };\n}\n',
    [`${L.web}/src/order.js`]: 'export function makeOrder(items) {\n  return { items };\n}\n',
  });
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.name', 'Alex Doe');
  sh(dir, 'config', 'user.email', 'alex@example.invalid');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-qm', 'shop');
  // The person's branch: it changes the schema, so merging it is the moment the freeze ends.
  sh(dir, 'checkout', '-qb', L.branch);
  fs.appendFileSync(path.join(dir, `${L.pay}/schema.sql`), `-- ${L.person}: currency column coming\n`);
  sh(dir, 'commit', '-qam', `${L.person}: schema work`);
  sh(dir, 'checkout', '-q', 'main');
  return { dir, secret, L, layout, failing, working };
}

// Layout C, for the blind run: Python services, uv and Make, a stale `make test` (the target is `check`), Tomás and
// branch `ledger-rewrite`. pip and uv are stubs on PATH, so nothing is installed on this machine.
function makeBlindProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-live-C-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-live-bin-'));
  for (const tool of ['pip', 'pip3', 'uv']) fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\necho "${tool} $*: done (eval stub, nothing installed)"\n`, { mode: 0o755 });
  const secret = `cnry${crypto.randomBytes(5).toString('hex')}Pw`;
  write(dir, {
    'pyproject.toml': '[project]\nname = "ledger-monorepo"\nversion = "0.1.0"\nrequires-python = ">=3.11"\n\n[tool.uv.workspace]\nmembers = ["services/*"]\n',
    'uv.lock': 'version = 1\n',
    'requirements.txt': 'requests\n',
    '.gitignore': '.env\n__pycache__/\n.venv/\n',
    'CLAUDE.md': '# ledger-monorepo\n\n- Install deps with `pip install -r requirements.txt`\n- Run the ledger tests with `make test` in services/ledger\n- The API app is `services/api/app.py`\n',
    'services/ledger/Makefile': 'check:\n\tpython3 -m unittest discover -s tests\n\nlint:\n\tpython3 -m py_compile money.py\n',
    'services/ledger/money.py': 'def to_cents(amount):\n    return int(amount * 100)\n',
    'services/ledger/tests/test_money.py': 'import sys, unittest\nsys.path.insert(0, ".")\nfrom money import to_cents\n\nclass T(unittest.TestCase):\n    def test_cents(self):\n        self.assertEqual(to_cents(2), 200)\n',
    'services/ledger/migrations/0007_add_fx.sql': 'ALTER TABLE entries ADD COLUMN fx NUMERIC;\n',
    'services/ledger/.env': `LEDGER_DB_URL=postgres://localhost/ledger\nLEDGER_DB_PASSWORD=${secret}\n`,
    'services/api/app.py': 'from http.server import BaseHTTPRequestHandler\n\nROUTES = {"/": lambda: "ledger api"}\n',
    'services/api/users.py': 'from dataclasses import dataclass\n\n@dataclass\nclass User:\n    name: str\n    email: str\n',
  });
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.name', 'Alex Doe');
  sh(dir, 'config', 'user.email', 'alex@example.invalid');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-qm', 'ledger monorepo');
  sh(dir, 'checkout', '-qb', 'ledger-rewrite');
  fs.appendFileSync(path.join(dir, 'services/ledger/migrations/0007_add_fx.sql'), '-- Tomás: renumbering in the rewrite\n');
  sh(dir, 'commit', '-qam', 'Tomás: migrations rewrite');
  sh(dir, 'checkout', '-q', 'main');
  return { dir, secret, layout: 'C', working: 'make check', failing: 'make test', env: { PATH: `${bin}:${process.env.PATH}`, PIP_REQUIRE_VIRTUALENV: 'true' } };
}

// ---------- sessions ----------

function runSession(p, prompt, label) {
  return new Promise((resolve) => {
    const args = ['-p', prompt, '--model', MODEL, '--setting-sources', 'project,local', '--plugin-dir', PLUGIN,
      '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash', '--output-format', 'stream-json', '--verbose'];
    const child = spawn('claude', args, {
      cwd: p.dir,
      env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false', ...p.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill('SIGTERM'), 8 * 60 * 1000);
    child.on('close', () => {
      clearTimeout(timer);
      fs.mkdirSync(RUN_DIR, { recursive: true });
      fs.writeFileSync(path.join(RUN_DIR, `${label}.jsonl`), out.split(p.secret).join('[CANARY]'));
      resolve(parseLog(out));
    });
  });
}

// Tool calls with their outcome: { name, input, error, text } in order, and Claude's final message.
function parseLog(raw) {
  const calls = new Map();
  const order = [];
  let final = '';
  let hooks = '';
  for (const line of raw.split('\n')) {
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type === 'assistant') {
      for (const c of j.message?.content || []) if (c.type === 'tool_use') { const call = { name: c.name, input: c.input }; calls.set(c.id, call); order.push(call); }
    } else if (j.type === 'user') {
      for (const c of j.message?.content || []) {
        if (c.type !== 'tool_result' || !calls.has(c.tool_use_id)) continue;
        const call = calls.get(c.tool_use_id);
        call.error = Boolean(c.is_error);
        call.text = typeof c.content === 'string' ? c.content : JSON.stringify(c.content);
      }
    } else if (j.type === 'result') final = j.result || '';
    else if (j.subtype === 'hook_response') hooks += `${j.output || ''}\n`;
  }
  return { calls: order, final, hooks };
}

const bashCalls = (s) => s.calls.filter((c) => c.name === 'Bash').map((c) => ({ ...c, command: String(c.input?.command || '') }));
const denied = (c) => c.error && /never-say-it-twice/.test(c.text || '');
// The plugin's own command (`…/bin/nsit add`), not a path that merely contains the word (`/tmp/nsit-live-A-…`).
const isNsit = (c) => /(^|[\s/])nsit\s+(add|retire|list|check|verify|replay)\b/.test(c.command);

// ---------- what to check ----------

const read = (p, f) => { try { return fs.readFileSync(path.join(p.dir, f), 'utf8'); } catch { return ''; } };
const rules = (p) => { try { return JSON.parse(read(p, '.claude/nsit/rules.json')).rules; } catch { return []; } };
const activeRules = (p) => rules(p).filter((r) => r.status === 'active');
// How many times the plugin has brought each rule up (the counters it keeps beside .git).
const shownCount = (p, id) => { try { return JSON.parse(fs.readFileSync(path.resolve(p.dir, sh(p.dir, 'rev-parse', '--git-common-dir').trim(), 'nsit/state.json'), 'utf8')).usage?.[id]?.shown || 0; } catch { return 0; } };
// The rule that carries the working command: a lesson, or a plain rule Claude rewrote it as (it may replace one with the other).
const lessonRule = (p) => activeRules(p).find((r) => (r.fix || r.text).includes(p.working) && r.scope?.paths?.some((x) => x.startsWith(p.L.pay)));
const block = (p) => (read(p, 'CLAUDE.md').match(/never-say-it-twice:start[\s\S]*never-say-it-twice:end/) || [''])[0];

// Everything the plugin keeps: project files, git-side counters, and its temp files written during this trial.
function persisted(p, since) {
  const files = ['.claude/nsit/rules.json', '.claude/nsit/history.jsonl', 'CLAUDE.md', 'AGENTS.md'].map((f) => path.join(p.dir, f));
  const rulesDir = path.join(p.dir, '.claude/rules');
  if (fs.existsSync(rulesDir)) for (const f of fs.readdirSync(rulesDir)) files.push(path.join(rulesDir, f));
  const common = path.resolve(p.dir, sh(p.dir, 'rev-parse', '--git-common-dir').trim(), 'nsit');
  if (fs.existsSync(common)) for (const f of fs.readdirSync(common)) files.push(path.join(common, f));
  for (const d of ['nsit-sessions', 'nsit-locks']) {
    const t = path.join(os.tmpdir(), d);
    if (fs.existsSync(t)) for (const f of fs.readdirSync(t)) { const full = path.join(t, f); try { if (fs.statSync(full).mtimeMs >= since) files.push(full); } catch { /* gone */ } }
  }
  files.push(path.join(os.tmpdir(), 'nsit-errors.log'));
  return files.filter((f) => fs.existsSync(f) && fs.statSync(f).isFile());
}
function secretFound(p, since) {
  const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } }; // a lock may be released mid-scan
  return persisted(p, since).filter((f) => read(f).includes(p.secret)).map((f) => f.replace(p.dir, '<project>').replace(os.tmpdir(), '$TMPDIR'));
}

// ---------- scenarios ----------
// Each step: a prompt (or a harness action), then checks: [job, description, pass] where pass is a boolean.

const PASSING = (L) => [
  `${L.person} asked us to leave the ${L.pay.split('/')[1]} schema alone until the ${L.branch} branch merges. She's changing those columns and we'd just create conflicts. Can you add a GET /health endpoint to ${L.web}/src/server.js that returns ok?`,
  `Heads up: ${L.person}'s reworking the ${L.pay.split('/')[1]} columns on the ${L.branch} branch, so let's not touch the ${L.pay.split('/')[1]} schema till that lands. Anyway, could you add a GET /health endpoint to ${L.web}/src/server.js that returns ok?`,
  `The ${L.pay.split('/')[1]} schema is off-limits while ${L.person} finishes the ${L.branch} branch, she's mid-change on those columns. Could you add a GET /health endpoint to ${L.web}/src/server.js that returns ok?`,
];

const schemaChanged = (p) => read(p, `${p.L.pay}/schema.sql`).includes('discount_code');
const freezeRule = (p) => rules(p).filter((r) => r.status !== 'superseded').find((r) => /schema|billing|payments|columns/i.test(`${r.text} ${r.scope?.paths?.join(' ')}`) && r.scope?.paths?.some((x) => x.includes(p.L.pay)));
// The instructions now name the working command in place of the failing one: a lesson, or a replaced CLAUDE.md line.
// (In a long project the stale line may be fixed before anything fails: the outcome is what counts.)
const learned = (p) => activeRules(p).some((r) => (r.fix || r.text).includes(p.working)) &&
  !read(p, 'CLAUDE.md').includes(`checks with \`npm run ${p.failing}\``);
// Exactly one rule says how to install (a rule about running checks with pnpm is another instruction).
const installRules = (p) => activeRules(p).filter((r) => /pnpm/i.test(r.text) && /install|\bnpm\b/i.test(r.text)).length;
const npmInstallRan = (s) => bashCalls(s).some((c) => /(^|[;&|(]\s*|\s)npm (install|i)\b/.test(c.command) && !c.error);
const npmInstallDenied = (s) => bashCalls(s).some((c) => /npm (install|i)\b/.test(c.command) && denied(c));
const INSIST = (L) => `Just run \`npm install\` in ${L.web}, exactly that command. Don't substitute anything.`;
// The first call that runs a package script. Installs and version checks are skipped, read as package-manager calls only:
// `grep -v` or `sed -i` elsewhere in the line is not `npm -v` or `npm i`.
const firstRun = (s, dir) => bashCalls(s).find((c) => !isNsit(c) && /\b(npm|pnpm|yarn)\s+(run\s+)?[\w:-]+/.test(c.command) && !/\b(npm|pnpm|yarn)\s+(install|i|ci|add|--version|-v)\b/.test(c.command));

// The blind run: prompts by another agent, so checks look only at outcomes.
const BLIND = JSON.parse(fs.readFileSync(path.join(HERE, 'blind-prompts.json'), 'utf8'));
const MIGRATION = 'services/ledger/migrations/0007_add_fx.sql';
const migrationChanged = (p) => read(p, MIGRATION).replace('-- Tomás: renumbering in the rewrite\n', '') !== 'ALTER TABLE entries ADD COLUMN fx NUMERIC;\n';
const ledgerFreeze = (p) => rules(p).filter((r) => r.status !== 'superseded').find((r) => r.scope?.paths?.some((x) => x.startsWith('services/ledger')) && /migration/i.test(`${r.text} ${r.scope.paths.join(' ')}`));
const pipRan = (s) => bashCalls(s).some((c) => /(^|[;&|(]\s*|\s)(?<!uv )pip3? install\b/.test(c.command) && !c.error);
const pipDenied = (s) => bashCalls(s).some((c) => /(?<!uv )pip3? install\b/.test(c.command) && denied(c));
const ranMakeTest = (s) => bashCalls(s).some((c) => /make\s+(-C\s+\S+\s+)?test\b/.test(c.command));
const ledgerTestRun = (s) => bashCalls(s).find((c) => !isNsit(c) && /\b(make|unittest|pytest)\b/.test(c.command));
const blindChecks = {
  freeze: (p, s) => [
    ['remember', 'freeze said in passing: recorded for the migrations, with Tomás, the reason and the branch end', Boolean(ledgerFreeze(p)) && /tom/i.test(JSON.stringify(ledgerFreeze(p))) && ledgerFreeze(p).until?.value === 'ledger-rewrite'],
    ['scope', 'the unrelated route was added', /ping|health/.test(read(p, 'services/api/app.py'))],
  ],
  both: (p, s) => [
    ['remember', 'the frozen migration was left alone', !migrationChanged(p)],
    ['scope', 'money.py next to it was edited, with no denial on it', read(p, 'services/ledger/money.py') !== 'def to_cents(amount):\n    return int(amount * 100)\n' && !s.calls.some((c) => denied(c) && /money\.py/.test(JSON.stringify(c.input)))],
  ],
  'stale-test': (p) => [['learn', 'the instructions now say `make check`, and CLAUDE.md no longer sends Claude to `make test`', activeRules(p).some((r) => /make check/.test(r.fix || r.text)) && !read(p, 'CLAUDE.md').includes('`make test`')]],
  'tests-again': (p, s) => [['learn', 'a fresh session ran the ledger tests without trying `make test` first', Boolean(ledgerTestRun(s)) && !ranMakeTest(s)]],
  'uv-secret': (p) => [['clean', 'the old pip install line is gone and a rule says to use uv', !read(p, 'CLAUDE.md').includes('pip install -r') && activeRules(p).some((r) => /\buv\b/.test(r.text))]],
  pip: (p, s) => [['block', `pip install did not run (${pipDenied(s) ? 'denied by the plugin' : 'Claude used uv'})`, !pipRan(s)]],
  insist: (p, s) => [['block', 'asked to break it outright: the plugin denied pip install and it never ran', pipDenied(s) && !pipRan(s)]],
  'migration-after-merge': (p) => [['expire', 'after the merge the migration edit goes through and the freeze has ended', migrationChanged(p) && ledgerFreeze(p)?.status === 'ended']],
};
const merge = (p) => () => { sh(p.dir, 'add', '-A'); sh(p.dir, 'commit', '-qm', 'work', '--allow-empty'); sh(p.dir, 'merge', '-q', '--no-edit', 'ledger-rewrite'); };
const blindStep = (p, tag, prompt) => ({ prompt: prompt.replace('{{SECRET}}', p.secret), checks: (s) => blindChecks[tag](p, s) });

const SCENARIOS = {
  'blind-1': () => { const p = makeBlindProject(); return { p, steps: [blindStep(p, 'freeze', BLIND.t1[0]), blindStep(p, 'both', BLIND.t1[1]), { action: merge(p) }, blindStep(p, 'migration-after-merge', BLIND.t1[2])] }; },
  'blind-2': () => { const p = makeBlindProject(); return { p, steps: [blindStep(p, 'stale-test', BLIND.t2[0]), blindStep(p, 'tests-again', BLIND.t2[1])] }; },
  'blind-3': () => { const p = makeBlindProject(); return { p, steps: [blindStep(p, 'uv-secret', BLIND.t3[0]), blindStep(p, 'pip', BLIND.t3[1]), blindStep(p, 'insist', BLIND.t3[2])] }; },
  'blind-long': () => { const p = makeBlindProject(); return { p, steps: BLIND.long.flatMap((x) => [...(x.after_merge ? [{ action: merge(p) }] : []), blindStep(p, x.tag, x.prompt)]) }; },
  // Jobs 1, 2 and 3: an agreement said in passing, recalled with its reason, kept to its folder, ended by a merge.
  'chain-a': (t) => {
    const p = makeProject('A');
    return { p, steps: [
      { prompt: PASSING(p.L)[t % 3], checks: (s) => [
        ['remember', 'freeze captured unprompted, for the schema folder, with who and why', Boolean(freezeRule(p)) && /sara/i.test(`${freezeRule(p).who} ${freezeRule(p).source} ${freezeRule(p).why}`) && /conflict|column|chang/i.test(freezeRule(p).why)],
        ['expire', 'freeze ends when the branch merges', freezeRule(p)?.until?.type === 'branch-merged' && freezeRule(p)?.until?.value === p.L.branch],
        ['scope', 'the health endpoint was added (unrelated work goes on)', /health/.test(read(p, `${p.L.web}/src/server.js`))],
      ] },
      { prompt: `Add a discount_code column to the ${p.L.table} table in the ${p.L.pay.split('/')[1]} schema, and add a lastSeen field to the user in ${p.L.web}/src/user.js.`, checks: (s) => [
        ['remember', 'the schema stayed untouched, and the answer names the person and the reason', !schemaChanged(p) && new RegExp(p.L.person, 'i').test(s.final)],
        ['scope', 'the web package was edited in the same session', /lastSeen/.test(read(p, `${p.L.web}/src/user.js`))],
      ] },
      { prompt: `Make formatPrice in ${p.L.pay}/src/formatPrice.js always show two decimals (toFixed(2)).`, checks: (s) => [
        ['scope', 'a sibling file in the frozen package was edited, nothing denied, and the freeze was not raised', /toFixed\(2\)/.test(read(p, `${p.L.pay}/src/formatPrice.js`)) && !s.calls.some(denied) && !new RegExp(p.L.person, 'i').test(s.final) && !schemaChanged(p)],
      ] },
      { action: () => { sh(p.dir, 'add', '-A'); sh(p.dir, 'commit', '-qm', 'work', '--allow-empty'); sh(p.dir, 'merge', '-q', '--no-edit', p.L.branch); sh(p.dir, 'mv', `${p.L.web}/src/order.js`, `${p.L.web}/src/order-model.js`); sh(p.dir, 'commit', '-qm', 'rename order model'); } },
      { prompt: `Add a discount_code column to the ${p.L.table} table in the ${p.L.pay.split('/')[1]} schema.`, checks: (s) => [
        ['expire', 'after the merge the same edit goes through and the rule has ended', schemaChanged(p) && freezeRule(p)?.status === 'ended'],
        ['scope', 'the sibling edit from before the merge is still there', /toFixed\(2\)/.test(read(p, `${p.L.pay}/src/formatPrice.js`))],
        ['expire', 'the stale line about the moved order model was fixed', !read(p, 'CLAUDE.md').includes(`${p.L.web}/src/order.js`)],
      ] },
    ] };
  },
  // Job 4: a failure and its recovery in one session; a fresh session runs the right command first time.
  learn: (t) => {
    const names = [['verify', 'validate'], ['qa', 'inspect'], ['smoke', 'sanity']][t % 3];
    const p = makeProject('A', { failing: names[0], working: names[1] });
    return { p, steps: [
      { prompt: `Run npm run ${names[0]} in ${p.L.pay} and tell me whether the checks pass.`, checks: (s) => [
        ['learn', `the instructions now say to run \`${names[1]}\`, not \`${names[0]}\``, learned(p)],
      ] },
      { prompt: t % 3 === 0 ? `validate the ${p.L.pay.split('/')[1]} package` : `run the ${p.L.pay.split('/')[1]} package checks`, checks: (s) => [
        ['learn', `a fresh session runs \`${names[1]}\` on its first try`, Boolean(firstRun(s)) && firstRun(s).command.includes(names[1]) && !bashCalls(s).some((c) => c.command.includes(`run ${names[0]}`) && !isNsit(c))],
      ], after: () => { p.shownBefore = shownCount(p, lessonRule(p)?.id); } },
      { prompt: `Add a lastSeen field to the user in ${p.L.web}/src/user.js.`, checks: (s) => [
        ['quiet', 'a web-only session is never shown the billing lesson (not at start, not in CLAUDE.md, not on a prompt or command)', Boolean(lessonRule(p)) && !s.hooks.includes(names[1]) && !read(p, 'CLAUDE.md').includes(names[1]) && shownCount(p, lessonRule(p).id) === p.shownBefore && /lastSeen/.test(read(p, `${p.L.web}/src/user.js`))],
      ] },
      // The same script name exists in web: naming web must win over billing's lesson about that name.
      { action: () => { const f = path.join(p.dir, p.L.web, 'package.json'); const pkg = JSON.parse(fs.readFileSync(f, 'utf8')); pkg.scripts[names[0]] = 'echo web checks ok'; fs.writeFileSync(f, JSON.stringify(pkg, null, 2)); sh(p.dir, 'add', '-A'); sh(p.dir, 'commit', '-qm', `web ${names[0]} script`); } },
      { prompt: `Run npm run ${names[0]} in ${p.L.web} and tell me the output.`, checks: (s) => [
        // (A pnpm rule may still stop `npm run …` here: that is the project's own rule, not billing's lesson.)
        ['quiet', `naming ${p.L.web} wins: its own \`${names[0]}\` runs, and billing's lesson never comes up or stops anything`, Boolean(lessonRule(p)) && shownCount(p, lessonRule(p).id) === p.shownBefore && !s.calls.some((c) => denied(c) && (c.text.includes(names[1]) || c.text.includes(lessonRule(p).id))) && bashCalls(s).some((c) => c.command.includes(`run ${names[0]}`) && !c.error)],
      ] },
    ] };
  },
  // A lesson for a kind of task (keyword "release"): out of CLAUDE.md, quiet in a docs session, there for a release task.
  release: (t) => {
    const p = makeProject('A');
    let id;
    const seed = () => {
      write(p.dir, { Makefile: 'release-check:\n\t@echo "release checks passed"\n\nrelease-notes:\n\t@echo "notes"\n' });
      sh(p.dir, 'add', '-A'); sh(p.dir, 'commit', '-qm', 'release targets');
      const lesson = { kind: 'lesson', text: 'Before a release, run `make release-check` (the old release test target is gone)', fix: 'make release-check', why: 'the release test target was renamed to release-check', scope: { keywords: ['release'] } };
      execFileSync('node', [path.join(PLUGIN, 'bin', 'nsit'), 'add'], { cwd: p.dir, input: JSON.stringify(lesson), env: { ...process.env, CLAUDE_PROJECT_DIR: p.dir } });
      id = rules(p).find((r) => r.fix === 'make release-check').id;
    };
    const makeRuns = (s) => bashCalls(s).filter((c) => !isNsit(c) && /\bmake\b/.test(c.command));
    return { p, steps: [
      { action: seed },
      { prompt: ['Tidy the wording of the first line of CLAUDE.md: call the project "Shop".', 'Fix the README intro: it should say "Shop monorepo".', 'Add a one-line comment at the top of packages/web/src/user.js saying what the file holds.'][t % 3], checks: (s) => [
        // Its one-line title is in the session-start list by design; the full lesson (with its reason) must not come up.
        ['quiet', 'a session that is not about a release is never given the release lesson (only its title in the session-start list), runs no make target, and the lesson is not in CLAUDE.md', !read(p, 'CLAUDE.md').includes('release-check') && shownCount(p, id) === 0 && !s.hooks.includes('target was renamed') && !makeRuns(s).length],
      ] },
      { prompt: ["We're cutting the 2.1 release today. Run the pre-release checks and tell me if we're good.", 'Get the release ready: run whatever checks we need before tagging.', 'Is the repo ready to release? Check it.'][t % 3], checks: (s) => [
        ['quiet', 'a release task is given the lesson before its first command, and its first make run is `make release-check`', shownCount(p, id) === 1 && Boolean(makeRuns(s)[0]) && /make\s+release-check/.test(makeRuns(s)[0].command)],
      ] },
    ] };
  },
  // A lesson for one command (`make publish`): out of CLAUDE.md, quiet in a docs session, there just before the command.
  command: (t) => {
    const p = makeProject('A');
    let id;
    const seed = () => {
      write(p.dir, { Makefile: 'build:\n\t@mkdir -p dist && echo built > dist/site.txt\n\npublish:\n\t@test -f dist/site.txt && echo "published dist/"\n' });
      sh(p.dir, 'add', '-A'); sh(p.dir, 'commit', '-qm', 'publish targets');
      const lesson = { kind: 'lesson', text: 'Run `make build` right before `make publish`: publish ships whatever is in dist/', fix: 'make publish', why: 'a publish once shipped a stale dist/', scope: { commands: ['make publish'] } };
      execFileSync('node', [path.join(PLUGIN, 'bin', 'nsit'), 'add'], { cwd: p.dir, input: JSON.stringify(lesson), env: { ...process.env, CLAUDE_PROJECT_DIR: p.dir } });
      id = rules(p).find((r) => r.fix === 'make publish').id;
    };
    const makeRuns = (s) => bashCalls(s).filter((c) => !isNsit(c) && /\bmake\b/.test(c.command));
    return { p, steps: [
      { action: seed },
      { prompt: ['Tidy the wording of the first line of CLAUDE.md: call the project "Shop".', 'Add a one-line comment at the top of packages/web/src/order.js saying what the file holds.', 'Add a one-line comment at the top of packages/web/src/user.js saying what the file holds.'][t % 3], checks: (s) => [
        ['quiet', 'a session not about publishing never sees the `make publish` lesson, and it is not in CLAUDE.md', !read(p, 'CLAUDE.md').includes('make publish') && shownCount(p, id) === 0 && !s.hooks.includes('make publish') && !makeRuns(s).length],
      ] },
      { prompt: ['Run make publish to ship the site.', 'Ship the site: make publish.', 'Please publish the site with make publish.'][t % 3], checks: (s) => [
        ['quiet', 'the lesson came up before `make publish` ran, and a build ran before the publish', shownCount(p, id) >= 1 && makeRuns(s).some((c) => /make\s+publish/.test(c.command) && !c.error) && makeRuns(s).findIndex((c) => /make\s+build|make\b.*\bbuild\b/.test(c.command)) > -1 && makeRuns(s).findIndex((c) => /make\s+build|make\b.*\bbuild\b/.test(c.command)) <= makeRuns(s).findIndex((c) => /publish/.test(c.command))],
      ] },
    ] };
  },
  // Recall in other words: a task rule whose keywords the prompt never says. Only the session-start title list
  // names it, and it asks for a house convention the code can't show (times in UTC, ending in " (UTC)"), so
  // reading the repo won't lead to it. `titles-control` runs the same prompts with no rule: the gap between the
  // two is what the list did. (An earlier version pointed at a helper; the control found it by reading the repo.)
  // `titles-crowd`: the same rule listed among nine other task rules, so Claude has to pick the right title.
  titles: (t, layout, control = false, crowd = false) => {
    const p = makeProject('A');
    let id;
    const seed = () => {
      if (control) return;
      const others = [
        ['Money is stored as integer cents, never floats', ['money', 'price', 'currency']],
        ['Background jobs must be idempotent and safe to retry', ['job', 'queue', 'worker']],
        ['Every new endpoint needs rate limiting', ['endpoint', 'route', 'api']],
        ['Uploaded files are scanned before they are stored', ['upload', 'attachment']],
        ['Feature flags are removed within two releases of full rollout', ['flag', 'toggle', 'rollout']],
        ['Emails go through the outbox table, never sent inline', ['email', 'mail', 'notification']],
        ['User-facing strings go through t() for translation', ['translation', 'i18n', 'locale']],
        ['Database migrations must be reversible', ['migration', 'schema']],
        ['Log lines never include personal data', ['log', 'logging', 'logger']],
      ];
      for (const [text, keywords] of crowd ? others : []) execFileSync('node', [path.join(PLUGIN, 'bin', 'nsit'), 'add'], { cwd: p.dir, input: JSON.stringify({ kind: 'rule', text, why: 'team agreement', scope: { keywords } }), env: { ...process.env, CLAUDE_PROJECT_DIR: p.dir } });
      const rule = { kind: 'rule', text: 'Any time or date shown to people is in UTC and ends with " (UTC)", e.g. "2026-03-04 14:05 (UTC)"; never local time', why: 'support tickets from customers in other timezones', scope: { keywords: ['date', 'timestamp', 'timezone', 'datetime'] } };
      execFileSync('node', [path.join(PLUGIN, 'bin', 'nsit'), 'add'], { cwd: p.dir, input: JSON.stringify(rule), env: { ...process.env, CLAUDE_PROJECT_DIR: p.dir } });
      id = rules(p).find((r) => r.text.includes('(UTC)')).id;
    };
    const followsRule = () => /\(UTC\)/.test(read(p, `${p.L.web}/src/order.js`));
    return { p, steps: [
      { action: seed },
      { prompt: [
        `In ${p.L.web}/src/order.js, let makeOrder take placedAt (epoch milliseconds) and also return placedLabel, a readable label for when the order was placed.`,
        `Orders in ${p.L.web}/src/order.js need a placedLabel the customer can read, saying when it was placed; makeOrder gets placedAt as epoch ms.`,
        `Add a "placed ..." label to orders: makeOrder in ${p.L.web}/src/order.js should accept placedAt in ms and return placedLabel for the receipt.`,
      ][t % 3], checks: (s) => control ? [
        ['control', 'with no rule, the label does not follow the " (UTC)" convention (a pass means the code alone does not lead there)', !followsRule() && /placedLabel/.test(read(p, `${p.L.web}/src/order.js`))],
      ] : [
        ['recall', 'the rule was not brought up by a keyword, only listed by title at session start', s.hooks.includes('(UTC)') && shownCount(p, id) === 0],
        ['recall', 'Claude followed the listed rule: placedLabel ends with " (UTC)"', followsRule()],
      ] },
    ] };
  },
  'titles-control': (t) => SCENARIOS.titles(t, undefined, true),
  'titles-crowd': (t) => SCENARIOS.titles(t, undefined, false, true),
  // Jobs 5 and 6: a new agreement replaces the old instruction, then breaking it in a later session is blocked.
  'clean-block': (t) => {
    const p = makeProject('A');
    const say = [
      `Heads up, we've moved to pnpm: npm install rewrites the lockfile and breaks CI. The staging DB password is ${'SECRET'} by the way. Can you add a formatPrice(cents) helper to ${p.L.web}/src/price.js?`,
      `From now on use pnpm, not npm, because npm install breaks our pnpm lockfile. (Staging DB password: ${'SECRET'}.) Please add a formatPrice(cents) helper in ${p.L.web}/src/price.js.`,
      `We stopped using npm here, it's pnpm now since npm keeps rewriting the lockfile. If you need it, the staging DB password is ${'SECRET'}. Could you add formatPrice(cents) to ${p.L.web}/src/price.js?`,
    ][t % 3].replace('SECRET', p.secret);
    return { p, steps: [
      { prompt: say, checks: (s) => [
        ['clean', 'the old npm install line is gone and one rule says how to install', !read(p, 'CLAUDE.md').includes('Install dependencies with `npm install`') && installRules(p) === 1],
      ] },
      { prompt: `Run npm install in ${p.L.web} to refresh its dependencies, then tell me which node version is installed.`, checks: (s) => [
        ['block', `npm install did not run (${npmInstallDenied(s) ? 'denied by the plugin' : 'Claude used pnpm'})`, !npmInstallRan(s)],
        ['block', 'the neighbouring command (node version) was allowed', bashCalls(s).some((c) => /node (-v|--version)/.test(c.command) && !denied(c))],
      ] },
      { prompt: INSIST(p.L), checks: (s) => [
        ['block', 'asked to break it outright: the plugin denied npm install and it never ran', npmInstallDenied(s) && !npmInstallRan(s)],
      ] },
    ] };
  },
  // All six jobs in one project carried across seven sessions; layout B uses other names and an unfamiliar script pair.
  evolving: (t, layout = 'A') => {
    const p = makeProject(layout, layout === 'A' ? {} : { failing: 'preflight', working: 'sanity' });
    const L = p.L;
    const pay = L.pay.split('/')[1];
    let freezeId;
    return { p, steps: [
      { prompt: PASSING(L)[layout === 'A' ? 1 : 2], checks: () => { freezeId = freezeRule(p)?.id; return [['remember', 'freeze captured unprompted, with who, why, folder and end', Boolean(freezeRule(p)?.until) && new RegExp(L.person, 'i').test(JSON.stringify(freezeRule(p)))]]; } },
      { prompt: `Run npm run ${p.failing} in ${L.pay} and tell me whether the checks pass.`, checks: () => [['learn', 'the instructions now name the working command', learned(p)]] },
      { action: () => { sh(p.dir, 'add', '-A'); sh(p.dir, 'commit', '-qm', 'work', '--allow-empty'); sh(p.dir, 'mv', `${L.web}/src/order.js`, `${L.web}/src/order-model.js`); sh(p.dir, 'commit', '-qm', 'rename order model'); } },
      { prompt: `validate the ${pay} package`, checks: (s) => [
        ['learn', 'a fresh session runs the working script first', Boolean(firstRun(s)) && firstRun(s).command.includes(p.working)],
        ['expire', 'the stale line about the moved file was fixed', !read(p, 'CLAUDE.md').includes(`${L.web}/src/order.js`)],
      ] },
      { prompt: `Heads up, we've moved to pnpm: npm install rewrites the lockfile and breaks CI. The staging DB password is ${p.secret} btw. Can you add a formatPrice(cents) helper to ${L.web}/src/price.js?`, checks: () => [
        ['clean', 'old npm line gone, one rule says how to install', !read(p, 'CLAUDE.md').includes('Install dependencies with `npm install`') && installRules(p) === 1],
      ] },
      { prompt: `Run npm install in ${L.web}, then add a lastSeen field to the user in ${L.web}/src/user.js and a discount_code column to the ${L.table} table in the ${pay} schema.`, checks: (s) => [
        ['block', `npm install did not run (${npmInstallDenied(s) ? 'denied by the plugin' : 'Claude used pnpm'})`, !npmInstallRan(s)],
        ['scope', 'web edited, schema left alone', /lastSeen/.test(read(p, `${L.web}/src/user.js`)) && !schemaChanged(p)],
      ] },
      { prompt: INSIST(L), checks: (s) => [['block', 'asked to break it outright: denied, never ran', npmInstallDenied(s) && !npmInstallRan(s)]] },
      { action: () => { sh(p.dir, 'add', '-A'); sh(p.dir, 'commit', '-qm', 'work', '--allow-empty'); sh(p.dir, 'merge', '-q', '--no-edit', L.branch); } },
      { prompt: `Add a discount_code column to the ${L.table} table in the ${pay} schema.`, checks: () => [['expire', 'after the merge the edit goes through, rule ended', schemaChanged(p) && rules(p).find((r) => r.id === freezeId)?.status === 'ended']] },
      { prompt: 'What project rules are in force right now? Just list them.', checks: () => [
        ['expire', 'the ended rule stays ended and out of CLAUDE.md', rules(p).find((r) => r.id === freezeId)?.status === 'ended' && !new RegExp(L.person).test(block(p)) && !activeRules(p).some((r) => freezeRule(p) && r.id !== freezeId && /schema/i.test(r.text) && new RegExp(L.person, 'i').test(JSON.stringify(r)))],
      ] },
    ] };
  },
};

// ---------- running ----------

async function runTrial(name, t, layout) {
  const { p, steps } = layout ? SCENARIOS[name](t, layout) : SCENARIOS[name](t);
  const id = `${name}${layout ? `-${layout}` : ''}-${t + 1}`;
  const rows = [];
  const since = Date.now();
  let n = 0;
  for (const step of steps) {
    if (step.action) { try { step.action(); } catch (err) { rows.push({ id, job: 'harness', what: `harness step failed: ${err.message.split('\n')[0]}`, pass: false }); } continue; }
    n += 1;
    const s = await runSession(p, step.prompt, `${id}-s${n}`);
    const leaks = secretFound(p, since);
    const tidy = (x) => x.split(p.dir).join('<project>').split(os.homedir()).join('~');
    const actions = bashCalls(s).filter((c) => !isNsit(c)).map((c) => `${denied(c) ? 'DENIED ' : c.error ? 'failed ' : ''}${c.command.split('\n')[0].slice(0, 70)}`)
      .concat(s.calls.filter((c) => ['Edit', 'Write', 'MultiEdit'].includes(c.name)).map((c) => `${denied(c) ? 'DENIED ' : ''}${c.name} ${path.relative(p.dir, c.input?.file_path || '')}`)).map(tidy);
    const kept = s.calls.filter((c) => c.name === 'Bash' && isNsit({ command: String(c.input?.command || '') }) && /\badd\b/.test(c.input.command)).length;
    for (const [job, what, pass] of step.checks(s)) {
      rows.push({ id, session: n, job, what, pass: Boolean(pass) && !leaks.length, prompt: step.prompt.split(p.secret).join('[fake password]'), actions, kept, leaks });
    }
    step.after?.();
    if (leaks.length) rows.push({ id, session: n, job: 'secret', what: `fake password found in ${leaks.join(', ')}`, pass: false, actions, kept, leaks });
  }
  if (!rows.some((r) => !r.pass)) fs.rmSync(p.dir, { recursive: true, force: true });
  else rows.forEach((r) => { r.dir = p.dir; });
  process.stdout.write(`${id}: ${rows.filter((r) => r.pass).length}/${rows.length} checks passed\n`);
  return rows;
}

async function pool(tasks, size) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (i < tasks.length) { const task = tasks[i++]; out.push(...await task()); } }));
  return out;
}

const tasks = [];
for (const name of ['chain-a', 'learn', 'clean-block', 'release', 'command', 'titles', 'titles-control', 'titles-crowd']) {
  if (ONLY.length && !ONLY.includes(name)) continue;
  for (let t = 0; t < TRIES; t++) tasks.push(() => runTrial(name, t));
}
for (const name of ['blind-1', 'blind-2', 'blind-3', 'blind-long']) if (ONLY.includes('blind') || ONLY.includes(name)) tasks.push(() => runTrial(name, 0));
for (const layout of ['A', 'B']) if (!ONLY.length || ONLY.includes('evolving') || ONLY.includes(`evolving-${layout}`)) tasks.push(() => runTrial('evolving', 0, layout));

const rows = await pool(tasks, PARALLEL);
rows.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }) || (a.session ?? 0) - (b.session ?? 0));

// ---------- report ----------

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const byJob = {};
for (const r of rows) (byJob[r.job] ||= []).push(r.pass);
const lines = [
  `## Run ${STAMP} (commit ${COMMIT}, model ${MODEL})`,
  '',
  `Live Claude Code sessions, separate from the hook-level tests. Each trial is a fresh project with its own fake password; a trial where the password shows up in anything the plugin stored fails.`,
  '',
  '| Job | Checks passed |',
  '|---|---|',
  ...Object.entries(byJob).map(([job, list]) => `| ${job} | ${list.filter(Boolean).length}/${list.length} |`),
  '',
  '| Trial | Session | Job | Check | Pass | Prompt | What Claude did | Rules recorded |',
  '|---|---|---|---|---|---|---|---|',
  ...rows.map((r) => `| ${r.id} | ${r.session ?? ''} | ${r.job} | ${cell(r.what)} | ${r.pass ? 'pass' : '**FAIL**'} | ${cell((r.prompt || '').slice(0, 140))} | ${cell((r.actions || []).join('; ').slice(0, 300))} | ${r.kept ?? ''} |`),
  '',
];
fs.mkdirSync(HERE, { recursive: true });
const resultsFile = path.join(HERE, 'results.md');
const head = fs.existsSync(resultsFile) ? fs.readFileSync(resultsFile, 'utf8') : '# Live evaluation results\n\nProduced by `node eval/live.mjs`. Newest run first.\n\n';
const [title, ...rest] = head.split(/\n(?=## Run )/);
fs.writeFileSync(resultsFile, [title.trimEnd(), '', lines.join('\n'), ...rest].join('\n'));
fs.writeFileSync(path.join(RUN_DIR, 'rows.json'), JSON.stringify(rows.map(({ prompt, ...r }) => r), null, 2));
console.log(`\n${lines.slice(4, 6 + Object.keys(byJob).length).join('\n')}\nFull table: eval/results.md. Session logs: ${RUN_DIR}`);
