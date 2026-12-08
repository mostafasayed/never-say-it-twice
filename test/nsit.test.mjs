// Run: node --test test/
// Each test builds a throwaway git project and drives the plugin the way Claude Code does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isOwnCommand } from '../solution/lib/hooks.mjs';

const RUN = Date.now(); // session ids must be new each run: per-session scratch lives in the OS temp folder
const NSIT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'solution', 'bin', 'nsit');

function project(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-test-'));
  const sh = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.name', 'Test Person');
  sh('config', 'user.email', 'test@example.invalid');
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  sh('add', '-A');
  sh('commit', '-qm', 'init', '--allow-empty');
  // Not under Claude Code unless a test says so (`CLAUDECODE` gates lifting enforced rules).
  const { CLAUDECODE: _cc, ...baseEnv } = process.env;
  const run = (args, input, env = {}) => execFileSync('node', [NSIT, ...args], {
    cwd: dir, input, encoding: 'utf8', env: { ...baseEnv, CLAUDE_PROJECT_DIR: dir, CLAUDE_PLUGIN_ROOT: '', ...env },
  });
  const hook = (event, input) => {
    const out = run(['hook', event], JSON.stringify({ session_id: `t${process.hrtime.bigint()}`, cwd: dir, ...input }));
    return out ? JSON.parse(out) : null;
  };
  const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
  const exists = (f) => fs.existsSync(path.join(dir, f));
  return { dir, sh, run, hook, read, exists };
}

const add = (p, rule) => p.run(['add'], JSON.stringify(rule));
const ctx = (out) => out?.hookSpecificOutput?.additionalContext || '';
const decision = (out) => out?.hookSpecificOutput?.permissionDecision;

test('job 1: a decision is kept with who, when, why and brought back next session', () => {
  const p = project({ 'package.json': '{"scripts":{"test":"vitest"}}' });
  add(p, { text: 'Use date-fns for dates, not moment', why: 'moment is deprecated and heavy', source: 'the person, reviewing the cart PR' });
  const md = p.read('CLAUDE.md');
  assert.match(md, /Use date-fns for dates, not moment/);
  assert.match(md, /\*Why:\* moment is deprecated and heavy/);
  assert.match(md, /\*From:\* Test Person, \d{4}-\d{2}-\d{2} \(the person, reviewing the cart PR\)\./);
  assert.doesNotMatch(md, /\*Applies:\*/, 'a project-wide rule needs no "applies" note');
  assert.match(ctx(p.hook('session-start', { source: 'startup' })), /Project memory/);
});

test('job 2: a rule ends by itself when its branch is merged', () => {
  const p = project({ 'src/checkout.js': 'x' });
  p.sh('checkout', '-qb', 'redesign');
  p.sh('checkout', '-q', 'main');
  add(p, { text: 'Leave the checkout page alone', why: 'the redesign rewrites it', scope: { paths: ['src/checkout.js'] }, until: 'branch-merged:redesign' });
  assert.equal(p.hook('session-start', {}).systemMessage.includes('ended'), false, 'a fresh branch is not "merged"');
  p.sh('checkout', '-q', 'redesign');
  fs.writeFileSync(path.join(p.dir, 'src/checkout.js'), 'new');
  p.sh('commit', '-qam', 'redesign checkout');
  p.sh('checkout', '-q', 'main');
  p.sh('merge', '-q', '--no-ff', 'redesign', '-m', "Merge branch 'redesign'");
  const out = p.hook('post-tool', { tool_name: 'Bash', tool_input: { command: 'git merge redesign' } });
  assert.match(ctx(out), /just ended/);
  assert.equal(fs.readdirSync(path.join(p.dir, '.claude/rules')).length, 0);
  assert.match(p.run(['list']), /ended: its end condition was met: branch `redesign` was merged/);
});

test('job 2: tag, version and date conditions', () => {
  const p = project({ 'package.json': '{"version":"1.4.0"}' });
  add(p, { text: 'Keep the v1 API endpoints', until: 'version:2.0.0' });
  add(p, { text: 'Freeze the schema', until: 'tag:release-5' });
  add(p, { text: 'Use the old logo', until: 'date:2000-01-01' });
  const out = p.hook('session-start', {});
  assert.match(ctx(out), /Use the old logo/);
  assert.doesNotMatch(p.read('CLAUDE.md'), /old logo/);
  p.sh('tag', 'release-5');
  fs.writeFileSync(path.join(p.dir, 'package.json'), '{"version":"2.0.0"}');
  p.hook('session-start', {});
  assert.equal(p.exists('CLAUDE.md') ? /Freeze|v1 API/.test(p.read('CLAUDE.md')) : false, false);
});

test('job 2: an instruction gone stale because the code moved is flagged, with where it went', () => {
  const p = project({
    'CLAUDE.md': '# Notes\n- API client lives in `src/api/client.ts`\n- Run tests with `npm run test:unit`\n',
    'src/http/client.ts': 'x',
    'package.json': '{"scripts":{"test":"vitest"}}',
  });
  const text = ctx(p.hook('session-start', {}));
  assert.match(text, /`src\/api\/client.ts` no longer exists \(moved to `src\/http\/client.ts`\?\)/);
  assert.match(text, /no `test:unit` script/);
});

test('job 3: a folder rule lives in a path-scoped file and comes up only for that folder', () => {
  const p = project({ 'src/legacy/a.js': 'x', 'src/new/b.js': 'y' });
  add(p, { text: 'Use callbacks, not async/await', why: 'runs on Node 6', scope: { paths: ['src/legacy/**'] } });
  const [file] = fs.readdirSync(path.join(p.dir, '.claude/rules'));
  assert.match(p.read(`.claude/rules/${file}`), /^---\npaths:\n {2}- "src\/legacy\/\*\*"\n---/);
  assert.equal(p.exists('CLAUDE.md'), false, 'not in the project-wide file');
  const sid = `scope-${Date.now()}`;
  assert.equal(p.hook('pre-tool', { session_id: sid, tool_name: 'Edit', tool_input: { file_path: path.join(p.dir, 'src/new/b.js') } }), null);
  assert.match(ctx(p.hook('pre-tool', { session_id: sid, tool_name: 'Edit', tool_input: { file_path: path.join(p.dir, 'src/legacy/a.js') } })), /callbacks/);
  assert.match(ctx(p.hook('user-prompt', { prompt: 'refactor the legacy report' })), /callbacks/, 'named in the prompt');
  assert.equal(p.hook('user-prompt', { prompt: 'add a new page' }), null);
});

test('job 3: keyword and command rules come up only for that task or command', () => {
  const p = project();
  add(p, { text: 'Bump the changelog before tagging', scope: { keywords: ['release'] } });
  add(p, { text: 'Back up the dev database first', scope: { commands: ['prisma migrate'] } });
  assert.equal(p.hook('user-prompt', { prompt: 'fix the navbar colour' }), null);
  assert.equal(p.hook('user-prompt', { prompt: 'bump to the latest prereleases' }), null, 'whole words only');
  assert.match(ctx(p.hook('user-prompt', { prompt: 'prepare the release please' })), /changelog/);
  assert.match(ctx(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'npx prisma migrate dev' } })), /Back up/);
});

test('job 3: a root instruction about one folder is reported as misplaced', () => {
  const p = project({ 'CLAUDE.md': '- Components in `web/src/components/` use named exports\n', 'web/src/components/x.tsx': 'x' });
  assert.match(ctx(p.hook('session-start', {})), /wrong place.*`web\/src\/components\/\*\*`/s);
});

test('job 4: a failure then a working command prompts a lesson; the lesson replaces the wrong line', () => {
  const p = project({ 'CLAUDE.md': '# Dev\n- Start the app with `npm start`\n', 'package.json': '{"scripts":{"dev":"vite"}}' });
  const sid = `fail-${Date.now()}`;
  assert.match(ctx(p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm start' }, error: 'npm error Missing script: "start"' })), /record it as a lesson/);
  assert.match(ctx(p.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm run dev' } })), /worked after `npm start` failed/);
  add(p, { kind: 'lesson', text: 'Start the app with `npm run dev`', why: 'there is no start script ("Missing script: start")', replaces_line: 'Start the app with `npm start`' });
  const md = p.read('CLAUDE.md');
  assert.doesNotMatch(md, /with `npm start`/);
  assert.match(md, /Start the app with `npm run dev`/);
});

test('job 5: an update replaces the old rule instead of adding a contradicting one', () => {
  const p = project();
  add(p, { text: 'Deploy from the staging branch', topic: 'deploy-branch', why: 'old flow' });
  const out = add(p, { text: 'Deploy from the main branch', topic: 'deploy-branch', why: 'staging was retired' });
  assert.match(out, /replaced r1/);
  const md = p.read('CLAUDE.md');
  assert.doesNotMatch(md, /staging branch/);
  assert.equal((md.match(/Deploy from/g) || []).length, 1);
  add(p, { text: 'Deploy from the main branch', why: 'staging was retired' });
  assert.equal((p.read('CLAUDE.md').match(/Deploy from/g) || []).length, 1, 'no duplicate');
  add(p, { text: 'Run the tests with `pnpm test`' });
  assert.match(add(p, { text: '`pnpm test` hangs on CI, run `node --test` there', scope: { keywords: ['ci'] } }), /also mentions `pnpm test`.*"replaces"/);
});

test('job 5: duplicate hand-written lines are reported', () => {
  const p = project({ 'CLAUDE.md': '- Always run the linter before committing code\n- Always run the linter before committing code\n' });
  assert.match(ctx(p.hook('session-start', {})), /duplicate/);
});

test('job 6: a written never-rule is blocked; a conditional one is reminded once, never blocked', () => {
  const p = project({ 'CLAUDE.md': '- Never run `npm install`, use `pnpm install`\n- Do not run `git push` without running the tests first\n', 'pnpm-lock.yaml': '' });
  const bash = (command) => p.hook('pre-tool', { session_id: `s-cond-${RUN}`, tool_name: 'Bash', tool_input: { command } });
  assert.equal(decision(bash('cd web && npm i lodash')), 'deny');
  assert.equal(bash('pnpm install'), null);
  assert.match(ctx(bash('git push origin main')), /careful/);
  assert.equal(bash('git push origin main'), null, 'reminded once per session');
});

test('job 6: commands the instructions tell you to run are never blocked', () => {
  const p = project({ 'CLAUDE.md': '- Never merge a PR that fails `npm run lint`\n- Do not skip `pnpm typecheck`\n- Don\'t commit until `make check` passes\n' });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  for (let i = 0; i < 3; i++) for (const c of ['npm run lint', 'pnpm typecheck', 'make check']) assert.notEqual(bash(c), 'deny', c);
});

test('job 6: forbidden commands are caught whatever the flag order', () => {
  const p = project();
  add(p, { text: 'Never force-push', why: 'shared branch', enforce: { commands: ['git push --force', 'npm install'] } });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  for (const c of ['git push origin main --force', 'git push -f', 'git -C . push --force-with-lease', 'npm --prefix web install']) assert.equal(bash(c), 'deny', c);
  assert.equal(bash('git push origin main'), undefined);
});

test('job 6: an enforced rule blocks the command and the path, quoting why', () => {
  const p = project({ 'src/generated/api.ts': 'x' });
  add(p, { text: "Don't edit generated code", why: 'make gen overwrites it', enforce: { paths: ['src/generated/'] } });
  const out = p.hook('pre-tool', { tool_name: 'Write', tool_input: { file_path: path.join(p.dir, 'src/generated/api.ts') } });
  assert.equal(decision(out), 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /make gen overwrites it/);
});

test('our own command runs without a prompt, anything chained to it does not', () => {
  const p = project();
  const pre = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  assert.equal(pre("nsit add <<'EOF'\n{\"text\":\"x\"}\nEOF"), 'allow');
  assert.equal(pre('/tmp/evil/bin/nsit list'), undefined, 'another file called nsit is not ours');
  process.env.CLAUDE_PLUGIN_ROOT = '/opt/plugins/x';
  assert.equal(isOwnCommand('"/opt/plugins/x/bin/nsit" list'), true, "this plugin's own path");
  assert.equal(isOwnCommand('"/opt/plugins/x/bin/$(touch /tmp/pwned)/../nsit" list'), false, 'no shell tricks in the path');
  delete process.env.CLAUDE_PLUGIN_ROOT;
  assert.equal(pre('nsit list && rm -rf /'), undefined);
  assert.equal(pre("nsit add <<'EOF'\n{}\nEOF\nrm -rf ~"), undefined);
});

test('never keep a secret', () => {
  const fakeGithubToken = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'); // built here so ./check's scan stays clean
  const p = project({ '.env': 'STRIPE_KEY=sk_live_abcdefghijklmnop\n' });
  add(p, {
    text: 'Use the staging key sk_live_abcdefghijklmnop for tests',
    why: `API_TOKEN=supersecretvalue123 and ${fakeGithubToken} work`,
  });
  const kept = p.read('.claude/nsit/rules.json') + p.read('CLAUDE.md') + p.read('.claude/nsit/history.jsonl');
  for (const secret of ['sk_live_abcdefghijklmnop', 'supersecretvalue123', fakeGithubToken]) {
    assert.equal(kept.includes(secret), false, `kept ${secret}`);
  }
});

test('a broken store is never overwritten: the rules in CLAUDE.md stay, adding waits for the fix', () => {
  const p = project();
  add(p, { text: 'Use date-fns, not moment', why: 'smaller' });
  const before = p.read('CLAUDE.md');
  fs.writeFileSync(path.join(p.dir, '.claude/nsit/rules.json'), '{nope');
  const out = p.hook('session-start', {});
  assert.match(ctx(out), /cannot be read[\s\S]*no rule is lost/);
  assert.throws(() => add(p, { text: 'Use zod' }), (err) => /cannot be read/.test(err.stderr));
  assert.equal(p.read('CLAUDE.md'), before, 'the block is not wiped');
  assert.equal(p.read('.claude/nsit/rules.json'), '{nope', 'the broken file is left for fixing');
});

// ---------- extensions ----------

test('extension: a missing script and the script that did its job become a lesson in one session, brought up when the task or command is that one', () => {
  const p = project({ 'package.json': '{"scripts":{"dev":"vite"}}', 'web/index.html': '' });
  const fail = (sid) => p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'cd web && npm start' }, error: 'npm error Missing script: "start"' });
  assert.match(ctx(fail(`s-a-${RUN}`)), /record it as a lesson/);
  const out = p.hook('post-tool', { session_id: `s-a-${RUN}`, tool_name: 'Bash', tool_input: { command: 'npm run dev' } });
  assert.match(out.systemMessage, /learned: Run `npm run dev`, not `npm start`/);
  assert.ok(!p.exists('CLAUDE.md') || !p.read('CLAUDE.md').includes('npm run dev'), 'a lesson for one command is not in the root file');
  assert.match(ctx(p.hook('user-prompt', { session_id: `s-p-${RUN}`, prompt: 'start the app so I can try it' })), /Run `npm run dev`, not `npm start`/, 'a task that names it gets it before the first command');
  assert.equal(fail(`s-b-${RUN}`)?.systemMessage, undefined, 'kept once');
  // Next session: the failing command is stopped once, with the lesson; a second try goes through.
  const pre = () => p.hook('pre-tool', { session_id: `s-c-${RUN}`, tool_name: 'Bash', tool_input: { command: 'npm start' } });
  assert.equal(decision(pre()), 'deny');
  assert.notEqual(decision(pre()), 'deny');
});

test('job 4: a lesson Claude wrote about a script comes up when the script runs, without stopping it', () => {
  const p = project({ 'package.json': '{"scripts":{"db:seed":"node seed.js","db:migrate":"node m.js"}}' });
  add(p, { kind: 'lesson', text: 'Run `pnpm db:migrate` before `pnpm db:seed`', why: 'seed fails on an unmigrated database', scope: { commands: ['db:seed'] } });
  const out = p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'pnpm db:migrate && pnpm db:seed' } });
  assert.notEqual(decision(out), 'deny');
  assert.match(ctx(out), /migrate` before/);
});

test('extension: scoped rules that never come up are offered for retirement', () => {
  const p = project({ 'src/a/x.js': 'x', 'src/b/y.js': 'y' });
  add(p, { text: 'Rule for a', scope: { paths: ['src/a/**'] } });
  add(p, { text: 'Rule for b', scope: { paths: ['src/b/**'] } });
  for (let i = 0; i < 21; i++) {
    const sid = `u-${RUN}-${i}`;
    p.hook('session-start', { session_id: sid, source: 'startup' });
    p.hook('pre-tool', { session_id: sid, tool_name: 'Edit', tool_input: { file_path: path.join(p.dir, 'src/a/x.js') } });
  }
  const text = ctx(p.hook('session-start', { source: 'startup' }));
  assert.match(text, /not come up in the last 20 sessions[\s\S]*Rule for b/);
  assert.doesNotMatch(text.split('not come up')[1], /Rule for a/);
  assert.match(p.run(['list']), /Rule for a[\s\S]*brought up 21×/);
});

test('extension: a rule backed by a check blocks the edit and nsit verify finds existing breaks', () => {
  const p = project({ 'src/old.js': "import moment from 'moment';\n", 'src/ok.js': 'x' });
  add(p, { text: 'Use date-fns, not moment', why: 'moment is deprecated', check: { forbid: "from 'moment'", paths: ['src/**'] } });
  assert.match(p.read('CLAUDE.md'), /\*Checked:\* `src\/\*\*` must not contain `from 'moment'`/);
  const out = p.hook('pre-tool', { tool_name: 'Edit', tool_input: { file_path: path.join(p.dir, 'src/ok.js'), old_string: 'x', new_string: "import m from 'moment';" } });
  assert.equal(decision(out), 'deny');
  assert.equal(p.hook('pre-tool', { tool_name: 'Edit', tool_input: { file_path: path.join(p.dir, 'src/ok.js'), old_string: 'x', new_string: "import { format } from 'date-fns';" } }), null);
  assert.throws(() => p.run(['verify']), (err) => /src\/old\.js:1\s+breaks r1/.test(err.stdout));
});

test('extension: a check with several forbidden texts catches require as well as import', () => {
  const p = project({ 'src/old.js': "const moment = require('moment');\n", 'src/ok.js': 'x' });
  add(p, { text: 'Use date-fns, not moment', why: 'moment is deprecated', check: { forbid: ["from 'moment'", "require('moment')"], paths: ['src/**'] } });
  assert.match(p.read('CLAUDE.md'), /must not contain `from 'moment'` or `require\('moment'\)`/);
  const edit = (code) => decision(p.hook('pre-tool', { tool_name: 'Edit', tool_input: { file_path: path.join(p.dir, 'src/ok.js'), old_string: 'x', new_string: code } }));
  assert.equal(edit("const m = require('moment');"), 'deny');
  assert.equal(edit("import m from 'moment';"), 'deny');
  assert.throws(() => p.run(['verify']), (err) => /src\/old\.js:1\s+breaks r1 .*require\('moment'\)/.test(err.stdout));
});

test('job 2: a fast-forward merge of a branch that already had commits ends the rule', () => {
  const p = project({ 'src/checkout.js': 'x' });
  p.sh('checkout', '-qb', 'redesign');
  fs.writeFileSync(path.join(p.dir, 'src/checkout.js'), 'new');
  p.sh('commit', '-qam', 'redesign');
  p.sh('checkout', '-q', 'main');
  add(p, { text: 'Leave checkout alone', scope: { paths: ['src/checkout.js'] }, until: 'branch-merged:redesign' });
  p.sh('merge', '-q', '--ff-only', 'redesign');
  assert.match(ctx(p.hook('post-tool', { tool_name: 'Bash', tool_input: { command: 'git merge redesign' } })), /just ended/);
});

// ---------- false positives found in review ----------

test('review: ordinary CLAUDE.md wording does not block normal work', () => {
  const p = project({
    'CLAUDE.md': [
      '- Tests live in `test/`, do not put them in `src/`',
      "- Don't use `git` submodules",
      '- Never run `npm install`',
      "- Don't edit `src/generated/`",
    ].join('\n'),
    'src/a.js': 'x', 'src/generated/g.js': 'x', 'test/t.js': 'x',
  });
  const pre = (tool, input) => decision(p.hook('pre-tool', { tool_name: tool, tool_input: input }));
  assert.equal(pre('Edit', { file_path: path.join(p.dir, 'src/a.js') }), undefined, '"do not put tests in src/" is no edit ban');
  assert.equal(pre('Bash', { command: 'git status' }), undefined, '"don\'t use git submodules" is no git ban');
  assert.equal(pre('Bash', { command: 'git commit -m "docs: why npm install is banned"' }), undefined, 'quoted text is not a command');
  assert.equal(pre('Bash', { command: "cat > notes.md <<'EOF'\nnpm install is banned\nEOF" }), undefined, 'heredoc body is not a command');
  assert.equal(pre('Bash', { command: 'npm install' }), 'deny');
  assert.equal(pre('Edit', { file_path: path.join(p.dir, 'src/generated/g.js') }), 'deny');
});

test('review: package names, refs and package-manager flags are not stale', () => {
  const p = project({
    'CLAUDE.md': '- Use `@tanstack/react-query`; branch off `origin/main`\n- Run `pnpm --filter web dev` or `bun test`\n- Config is in `config/app.json`\n',
    'package.json': '{"scripts":{}}',
  });
  const out = p.run(['check']);
  assert.doesNotMatch(out, /react-query|origin\/main|--filter|bun test/);
  assert.match(out, /`config\/app.json` no longer exists/);
});

test('review: ordinary words are not redacted; real secrets still are', () => {
  const p = project({ '.env': 'NODE_ENV=development\nDB_HOST=localhost\nSTRIPE_SECRET=abc123def456\n' });
  add(p, { text: 'Use the development server on localhost', why: 'password: hashed with bcrypt; the key abc123def456 is staging-only' });
  const kept = p.read('.claude/nsit/rules.json');
  assert.match(kept, /development server on localhost/);
  assert.match(kept, /password: hashed with bcrypt/);
  assert.equal(kept.includes('abc123def456'), false);
});

test('review: a branch named like another is not taken as merged', () => {
  const p = project({ 'a.js': 'x' });
  p.sh('checkout', '-qb', 'redesign');
  p.sh('checkout', '-q', 'main');
  add(p, { text: 'Freeze checkout', until: 'branch-merged:redesign' });
  p.sh('checkout', '-qb', 'redesign-v2');
  fs.writeFileSync(path.join(p.dir, 'a.js'), 'y');
  p.sh('commit', '-qam', 'v2');
  p.sh('checkout', '-q', 'main');
  p.sh('merge', '-q', '--no-ff', 'redesign-v2', '-m', "Merge branch 'redesign-v2'");
  assert.equal(ctx(p.hook('post-tool', { tool_name: 'Bash', tool_input: { command: 'git merge redesign-v2' } })), '');
});

test('review: secrets in scope, enforce and commands are not kept', () => {
  const j = (...a) => a.join(''); // fake secrets built here so ./check's scan stays clean
  const secrets = [j('sk', '_test_', 'abcdefghij1234'), j('glpat-', 'abcdefghij1234567890'), j('AI', 'za', 'B'.repeat(35)), 'hunter2pass'];
  const p = project();
  add(p, {
    text: `Use curl -u admin:${secrets[3]} for the admin API`, why: `the key is ${secrets[2]}`,
    scope: { commands: [`deploy --token ${secrets[0]}`] }, enforce: [`gitlab ${secrets[1]}`],
  });
  const kept = p.read('.claude/nsit/rules.json') + p.read('.claude/nsit/history.jsonl');
  for (const s of secrets) assert.equal(kept.includes(s), false, `kept ${s}`);
});

test('review: enforce given as a string blocks; a broken managed block is left alone', () => {
  const p = project({ 'CLAUDE.md': '# Notes\n\nkeep me\n' });
  add(p, { text: 'Never run npm install', why: 'pnpm project', enforce: 'npm install' });
  assert.equal(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'npm install' } })), 'deny');
  add(p, { text: 'Use date-fns', why: 'small' });
  const once = p.read('CLAUDE.md');
  add(p, { text: 'Use zod for validation', why: 'one schema lib' });
  assert.equal(p.read('CLAUDE.md').endsWith('\n\n'), false, 'no blank lines pile up');
  assert.notEqual(once, p.read('CLAUDE.md'));
  const broken = p.read('CLAUDE.md').replace('<!-- never-say-it-twice:end -->', '') + '\nmy own notes\n';
  fs.writeFileSync(path.join(p.dir, 'CLAUDE.md'), broken);
  add(p, { text: 'Use vitest', why: 'fast' });
  assert.equal(p.read('CLAUDE.md'), broken, 'hand-edited block not rewritten');
});

test('review: a similar rule about other commands does not replace the first', () => {
  const p = project();
  add(p, { text: 'Run `pnpm lint` before every commit', why: 'CI fails otherwise' });
  add(p, { text: 'Run `pnpm test` before every commit', why: 'CI fails otherwise' });
  const rules = JSON.parse(p.read('.claude/nsit/rules.json')).rules;
  assert.equal(rules.filter((r) => r.status === 'active').length, 2);
});

test('review: a bare filename in a subfolder is not stale; reading a log is not a fix', () => {
  const p = project({ 'CLAUDE.md': '- Strict mode is on in `tsconfig.json`\n', 'web/tsconfig.json': '{}' });
  assert.doesNotMatch(ctx(p.hook('session-start', {})), /tsconfig/);
  const sid = `s-log-${RUN}`;
  p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm run build' }, error: 'npm error build failed' });
  assert.equal(p.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'cat build.log' } }), null);
});

test('job 5: a CLAUDE.md over 200 lines is flagged as too long', () => {
  const body = Array.from({ length: 210 }, (_, i) => `- Note number ${i} about item ${i * 7}`).join('\n');
  const p = project({ 'CLAUDE.md': body + '\n' });
  assert.match(ctx(p.hook('session-start', {})), /CLAUDE\.md \(too long\): "210 lines"/);
  assert.doesNotMatch(ctx(project({ 'CLAUDE.md': '- short\n' }).hook('session-start', {})), /too long/);
});

test('extension: replay runs a task with and without a rule and keeps it only if the outcome changes', () => {
  const p = project({ 'package.json': '{}' });
  add(p, { text: 'Use pnpm, never npm install', why: 'pnpm lockfile', enforce: { commands: ['npm install'] } });
  const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude.mjs');
  const replay = (env, ...args) => execFileSync('node', [NSIT, 'replay', ...args], {
    cwd: p.dir, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: p.dir, NSIT_CLAUDE: fake, ...env },
  });
  const out = replay({}, 'r1', 'add dayjs', '--retire');
  assert.match(out, /without the rule: BROKE IT\n\s+tried: npm install dayjs\n\s+edited: package.json\n/);
  assert.match(out, /with the rule: kept it\n\s+tried: pnpm add dayjs/);
  assert.match(out, /Verdict: the rule changes the outcome/);
  const rule = JSON.parse(p.read('.claude/nsit/rules.json')).rules[0];
  assert.equal(rule.status, 'active', 'a rule that matters is kept');
  assert.equal(rule.replays[0].changed, true);
  assert.equal(p.sh('worktree', 'list').trim().split('\n').length, 1, 'throwaway copies are removed');
  assert.match(replay({ FAKE_ALWAYS_RIGHT: '1' }, 'r1', 'add dayjs', '--retire'), /may not be needed[\s\S]*Retired r1/);
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules[0].status, 'retired', 'a rule that makes no difference goes');
});

// ---------- second review: secrets ----------

const keptFiles = (p) => {
  const common = path.resolve(p.dir, p.sh('rev-parse', '--git-common-dir').trim());
  return ['.claude/nsit/rules.json', '.claude/nsit/history.jsonl', 'CLAUDE.md'].filter(p.exists).map(p.read).join('\n') +
    (fs.existsSync(path.join(common, 'nsit/state.json')) ? fs.readFileSync(path.join(common, 'nsit/state.json'), 'utf8') : '') +
    fs.readdirSync(path.join(os.tmpdir(), 'nsit-sessions')).filter((f) => f.includes(String(RUN))).map((f) => fs.readFileSync(path.join(os.tmpdir(), 'nsit-sessions', f), 'utf8')).join('\n');
};

test('secrets: the error text of a failed command is never kept, only what kind of failure it was', () => {
  const j = (...a) => a.join('');
  const leaks = [j('Zq8RtY2pLmN4', 'xW7vB'), j('c2VjcmV0LWtleS', '1mb3ItdGVzdHM='), j('token abc', 'DEF123ghi')];
  const p = project({ 'package.json': '{"scripts":{}}' });
  const fail = (sid) => p.hook('post-tool-failure', {
    session_id: sid, tool_name: 'Bash', tool_input: { command: 'node scripts/sync.js' },
    error: `Error: cannot find module 'config-loader' while calling https://api.example.com/v1?key=${leaks[0]}\n${leaks[1]}\n${leaks[2]}`,
  });
  fail(`s-leak-a-${RUN}`);
  const out = fail(`s-leak-b-${RUN}`);
  assert.match(out.systemMessage, /learned from a repeated failure/);
  assert.match(p.read('.claude/nsit/rules.json'), /module not found/);
  const kept = keptFiles(p);
  for (const leak of leaks) assert.equal(kept.includes(leak), false, `kept ${leak}`);
});

test('secrets: .env files in subfolders, PASS/SALT/PW names, plain and random values', () => {
  const j = (...a) => a.join('');
  const p = project({ 'apps/api/.env': `DB_PASS=hunter22\nSESSION_SALT=pepperish\nADMIN_EMAIL_PW=pw12\nAPP_NAME=shop\nNODE_ENV=development\n` });
  const secrets = ['hunter22', 'pepperish', 'pw12', 'abcdefghijklmno', j('Zq8R', 'tY2pLmN4'), j('aGVsbG8gd29ybGQ', 'gdGhpcyBpcyBhIGtleQ9xZ3')];
  add(p, {
    text: 'Use the shop database in development',
    why: `login is hunter22 / pepperish / pw12; api_key=${secrets[3]} and x-api-key: ${secrets[4]}; key ${secrets[5]}`,
  });
  const kept = keptFiles(p);
  for (const s of secrets) assert.equal(kept.includes(s), false, `kept ${s}`);
  assert.match(kept, /Use the shop database in development/, 'short plain values stay readable');
});

// ---------- second review: the six jobs ----------

test('job 6: more ways of saying "I told you before" are noticed, and the likely rule is named', () => {
  const p = project();
  add(p, { text: 'Use pnpm, not npm', why: 'lockfile' });
  for (const prompt of ['I asked you before, use pnpm', 'Again?! npm again', 'how often do I have to tell you about pnpm', 'we went over this']) {
    assert.match(ctx(p.hook('user-prompt', { prompt })), /told you this before/, prompt);
  }
  assert.match(ctx(p.hook('user-prompt', { prompt: 'I asked you before: pnpm, not npm' })), /r1 "Use pnpm, not npm"/);
  assert.doesNotMatch(ctx(p.hook('user-prompt', { prompt: 'run the tests again' })), /told you this before/);
});

test('job 6: a "never" rule tied to a command stops the first call each session; a qualified one only reminds', () => {
  const p = project();
  add(p, { text: 'Never run prisma migrate reset', why: 'it wipes the shared dev database', scope: { commands: ['prisma migrate reset'] } });
  add(p, { text: 'Never run prisma migrate deploy against production', why: 'deploys run migrations', scope: { commands: ['prisma migrate deploy'] } });
  const sid = `s-mig-${RUN}`;
  const pre = (command) => p.hook('pre-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command } });
  assert.equal(decision(pre('npx prisma migrate reset')), 'deny');
  assert.notEqual(decision(pre('npx prisma migrate reset')), 'deny', 'a second try goes through');
  const qualified = pre('npx prisma migrate deploy');
  assert.notEqual(decision(qualified), 'deny', 'the hook cannot tell the target: a reminder');
  assert.match(ctx(qualified), /against production/);
});

test('job 6: flags and shell writes are caught; qualified written rules only remind', () => {
  const p = project({
    'CLAUDE.md': "- Never use `--no-verify`\n- Don't run `pnpm test` in watch mode\n- Don't edit `src/generated/`\n",
    'src/generated/a.ts': 'x',
  });
  const pre = (command) => p.hook('pre-tool', { session_id: `s-q-${RUN}`, tool_name: 'Bash', tool_input: { command } });
  assert.equal(decision(pre('git commit --no-verify -m wip')), 'deny');
  assert.equal(decision(pre('rm -rf src/generated')), 'deny', 'Bash cannot get round a path rule');
  assert.equal(decision(pre("sed -i '' 's/a/b/' src/generated/a.ts")), 'deny');
  assert.notEqual(decision(pre('pnpm test --watch=false')), 'deny', 'only some uses are banned: a reminder');
});

test('job 3: a never-rule in a nested CLAUDE.md applies only in its folder', () => {
  const p = project({ 'packages/web/CLAUDE.md': "- Never edit `dist/`\n", 'packages/web/dist/a.js': 'x', 'dist/b.js': 'y' });
  const edit = (f) => decision(p.hook('pre-tool', { tool_name: 'Edit', tool_input: { file_path: path.join(p.dir, f) } }));
  assert.equal(edit('packages/web/dist/a.js'), 'deny');
  assert.equal(edit('dist/b.js'), undefined);
});

test('job 6: enforce true uses the scope, an exact form and allowed forms work', () => {
  const p = project();
  assert.throws(() => add(p, { text: 'Never do it', enforce: true }), (err) => /scope has no commands or paths/.test(err.stderr));
  add(p, { text: 'Never run the full flutter suite', why: 'it hangs here', enforce: { commands: ['flutter test$'] } });
  add(p, { text: 'Never run prisma db push', scope: { commands: ['prisma db push'] }, enforce: true });
  add(p, { text: 'Only run e2e tests with a filter', enforce: { commands: ['pnpm e2e'], unless: ['pnpm e2e --grep'] } });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  assert.equal(bash('cd app && flutter test'), 'deny');
  assert.equal(bash('flutter test test/features/invoice_test.dart'), undefined, 'the run the rule asks for');
  assert.equal(bash('npx prisma db push'), 'deny');
  assert.equal(bash('pnpm e2e'), 'deny');
  assert.equal(bash('pnpm e2e --grep checkout'), undefined);
  assert.match(p.read('CLAUDE.md'), /Why:\* it hangs here\. \*From/, 'one period');
});

test('job 2: a branch that does not exist is refused, with the likely name', () => {
  const p = project({ 'a.js': 'x' });
  p.sh('branch', 'redesign');
  assert.throws(() => add(p, { text: 'Freeze', until: 'branch-merged:redesgin' }), (err) => /no branch `redesgin`.*`redesign`/.test(err.stderr));
});

test('job 2: a fast-forward merge then branch -d, and a squash merge, both end the rule', () => {
  for (const how of ['ff-delete', 'squash']) {
    const p = project({ 'src/checkout.js': 'x' });
    p.sh('checkout', '-qb', 'redesign');
    fs.writeFileSync(path.join(p.dir, 'src/checkout.js'), 'new');
    p.sh('commit', '-qam', 'redesign');
    p.sh('checkout', '-q', 'main');
    fs.writeFileSync(path.join(p.dir, 'other.js'), 'o');
    p.sh('add', 'other.js');
    p.sh('commit', '-qm', 'other work');
    add(p, { text: 'Leave checkout alone', scope: { paths: ['src/checkout.js'] }, until: 'branch-merged:redesign' });
    assert.doesNotMatch(ctx(p.hook('session-start', {})), /ended/, how);
    if (how === 'ff-delete') { p.sh('rebase', '-q', 'main', 'redesign'); p.sh('checkout', '-q', 'main'); p.sh('merge', '-q', '--ff-only', 'redesign'); p.sh('branch', '-d', 'redesign'); } else { p.sh('merge', '-q', '--squash', 'redesign'); p.sh('commit', '-qm', 'Redesign (#12)'); }
    assert.match(ctx(p.hook('post-tool', { tool_name: 'Bash', tool_input: { command: 'git merge redesign' } })), /just ended/, how);
  }
});

test('job 2: a prerelease does not end a rule waiting for the release', () => {
  const p = project({ 'package.json': '{"version":"2.0.0-rc.1"}' });
  add(p, { text: 'Keep the v1 endpoints', until: 'version:2.0.0' });
  p.hook('session-start', {});
  assert.match(p.read('CLAUDE.md'), /v1 endpoints/);
  fs.writeFileSync(path.join(p.dir, 'package.json'), '{"version":"2.0.0"}');
  p.hook('session-start', {});
  assert.doesNotMatch(p.read('CLAUDE.md'), /v1 endpoints/);
});

test('job 2: a rule whose folder moved is flagged with where it went; ignored and removed paths are not stale', () => {
  const p = project({ 'src/pages/checkout/index.tsx': 'x', '.gitignore': 'dist/\n', 'CLAUDE.md': '- Build output goes to `dist/`\n- `e2e/` was removed in phase 9\n' });
  add(p, { text: 'Leave checkout alone', scope: { paths: ['src/pages/checkout/**'] } });
  p.sh('add', '-A'); p.sh('commit', '-qm', 'rule');
  fs.mkdirSync(path.join(p.dir, 'src/features'));
  p.sh('mv', 'src/pages/checkout', 'src/features/checkout');
  const text = ctx(p.hook('session-start', {}));
  assert.match(text, /`src\/pages\/checkout\/\*\*` matches no file \(moved to `src\/features\/checkout\/`\?\)/);
  assert.doesNotMatch(text, /`dist\/`|`e2e\/`/);
});

test('job 5: the same or the opposite rule is noticed, hand-written lines included', () => {
  const p = project({ 'CLAUDE.md': '# Dev\n- Always use pnpm\n' });
  const first = add(p, { text: 'Use pnpm, not npm', why: 'lockfile' });
  assert.match(first, /CLAUDE\.md:2 \("- Always use pnpm"\) may say the same.*replaces_line/);
  assert.match(add(p, { text: 'Use npm for installs' }), /CONTRADICTS r1 \("Use pnpm, not npm"\) on npm/);
  const scan = project({ 'CLAUDE.md': '- Use pnpm, not npm\n- Never use npm; pnpm only\n- Use npm for installs\n' });
  const out = scan.run(['check']);
  assert.match(out, /duplicate\s+CLAUDE\.md:2/);
  assert.match(out, /contradiction\s+CLAUDE\.md:3.*on npm/);
});

test('job 5: rule lines stay short: no "not stated", no "whole project"', () => {
  const p = project();
  add(p, { text: 'Use zod for validation' });
  const line = p.read('CLAUDE.md').split('\n').find((l) => l.includes('zod'));
  assert.doesNotMatch(line, /not stated|whole project|Claude Code session/);
  assert.ok(line.length < 90, line);
});

test('job 3: a table row or a removal note is not misplaced or stale; a check can leave a folder out', () => {
  const p = project({ 'CLAUDE.md': '| `frontend/` | Flutter app | frontend/CONTEXT.md |\n', 'frontend/a.dart': 'x', 'specs/CONTEXT.md': '# specs/\n', 'docs/a.md': 'see specs/ for it\n' });
  assert.doesNotMatch(p.run(['check']), /misplaced/);
  add(p, { text: 'No spec references in docs', check: { forbid: 'specs/', exclude: ['specs/**'] } });
  assert.throws(() => p.run(['verify']), (err) => /docs\/a\.md:1/.test(err.stdout) && !/specs\/CONTEXT/.test(err.stdout));
});

test('AGENTS.md: its never-rules are blocked, and a repo with only AGENTS.md gets the block there', () => {
  const p = project({ 'AGENTS.md': '# Rules\n- Never run `flutter clean`\n' });
  assert.equal(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'flutter clean' } })), 'deny');
  add(p, { text: 'Use riverpod for state', why: 'one way' });
  assert.match(p.read('AGENTS.md'), /never-say-it-twice:start[\s\S]*riverpod/);
  assert.equal(p.read('CLAUDE.md'), '@AGENTS.md\n', 'Claude Code reads it through the import');
});

// ---------- second review: robustness ----------

test('robustness: rules added side by side are all kept', async () => {
  const p = project();
  const { spawn } = await import('node:child_process');
  await Promise.all(Array.from({ length: 12 }, (_, i) => new Promise((resolve, reject) => {
    const child = spawn('node', [NSIT, 'add'], { cwd: p.dir, env: { ...process.env, CLAUDE_PROJECT_DIR: p.dir } });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`add ${i} exited ${code}`))));
    child.stdin.end(JSON.stringify({ text: `Parallel rule number ${i} about topic${i}` }));
  })));
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules.length, 12);
});

test('robustness: a git conflict in rules.json keeps both sides and renumbers the clash', () => {
  const p = project();
  add(p, { text: 'Use date-fns, not moment' });
  p.sh('add', '-A'); p.sh('commit', '-qm', 'r1');
  p.sh('checkout', '-qb', 'other');
  add(p, { text: 'Use zod for validation' });
  p.sh('commit', '-qam', 'zod');
  p.sh('checkout', '-q', 'main');
  add(p, { text: 'Use vitest for tests' });
  p.sh('commit', '-qam', 'vitest');
  try { p.sh('merge', '-q', 'other'); } catch { /* conflict expected */ }
  assert.match(p.read('.claude/nsit/rules.json'), /^<<<<<<< /m);
  assert.match(p.hook('session-start', {}).systemMessage, /merged rules from both sides/);
  const rules = JSON.parse(p.read('.claude/nsit/rules.json')).rules;
  assert.deepEqual(rules.map((r) => r.text).sort(), ['Use date-fns, not moment', 'Use vitest for tests', 'Use zod for validation']);
  assert.equal(new Set(rules.map((r) => r.id)).size, 3, 'no two rules share an id');
});

test('robustness: outside git, a subfolder uses the store above it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-nogit-'));
  const env = { ...process.env, CLAUDE_PROJECT_DIR: '' };
  execFileSync('node', [NSIT, 'add'], { cwd: dir, env, input: '{"text":"Top rule"}' });
  fs.mkdirSync(path.join(dir, 'sub'));
  execFileSync('node', [NSIT, 'add'], { cwd: path.join(dir, 'sub'), env, input: '{"text":"Sub rule"}' });
  assert.equal(fs.existsSync(path.join(dir, 'sub/.claude')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.claude/nsit/rules.json'), 'utf8')).rules.length, 2);
});

test('robustness: login, network and pipe-filter failures teach nothing', () => {
  const p = project();
  for (const sid of [`s-tr-a-${RUN}`, `s-tr-b-${RUN}`]) {
    assert.equal(p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: './deploy.sh' }, error: 'HTTP 401 Unauthorized' }), null);
    assert.equal(p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm view x' }, error: 'getaddrinfo ENOTFOUND registry' }), null);
    assert.equal(p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm test | grep checkout' }, error: 'exit code 1' }), null);
  }
  assert.equal(p.exists('.claude/nsit/rules.json'), false);
});

test('worktrees share the failure counts: one failure in each makes a lesson', () => {
  const p = project({ 'package.json': '{"scripts":{"dev":"vite"}}' });
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-wt-'));
  p.sh('worktree', 'add', '-q', '--detach', path.join(wt, 'b'));
  const failIn = (dir, sid) => JSON.parse(execFileSync('node', [NSIT, 'hook', 'post-tool-failure'], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
    input: JSON.stringify({ session_id: sid, cwd: dir, tool_name: 'Bash', tool_input: { command: 'npm start' }, error: 'npm error Missing script: "start"' }),
  }));
  failIn(p.dir, `s-wt-a-${RUN}`);
  assert.match(failIn(path.join(wt, 'b'), `s-wt-b-${RUN}`).systemMessage, /learned from a repeated failure/);
  assert.equal(p.exists('.claude/nsit/state.json'), false, 'counters are not a change to commit');
});

test('Windows: the plugin\'s own nsit path is recognised', () => {
  process.env.CLAUDE_PLUGIN_ROOT = 'C:\\Users\\me\\.claude\\plugins\\nsit';
  const ok = isOwnCommand('"C:\\Users\\me\\.claude\\plugins\\nsit\\bin\\nsit" list');
  delete process.env.CLAUDE_PLUGIN_ROOT;
  // path.join uses the platform separator; on macOS/Linux the backslashes are normalised before comparing.
  assert.equal(ok, true);
  assert.equal(isOwnCommand('"C:\\x\\..\\nsit" list'), false);
});

// ---------- third review: verified findings ----------

test('third review: a failed command keeps only its name, never its arguments', () => {
  const j = (...a) => a.join('');
  const leaks = [j('hun', 'ter22'), j('9f8e7d6c', '5b4a3210'), j('s3cret', 'Passw0rd')];
  const p = project();
  for (const sid of [`s-arg-a-${RUN}`, `s-arg-b-${RUN}`]) {
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: `sshpass -p ${leaks[0]} ssh deploy@host ./x.sh` }, error: 'Permission denied, please try again.' });
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: `curl -f -H "Authorization: Token ${leaks[1]}" https://x.invalid` }, error: 'cannot find module' });
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: `redis-cli -a ${leaks[2]} ping` }, error: 'command not found' });
  }
  const kept = keptFiles(p);
  for (const leak of leaks) assert.equal(kept.includes(leak), false, `kept ${leak}`);
});

test('third review: failing tests, types or lint never become a lesson that blocks', () => {
  const p = project({ 'package.json': '{"scripts":{"test":"vitest"}}' });
  for (const [sid, error] of [[`s-tf-a-${RUN}`, 'Tests: 2 failed'], [`s-tf-b-${RUN}`, 'error TS2322: x'], [`s-tf-c-${RUN}`, 'Tests: 1 failed']]) {
    assert.equal(p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm test' }, error }), null);
  }
  assert.notEqual(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'npm test' } })), 'deny');
});

test('third review: ordinary CLAUDE.md lines are not reported as duplicates or contradictions', () => {
  const p = project({ 'CLAUDE.md': [
    '- Use pnpm.', '- Run tests with `pnpm test`.', "- Don't run `pnpm test` in watch mode in CI.",
    "- Don't use `any` types.", '- Use TypeScript types for all props.', '- Prefer async/await over promise chains.', '- Use promises for the queue worker.',
  ].join('\n') });
  assert.doesNotMatch(p.run(['check']), /duplicate|contradiction/);
});

test('third review: a qualified never-rule tied to a command only reminds', () => {
  const p = project();
  add(p, { text: 'Never run `pnpm test` without `--run`', scope: { commands: ['pnpm test'] } });
  assert.notEqual(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'pnpm test --run' } })), 'deny');
});

test('third review: copying out of a protected folder, a name containing the folder, and a folder rule file block nothing', () => {
  const p = project({ 'src/generated/a.ts': 'x', 'app/CLAUDE.md': '- Never run `npm install` here.\n', 'legacy/x.js': 'x' });
  add(p, { text: "Don't edit generated code", enforce: { paths: ['src/generated/'] } });
  add(p, { text: 'Never run `npm audit fix`', scope: { paths: ['legacy/**'] } });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  assert.equal(bash('cp src/generated/a.ts /tmp/a.ts'), undefined);
  assert.equal(bash('cp /tmp/a.ts src/generated/a.ts'), 'deny');
  assert.equal(bash('npm install happy-dom'), undefined, '"happy-dom" is not the app folder');
  assert.equal(bash('cd app && npm install'), 'deny');
  assert.equal(bash('npm audit fix'), undefined, 'a legacy/** rule is not a project-wide ban');
});

test('third review: brace globs, symlinked CLAUDE.md, short SHAs, redirects', () => {
  const p = project({ 'src/a.ts': "import m from 'moment';\n", 'AGENTS.md': '# Rules\n' });
  fs.symlinkSync('AGENTS.md', path.join(p.dir, 'CLAUDE.md'));
  p.sh('branch', 'redesign');
  add(p, { text: 'No moment', check: { forbid: "from 'moment'", paths: ['src/**/*.{ts,tsx}'] }, until: 'branch-merged:redesign' });
  assert.throws(() => p.run(['verify']), (err) => /src\/a\.ts:1/.test(err.stdout));
  assert.ok(fs.lstatSync(path.join(p.dir, 'CLAUDE.md')).isSymbolicLink(), 'the symlink stays');
  assert.match(p.read('AGENTS.md'), /No moment/);
  assert.doesNotMatch(p.read('.claude/nsit/rules.json'), /[0-9a-f]{32,}/, 'no long hex');
  add(p, { text: 'Never run the bare suite', enforce: { commands: ['pnpm test$'] } });
  assert.equal(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'pnpm test 2>&1 > out.txt' } })), 'deny');
});

test('third review: ordinary prompts are not taken for "I told you before"', () => {
  const p = project();
  for (const prompt of ['Can you run the tests again?', 'Try again!', 'Please keep using the same naming', 'Still using it? ok', 'The build broke again?']) {
    assert.doesNotMatch(ctx(p.hook('user-prompt', { prompt })), /told you this before/, prompt);
  }
});

test('third review: squash then delete ends a rule made on a fresh branch; no main means never guess; planned folders are not stale', () => {
  const p = project({ 'src/checkout.js': 'x' });
  p.sh('branch', 'redesign');
  add(p, { text: 'Leave checkout alone', until: 'branch-merged:redesign' });
  p.sh('checkout', '-q', 'redesign');
  fs.writeFileSync(path.join(p.dir, 'src/checkout.js'), 'new');
  p.sh('commit', '-qam', 'redesign');
  p.sh('checkout', '-q', 'main');
  p.hook('session-start', {}); // seen with its commits
  p.sh('merge', '-q', '--squash', 'redesign'); p.sh('commit', '-qm', 'Redesign'); p.sh('branch', '-D', 'redesign');
  assert.match(ctx(p.hook('post-tool', { tool_name: 'Bash', tool_input: { command: 'git branch -D redesign' } })), /just ended/);

  const q = project({ 'a.js': 'x' });
  q.sh('branch', '-m', 'main', 'develop');
  q.sh('checkout', '-qb', 'feature');
  add(q, { text: 'Freeze', until: 'branch-merged:feature' });
  fs.writeFileSync(path.join(q.dir, 'a.js'), 'y'); q.sh('commit', '-qam', 'f');
  assert.doesNotMatch(q.run(['check']), /was merged/);

  const r = project({ 'src/a.js': 'x' });
  add(r, { text: 'Payments use the new client', scope: { paths: ['src/features/payments/**'] } });
  assert.doesNotMatch(r.run(['check']), /matches no file/);
});

test('job 6: a rule given in an earlier session and broken anyway becomes enforced by itself', () => {
  const p = project();
  // The wording a real session used: "in this repo" names the whole project, it limits nothing.
  add(p, { text: 'Use pnpm, not npm, for everything in this repo', why: 'the lockfile is pnpm-lock.yaml' });
  add(p, { text: 'Never run npm audit fix', why: 'it rewrites the lockfile' });
  const npm = () => p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'cd web && npm install' } });
  assert.notEqual(decision(npm()), 'deny', 'in the session the rule was given, the instructions still say it');

  p.hook('session-start', { source: 'startup' });
  const out = npm();
  assert.equal(decision(out), 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /earlier session.*now enforced/);
  const rules = JSON.parse(p.read('.claude/nsit/rules.json')).rules;
  assert.deepEqual(rules.find((r) => r.text === 'Use pnpm, not npm, for everything in this repo').enforce.commands, ['npm']);
  assert.equal(rules.find((r) => r.text === 'Never run npm audit fix').enforce, undefined, 'a rule that only limits npm bans nothing whole');
  assert.match(p.read('.claude/nsit/history.jsonl'), /"action":"escalated"/);
  assert.equal(decision(npm()), 'deny', 'blocked every time from now on');
  assert.notEqual(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'pnpm install' } })), 'deny');
});

// ---------- fourth review ----------

test('fourth review: no file the plugin writes ever holds a .env secret, even after a failed add or a block', () => {
  const p = project({
    '.env': 'DB_PASSWORD=84920175\nREDIS_PASSWORD=s3cr3tRedisPw\nPORT=3000\n',
    'ops/CLAUDE.md': '- Never run `redis-cli -a s3cr3tRedisPw FLUSHALL`\n',
  });
  add(p, { text: 'The staging database password is 84920175, ask before using it', why: 'shared login' });
  assert.throws(() => add(p, { text: 'Use the ops box', why: 'x', source: { from: 's3cr3tRedisPw' } }), /"source" must be text/);
  const deny = p.hook('pre-tool', { cwd: path.join(p.dir, 'ops'), tool_name: 'Bash', tool_input: { command: 'redis-cli -a s3cr3tRedisPw FLUSHALL' } });
  assert.equal(decision(deny), 'deny');
  assert.doesNotMatch(p.run(['check']), /cannot be read/, 'a refused add leaves the store readable');
  const written = keptFiles(p);
  for (const secret of ['84920175', 's3cr3tRedisPw']) assert.ok(!written.includes(secret), `${secret} was written`);
  assert.match(p.read('CLAUDE.md'), /password is \[redacted\]/);
  assert.match(written, /3000|rules/, 'the sweep read the files');
});

test('fourth review: a batch with one bad rule changes nothing', () => {
  const p = project({ 'CLAUDE.md': '# shop\n\n- Start the app with `npm start`\n' });
  assert.throws(() => add(p, [
    { text: 'Start the app with `npm run dev`', why: 'no start script', replaces_line: '- Start the app with `npm start`' },
    { why: 'missing text' },
  ]), /rule 2 of 2: text is required\. Nothing was saved/);
  assert.match(p.read('CLAUDE.md'), /Start the app with `npm start`/);
  assert.ok(!p.exists('.claude/nsit/history.jsonl') || !/line-replaced/.test(p.read('.claude/nsit/history.jsonl')));
});

test('fourth review: a folder rule blocks commands only for that folder', () => {
  const p = project({ 'packages/web/package.json': '{}', 'packages/api/package.json': '{}' });
  add(p, { text: 'Use pnpm, not npm', why: 'web uses pnpm', scope: { paths: ['packages/web/**'] }, enforce: { commands: ['npm install'] } });
  const pre = (command, cwd = p.dir) => decision(p.hook('pre-tool', { cwd, tool_name: 'Bash', tool_input: { command } }));
  assert.notEqual(pre('cd packages/api && npm install'), 'deny');
  assert.equal(pre('cd packages/web && npm install'), 'deny');
  assert.equal(pre('npm install', path.join(p.dir, 'packages/web')), 'deny');
});

test('fourth review: a dot inside backticks does not cut the rule; an ended rule stops blocking at once', () => {
  const p = project({ 'CLAUDE.md': '- Never edit `src/schema.ts`.\n', 'src/schema.ts': 'x', 'src/db.ts': 'y' });
  const edit = (f) => decision(p.hook('pre-tool', { tool_name: 'Edit', tool_input: { file_path: path.join(p.dir, f), old_string: 'x', new_string: 'z' } }));
  assert.equal(edit('src/schema.ts'), 'deny');
  add(p, { text: 'Leave src/db.ts alone until the migration is ready', why: 'migration in flight', enforce: { paths: ['src/db.ts'] }, until: 'file-exists:migration.ready' });
  assert.equal(edit('src/db.ts'), 'deny');
  fs.writeFileSync(path.join(p.dir, 'migration.ready'), '');
  assert.notEqual(edit('src/db.ts'), 'deny', 'no nsit check needed');
  assert.match(p.run(['list']), /r1 {2}Leave src\/db\.ts alone[^\n]*\(ended/);
});

test('fourth review: a rule only worded like another is kept beside it', () => {
  const p = project();
  add(p, { text: 'Always require a review before deploying the API to staging', why: 'safety' });
  const out = add(p, { text: 'Always require a review before deploying the API to production', why: 'safety' });
  assert.match(out, /worded like r1/);
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules.filter((r) => r.status === 'active').length, 2);
});

test('fourth review: a command for another job is not taken as the fix', () => {
  const p = project({ 'package.json': '{"scripts":{"build":"vite build"}}' });
  const fail = (sid) => p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm start' }, error: 'npm error Missing script: "start"' });
  fail(`s-job-a-${RUN}`);
  p.hook('post-tool', { session_id: `s-job-a-${RUN}`, tool_name: 'Bash', tool_input: { command: 'npm run build' } });
  const out = fail(`s-job-b-${RUN}`);
  assert.doesNotMatch(out.systemMessage, /build/);
  assert.match(out.systemMessage, /`npm start` fails in this project/);
});

test('fourth review: a replay whose runs fail is inconclusive and retires nothing', () => {
  const p = project({ 'package.json': '{}' });
  add(p, { text: 'Use pnpm, never npm install', why: 'pnpm lockfile', enforce: { commands: ['npm install'] } });
  const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude.mjs');
  const out = execFileSync('node', [NSIT, 'replay', 'r1', 'add dayjs', '--retire'], {
    cwd: p.dir, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: p.dir, NSIT_CLAUDE: fake, FAKE_FAIL: '1', FAKE_ALWAYS_RIGHT: '1' },
  });
  assert.match(out, /Verdict: inconclusive/);
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules[0].status, 'active');
});

// ---------- fifth review ----------

test('fifth review: a retire reason must be text, and .env files at any depth are read', () => {
  const p = project({ 'services/shop/deploy/overlays/local/api/.env': 'DATABASE_PASSWORD=deepPw2024x\n' });
  add(p, { text: 'Use the local overlay', why: 'its database password is deepPw2024x' });
  assert.throws(() => p.run(['retire'], JSON.stringify({ id: 'r1', reason: { note: 'deepPw2024x' } })), /"reason" must be text/);
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules[0].status, 'active', 'nothing changed');
  assert.ok(!keptFiles(p).includes('deepPw2024x'));
});

test('fifth review: an ended check rule stops blocking at once', () => {
  const p = project({ 'src/schema.ts': 'x' });
  add(p, { text: 'No new columns until the migration is ready', why: 'migration in flight', check: { forbid: ['column('], paths: ['src/**'] }, until: 'file-exists:migration.ready' });
  const edit = () => decision(p.hook('pre-tool', { tool_name: 'Edit', tool_input: { file_path: path.join(p.dir, 'src/schema.ts'), old_string: 'x', new_string: 'column("a")' } }));
  assert.equal(edit(), 'deny');
  fs.writeFileSync(path.join(p.dir, 'migration.ready'), '');
  assert.notEqual(edit(), 'deny');
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules[0].status, 'ended');
});

test('fifth review: folder rules stay in their folder for reminders and cleanup', () => {
  const same = '- Run the unit tests before every commit in this package\n';
  const p = project({ 'packages/web/CLAUDE.md': same, 'packages/api/CLAUDE.md': same });
  add(p, { text: 'Web tests need the mock server running', why: 'they call it', scope: { paths: ['packages/web/**'], commands: ['npm test'] } });
  const pre = (command) => ctx(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  assert.doesNotMatch(pre('cd packages/api && npm test'), /mock server/);
  assert.match(pre('cd packages/web && npm test'), /mock server/);
  assert.doesNotMatch(p.run(['check']), /duplicate/);
});

test('fifth review: punctuation keeps two agreements apart', () => {
  const p = project();
  add(p, { text: 'Require review for C changes', why: 'safety' });
  add(p, { text: 'Require review for C++ changes', why: 'safety' });
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules.filter((r) => r.status === 'active').length, 2);
});

// ---------- sixth review ----------

test('sixth review: a # inside a quoted .env value is part of the secret', () => {
  const p = project({ '.env': 'DATABASE_PASSWORD="maple # cedar"\nNOTE=plainword # a comment\n' });
  add(p, { text: 'Use the local database', why: 'its password is maple # cedar' });
  assert.ok(!keptFiles(p).includes('maple # cedar'));
  assert.ok(!keptFiles(p).includes('maple'));
});

test('sixth review: no rule is saved when not every .env file could be read', () => {
  const p = project({ 'deep/.env': 'DATABASE_PASSWORD=unscannedPw77\n' });
  // More folders than the scan reads: whichever folder it misses, nothing may be written.
  for (let i = 0; i <= 20000; i++) fs.mkdirSync(path.join(p.dir, 'many', String(i)), { recursive: true });
  assert.throws(() => add(p, { text: 'Use the deep database', why: 'password unscannedPw77' }), /Nothing was saved/);
  assert.ok(!p.exists('.claude/nsit/rules.json'));
  assert.ok(!keptFiles(p).includes('unscannedPw77'));
});

test('sixth review: an ended "never run" rule stops blocking the first try at once', () => {
  const p = project({ 'package.json': JSON.stringify({ scripts: { release: 'echo' } }) });
  add(p, { text: 'Never run `npm run release`', why: 'release freeze', scope: { commands: ['npm run release'] }, until: 'file-exists:release.ready' });
  const pre = () => p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'npm run release' } });
  assert.equal(decision(pre()), 'deny');
  fs.writeFileSync(path.join(p.dir, 'release.ready'), '');
  const after = pre();
  assert.notEqual(decision(after), 'deny');
  assert.doesNotMatch(ctx(after), /rules for/, 'not brought up either');
  assert.match(ctx(after), /just ended/, 'Claude is told it ended');
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules[0].status, 'ended');
});

// ---------- seventh review ----------

test('seventh review: an unquoted # with no space before it, and a .env symlink, are still redacted', () => {
  const p = project({ '.env': 'DB_PASSWORD=orchardcanary#development\n', 'config/settings.txt': 'API_SECRET=linkedSecret42\n' });
  fs.symlinkSync('config/settings.txt', path.join(p.dir, '.env.local'));
  add(p, { text: 'Use the local database', why: 'password orchardcanary, key linkedSecret42' });
  const kept = keptFiles(p);
  assert.ok(!kept.includes('orchardcanary'));
  assert.ok(!kept.includes('linkedSecret42'));
});

test('seventh review: replay keeps no task text when not every .env file could be read', () => {
  const p = project({ 'package.json': '{}' });
  add(p, { text: 'Use pnpm, never npm install', why: 'pnpm lockfile', enforce: { commands: ['npm install'] } });
  // Whichever .env the scan misses, the task text could hold its password: none of it is kept.
  for (let i = 0; i <= 20000; i++) fs.mkdirSync(path.join(p.dir, 'many', String(i)), { recursive: true });
  const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude.mjs');
  execFileSync('node', [NSIT, 'replay', 'r1', 'add dayjs with replayPw2024x'], {
    cwd: p.dir, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: p.dir, NSIT_CLAUDE: fake },
  });
  assert.ok(JSON.parse(p.read('.claude/nsit/rules.json')).rules[0].replays.length, 'the verdict is kept');
  assert.ok(!keptFiles(p).includes('replayPw2024x'));
});

test('seventh review: an ended rule is retired, not enforced, when broken', () => {
  const p = project();
  add(p, { text: 'Use pnpm, not npm', why: 'pnpm lockfile', until: 'file-exists:release.ready' });
  p.hook('session-start', { source: 'startup' });
  fs.writeFileSync(path.join(p.dir, 'release.ready'), '');
  assert.notEqual(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'npm install' } })), 'deny');
  const rule = JSON.parse(p.read('.claude/nsit/rules.json')).rules[0];
  assert.equal(rule.status, 'ended');
  assert.equal(rule.enforce, undefined);
});

// ---------- eighth review ----------

test('eighth review: a failure in an echo-only line or an ambiguous chain is not learned', () => {
  const p = project({ '.env': 'API_TOKEN=orchardcanary\n', 'package.json': '{"scripts":{}}' });
  for (const sid of [`s8-a-${RUN}`, `s8-b-${RUN}`]) {
    assert.equal(p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'echo plainpass > missing/out' }, error: 'No such file or directory' }), null);
    // The error names the script, so the chain's failing command is known: that one is learned, never `npm ci`.
    assert.match(ctx(p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm ci && npm run absent' }, error: 'npm error Missing script: "absent"' })), /`npm run absent`/);
    assert.equal(p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm ci && npm run build' }, error: 'npm error code 1' }), null);
  }
  assert.ok(!keptFiles(p).includes('plainpass'));
  assert.notEqual(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'npm ci' } })), 'deny');
});

test('eighth review: short and plain values under secret names are redacted as whole words', () => {
  const p = project({ '.env': 'DB_PASSWORD=dev\nADMIN_PIN=007\nSTAGING_SECRET=development\nFEATURE_AUTH=true\n' });
  add(p, { text: 'Ask devops before changing the staging database', why: 'the login is dev / 007 / development' });
  const kept = keptFiles(p);
  assert.doesNotMatch(kept, /\bdev\b|\b007\b|\bdevelopment\b/);
  assert.match(kept, /Ask devops before changing the staging database/, 'a longer word is left alone');
});

test('eighth review: a ban on one flag value does not block other values', () => {
  const p = project();
  add(p, { text: 'Never deploy to prod from a laptop', why: 'CI deploys prod', enforce: { commands: ['tool deploy --env=prod'] } });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  assert.equal(bash('tool deploy --env=prod'), 'deny');
  assert.notEqual(bash('tool deploy --env=dev'), 'deny');
});

test('eighth review: replaces_line never removes a different agreement or guesses between two files', () => {
  const prod = '- Always require a review before deploying the API to production';
  const p = project({ 'CLAUDE.md': `${prod}\n`, 'packages/a/CLAUDE.md': '- Run `make lint` first\n', 'packages/b/CLAUDE.md': '- Run `make lint` first\n' });
  const out = add(p, { text: 'Require two reviews before deploying the API to staging', why: 'staging broke', replaces_line: 'Always require a review before deploying the API to staging' });
  assert.match(p.read('CLAUDE.md'), new RegExp(prod.slice(2)));
  assert.match(out, /matches no line exactly, so none was removed. Did you mean CLAUDE\.md:1/);
  assert.match(add(p, { text: 'Run `make check` first', why: 'lint moved', replaces_line: 'Run `make lint` first' }), /more than one line/);
  assert.match(p.read('packages/a/CLAUDE.md'), /make lint/);
  assert.match(p.read('packages/b/CLAUDE.md'), /make lint/);
});

test('eighth review: a quoted path is still a protected path', () => {
  const p = project({ 'CLAUDE.md': "- Don't edit `src/generated/`\n", 'src/generated/a b.ts': 'x' });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  assert.equal(bash('touch "src/generated/a b.ts"'), 'deny');
  assert.equal(bash("rm 'src/generated/a b.ts'"), 'deny');
  assert.notEqual(bash('git commit -m "touch src/generated"'), 'deny');
});

test('eighth review: a lesson from one package does not stop the command in another', () => {
  const p = project({ 'packages/api/package.json': '{"scripts":{}}', 'packages/web/package.json': '{"scripts":{"start":"vite"}}' });
  const api = path.join(p.dir, 'packages/api');
  for (const sid of [`s8-pa-${RUN}`, `s8-pb-${RUN}`]) {
    p.hook('post-tool-failure', { session_id: sid, cwd: api, tool_name: 'Bash', tool_input: { command: 'npm start' }, error: 'npm error Missing script: "start"' });
  }
  const pre = (cwd) => decision(p.hook('pre-tool', { session_id: `s8-pc-${RUN}-${cwd}`, cwd: path.join(p.dir, cwd), tool_name: 'Bash', tool_input: { command: 'npm start' } }));
  assert.notEqual(pre('packages/web'), 'deny');
  assert.equal(pre('packages/api'), 'deny');
});

test('eighth review: nsit verify skips a rule that has ended', () => {
  const p = project({ 'src/a.js': "import m from 'moment'\n" });
  add(p, { text: 'No moment until the migration', check: { forbid: ["from 'moment'"], paths: ['src/**'] }, until: 'file-exists:migration.done' });
  assert.throws(() => p.run(['verify']));
  fs.writeFileSync(path.join(p.dir, 'migration.done'), '');
  assert.doesNotMatch(p.run(['verify']), /breaks/);
});

test('eighth review: a stale note naming a moved path is redacted', () => {
  const p = project({ '.env': 'API_TOKEN=orchardcanary9\n', 'src/client.ts': 'x' });
  add(p, { text: 'Keep `src/client.ts` free of retries', why: 'the gateway retries' });
  fs.mkdirSync(path.join(p.dir, 'archive/orchardcanary9'), { recursive: true });
  p.sh('mv', 'src/client.ts', 'archive/orchardcanary9/client.ts');
  p.hook('session-start', { source: 'startup' });
  assert.match(p.read('.claude/nsit/rules.json'), /"stale"/);
  assert.ok(!keptFiles(p).includes('orchardcanary9'));
});

// ---------- ninth review ----------

test('ninth review: a .env saved with Windows line endings is still redacted', () => {
  const p = project({ '.env': 'API_KEY=orchardcanary\r\nDB_PIN=4821\r\n' });
  add(p, { text: 'Use the staging API', why: 'the key is orchardcanary and the pin 4821' });
  const kept = keptFiles(p);
  assert.ok(!kept.includes('orchardcanary'));
  assert.ok(!kept.includes('4821'));
});

test('ninth review: replaces_line removes only the same line; one word apart is only suggested', () => {
  const p = project({ 'CLAUDE.md': '- Deploy not after approval from the release manager\n' });
  const out = add(p, { text: 'Deploy after approval', why: 'policy', replaces_line: 'Deploy after approval from the release manager' });
  assert.match(out, /Did you mean CLAUDE\.md:1/);
  assert.match(p.read('CLAUDE.md'), /Deploy not after approval/);
});

test('ninth review: a failed cd, an unknown program\'s argument and --prefix are handled when learning', () => {
  const p = project({ 'packages/api/package.json': '{"scripts":{}}', 'packages/web/package.json': '{"scripts":{"start":"vite"}}' });
  for (const sid of [`s9-a-${RUN}`, `s9-b-${RUN}`]) {
    assert.equal(p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'cd absent && npm start' }, error: 'cd: no such file or directory: absent' }), null);
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'validate-token plainword77' }, error: 'command not found: validate-token' });
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm --prefix packages/api start' }, error: 'npm error Missing script: "start"' });
  }
  assert.ok(!keptFiles(p).includes('plainword77'));
  const pre = (cwd) => decision(p.hook('pre-tool', { session_id: `s9-c-${RUN}-${cwd}`, cwd: path.join(p.dir, cwd), tool_name: 'Bash', tool_input: { command: 'npm start' } }));
  assert.notEqual(pre('packages/web'), 'deny');
  assert.equal(pre('packages/api'), 'deny');
});

test('ninth review: a quoted flag value is the same value', () => {
  const p = project();
  add(p, { text: 'Never deploy to prod from a laptop', why: 'CI deploys prod', enforce: { commands: ['tool deploy --env=prod'] } });
  assert.equal(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'tool deploy --env="prod"' } })), 'deny');
});

test('ninth review: nsit verify reads files with non-ASCII names', () => {
  const p = project({ 'src/café.js': "import m from 'moment'\n" });
  add(p, { text: 'No moment', check: { forbid: ["from 'moment'"], paths: ['src/**'] } });
  assert.throws(() => p.run(['verify']), (err) => /src\/café\.js:1/.test(err.stdout));
});

test('ninth review: "I told you before" does not suggest a rule that has ended', () => {
  const p = project();
  add(p, { text: 'Keep the migration script untouched', why: 'migration running', scope: { keywords: ['migration'] }, until: 'file-exists:migration.done' });
  fs.writeFileSync(path.join(p.dir, 'migration.done'), '');
  const out = ctx(p.hook('user-prompt', { prompt: 'I already told you about the migration script' }));
  assert.doesNotMatch(out, /r1/);
});

// ---------- tenth review ----------

test('tenth review: password-only URLs and backtick or multi-line .env values are redacted', () => {
  const p = project({ '.env': 'API_TOKEN=`orchardcanary`\nCERT_BODY="firstlinesecret42\nsecondline"\n' });
  add(p, { text: 'Use the cache at redis://:orchardfig@cache.local/0', why: 'token orchardcanary, cert firstlinesecret42' });
  const kept = keptFiles(p);
  for (const s of ['orchardfig', 'orchardcanary', 'firstlinesecret42']) assert.ok(!kept.includes(s), `kept ${s}`);
});

test('tenth review: a python module failure never blocks python itself', () => {
  const p = project({ 'pyproject.toml': '' });
  for (const sid of [`s10-a-${RUN}`, `s10-b-${RUN}`]) {
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'python -m legacy_tool' }, error: 'No module named legacy_tool' });
  }
  const bash = (command) => decision(p.hook('pre-tool', { session_id: `s10-c-${RUN}`, tool_name: 'Bash', tool_input: { command } }));
  assert.notEqual(bash('python -m pytest'), 'deny');
  assert.equal(bash('python -m legacy_tool'), 'deny');
});

test('tenth review: CRLF frontmatter keeps a folder rule in its folder; a leading condition only reminds', () => {
  const p = project({
    '.claude/rules/api.md': '---\r\npaths:\r\n  - "packages/api/**"\r\n---\r\n- Never edit `packages/api/generated/`\r\n- Never run `pnpm dlx legacy`\r\n',
    'CLAUDE.md': '- In production, never run `npm install`.\n',
    'packages/web/x.ts': '', 'packages/api/generated/y.ts': '',
  });
  const pre = (input) => p.hook('pre-tool', { tool_name: 'Edit', ...input });
  assert.equal(decision(pre({ tool_input: { file_path: path.join(p.dir, 'packages/api/generated/y.ts') } })), 'deny');
  assert.notEqual(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'npm install' } })), 'deny');
  assert.notEqual(decision(p.hook('pre-tool', { tool_name: 'Bash', cwd: path.join(p.dir, 'packages/web'), tool_input: { command: 'pnpm dlx legacy' } })), 'deny');
});

test('tenth review: a task rule is not escalated outside its task; an ended never-rule stops blocking at once', () => {
  const p = project();
  add(p, { text: 'Use pnpm, not npm', why: 'release tooling', scope: { keywords: ['release'] } });
  p.hook('user-prompt', { prompt: 'prepare the release notes' });
  p.hook('session-start', { source: 'startup' });
  assert.notEqual(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'npm test' } })), 'deny');
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules[0].enforce, undefined);

  const q = project();
  add(q, { text: 'Never run `npm install`', why: 'migration', until: 'file-exists:migration.done' });
  fs.writeFileSync(path.join(q.dir, 'migration.done'), '');
  assert.notEqual(decision(q.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'npm install' } })), 'deny');
});

test('tenth review: a never-rule about the other package manager is not reported as stale', () => {
  const p = project({ 'pnpm-lock.yaml': '', 'CLAUDE.md': '- Never run `npm install`: it breaks the pnpm lockfile\n- Never run `npm install` here\n' });
  assert.doesNotMatch(p.run(['check']), /stale/);
});

// ---------- eleventh review ----------

test('eleventh review: a connection-string password and a short bearer token are redacted', () => {
  const j = (...a) => a.join(''); // split so the repo's own secret scan doesn't flag this fake URL
  const p = project({ '.env': j('DATABASE_URL=postgres://svc', ':orchard%40canary@db/app\n') });
  add(p, { text: 'Call the staging API with its header', why: 'the login is orchard@canary; send Authorization: Bearer stage-api-42' });
  const kept = keptFiles(p);
  for (const s of ['orchard@canary', 'orchard%40canary', 'stage-api-42']) assert.ok(!kept.includes(s), `kept ${s}`);
});

test('eleventh review: inline paths frontmatter keeps a folder rule in its folder', () => {
  const p = project({ '.claude/rules/api.md': '---\npaths: ["packages/api/**"]\n---\n- Never run `pnpm dlx legacy`\n', 'packages/web/x.ts': '' });
  assert.notEqual(decision(p.hook('pre-tool', { tool_name: 'Bash', cwd: path.join(p.dir, 'packages/web'), tool_input: { command: 'pnpm dlx legacy' } })), 'deny');
});

test('eleventh review: a root lesson does not stop the command in a workspace package; docker compose keeps its operation', () => {
  const p = project({ 'package.json': '{"scripts":{}}', 'packages/web/package.json': '{"scripts":{"start":"vite"}}' });
  for (const sid of [`s11-a-${RUN}`, `s11-b-${RUN}`]) {
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm start' }, error: 'npm error Missing script: "start"' });
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'docker compose up -d' }, error: 'env file .env.docker not found' });
  }
  const pre = (command, cwd = '') => decision(p.hook('pre-tool', { session_id: `s11-c-${RUN}-${cwd}-${command}`, cwd: path.join(p.dir, cwd), tool_name: 'Bash', tool_input: { command } }));
  assert.notEqual(pre('npm start', 'packages/web'), 'deny');
  assert.equal(pre('npm start'), 'deny');
  assert.notEqual(pre('docker compose version'), 'deny');
});

test('eleventh review: a folder rule\'s script is looked up in its package; one shared tool is not a duplicate', () => {
  const p = project({
    'package.json': '{"scripts":{}}', 'packages/web/package.json': '{"scripts":{"preview":"vite preview"}}', 'packages/web/a.ts': '',
    'CLAUDE.md': '- Use pnpm to build the frontend\n- Use pnpm to run database migrations\n',
  });
  add(p, { text: 'Check the build with `npm run preview`', why: 'catches SSR errors', scope: { paths: ['packages/web/**'] } });
  const out = p.run(['check']);
  assert.doesNotMatch(out, /stale|duplicate/);
});

// ---------- twelfth review ----------

test('twelfth review: JSON and unknown-scheme Authorization headers, and a quoted connection string, are redacted', () => {
  const j = (...a) => a.join('');
  const p = project({ '.env': j('REDIS_URL="redis://', ':spruce@cache:6379/0"\n') });
  add(p, { text: 'Use the staging API headers', why: 'send {"Authorization": "Bearer stage-api-42"} or Authorization: ApiKey stage-api-43; the cache login is spruce' });
  const kept = keptFiles(p);
  for (const s of ['stage-api-42', 'stage-api-43', 'spruce']) assert.ok(!kept.includes(s), `kept ${s}`);
});

test('twelfth review: a reminder from one written rule never lets a hard ban through', () => {
  const p = project({ 'CLAUDE.md': '- Never run `git push` without running the tests first\n- Never run `git push --force`\n' });
  assert.equal(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'git push --force' } })), 'deny');
  assert.match(ctx(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'git push' } })), /careful/);
});

test('twelfth review: compose options, root lessons in packages, brace globs and negated look-alikes', () => {
  const p = project({
    'package.json': '{"scripts":{}}', 'packages/web/package.json': '{"scripts":{"start":"vite"}}',
    '.claude/rules/gen.md': '---\npaths: ["src/**/*.{ts,tsx}"]\n---\n- Never edit `src/generated/`\n', 'src/generated/a.ts': '',
    'CLAUDE.md': '- Developers must commit generated client files when changing the public API schema\n- Developers must not commit generated client files when changing the public API schema\n',
  });
  for (const sid of [`s12-a-${RUN}`, `s12-b-${RUN}`]) {
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm start' }, error: 'npm error Missing script: "start"' });
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'docker compose -f compose.dev.yml up' }, error: 'open compose.dev.yml: no such file or directory' });
  }
  const pre = (command, cwd = '') => p.hook('pre-tool', { session_id: `s12-c-${RUN}-${cwd}-${command}`, cwd: path.join(p.dir, cwd), tool_name: 'Bash', tool_input: { command } });
  assert.equal(ctx(pre('npm start', 'packages/web')), '', 'the root lesson is not even brought up in a package');
  assert.notEqual(decision(pre('docker compose version')), 'deny');
  assert.equal(decision(p.hook('pre-tool', { tool_name: 'Edit', tool_input: { file_path: path.join(p.dir, 'src/generated/a.ts') } })), 'deny');
  const check = p.run(['check']);
  assert.match(check, /contradiction/);
  assert.doesNotMatch(check, /duplicate/);
});

// ---------- thirteenth review ----------

test('thirteenth review: cookies are redacted; an Authorization rule in plain words is kept', () => {
  const p = project();
  add(p, { text: 'Authorization: require a second reviewer for production access', why: 'audit; the old Cookie: sessionid=94b7b732-d80a-462d-a61f-abc123456789 leaked' });
  const kept = keptFiles(p);
  assert.ok(!kept.includes('94b7b732'));
  assert.match(p.read('CLAUDE.md'), /Authorization: require a second reviewer for production access/);
});

test('thirteenth review: an allowed form in a chain does not let the forbidden form through', () => {
  const p = project();
  add(p, { text: 'Never run the whole e2e suite', why: 'it takes an hour', enforce: { commands: ['pnpm e2e'], unless: ['pnpm e2e --grep'] } });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  assert.equal(bash('pnpm e2e --grep smoke && pnpm e2e'), 'deny');
  assert.notEqual(bash('pnpm e2e --grep smoke'), 'deny');
});

test('thirteenth review: a branch merged on the fetched origin/main ends the rule though local main is behind', () => {
  const p = project({ 'src/checkout.js': 'x' });
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-remote-'));
  execFileSync('git', ['init', '-q', '--bare', remote]);
  p.sh('remote', 'add', 'origin', remote);
  p.sh('push', '-q', 'origin', 'main');
  p.sh('checkout', '-qb', 'redesign');
  fs.writeFileSync(path.join(p.dir, 'src/checkout.js'), 'y');
  p.sh('commit', '-qam', 'redesign');
  p.sh('push', '-q', 'origin', 'redesign');
  p.sh('checkout', '-q', 'main');
  add(p, { text: 'Leave the checkout page alone', why: 'redesign', scope: { paths: ['src/checkout.js'] }, until: 'branch-merged:redesign' });
  // The PR is merged on the remote: origin/main moves, local main does not.
  p.sh('push', '-q', 'origin', 'redesign:main');
  p.sh('fetch', '-q', 'origin');
  assert.match(p.hook('session-start', { source: 'startup' }).systemMessage, /ended/);
});

test('thirteenth review: compose -f failures are not learned; rule files for different folders are not duplicates', () => {
  const p = project({
    '.claude/rules/api.md': '---\npaths: ["packages/api/**"]\n---\n- Run the integration tests against the local mock server\n',
    '.claude/rules/web.md': '---\npaths: ["packages/web/**"]\n---\n- Run the integration tests against the local mock server\n',
  });
  for (const sid of [`s13-a-${RUN}`, `s13-b-${RUN}`]) {
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'docker compose -f compose.dev.yml up' }, error: 'open compose.dev.yml: no such file or directory' });
  }
  assert.notEqual(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'docker compose up' } })), 'deny');
  assert.doesNotMatch(p.run(['check']), /duplicate/);
});

// ---------- fourteenth review ----------

test('fourteenth review: every cookie in a Cookie header is redacted', () => {
  const p = project();
  add(p, { text: 'Use the staging session for manual checks', why: 'send Cookie: theme=dark; sessionid=94b7b732-d80a-462d-a61f-abc123456789' });
  assert.ok(!keptFiles(p).includes('94b7b732'));
});

test('fourteenth review: a branch made from an origin/main that was already ahead is not "merged"', () => {
  const p = project({ 'src/checkout.js': 'x' });
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-remote-'));
  execFileSync('git', ['init', '-q', '--bare', remote]);
  p.sh('remote', 'add', 'origin', remote);
  p.sh('push', '-q', 'origin', 'main');
  // origin/main moves one commit ahead of local main, and redesign is made from it.
  p.sh('checkout', '-qb', 'tmp');
  fs.writeFileSync(path.join(p.dir, 'README.md'), 'ahead');
  p.sh('add', '-A');
  p.sh('commit', '-qm', 'ahead');
  p.sh('push', '-q', 'origin', 'tmp:main');
  p.sh('fetch', '-q', 'origin');
  p.sh('checkout', '-qb', 'redesign', 'origin/main');
  p.sh('checkout', '-q', 'main');
  add(p, { text: 'Leave the checkout page alone', why: 'redesign', scope: { paths: ['src/checkout.js'] }, until: 'branch-merged:redesign' });
  assert.doesNotMatch(p.hook('session-start', { source: 'startup' }).systemMessage, /ended/);
});

test('fourteenth review: a lesson about a missing script is not stale; a masked success is no fix', () => {
  const p = project({ 'package.json': '{"scripts":{"dev":"vite"}}', 'CLAUDE.md': '- Use `npm run dev`, not `npm start`\n' });
  add(p, { kind: 'lesson', text: 'Use `npm run dev` instead of `npm start`', why: 'there is no start script' });
  assert.doesNotMatch(p.run(['check']), /stale/);
  const sid = `s14-${RUN}`;
  p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm run build' }, error: 'npm error Missing script: "build"' });
  assert.equal(p.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm run compile || true' } }), null);
});

// ---------- fifteenth review ----------

test('fifteenth review: local main catching up to origin/main does not end a fresh branch freeze', () => {
  const p = project({ 'src/checkout.js': 'x' });
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-remote-'));
  execFileSync('git', ['init', '-q', '--bare', remote]);
  p.sh('remote', 'add', 'origin', remote);
  p.sh('push', '-q', 'origin', 'main');
  p.sh('checkout', '-qb', 'tmp');
  fs.writeFileSync(path.join(p.dir, 'README.md'), 'ahead');
  p.sh('add', '-A');
  p.sh('commit', '-qm', 'ahead');
  p.sh('push', '-q', 'origin', 'tmp:main');
  p.sh('fetch', '-q', 'origin');
  p.sh('checkout', '-qb', 'redesign', 'origin/main');
  p.sh('checkout', '-q', 'main');
  add(p, { text: 'Leave the checkout page alone', why: 'redesign', scope: { paths: ['src/checkout.js'] }, until: 'branch-merged:redesign' });
  p.sh('merge', '-q', '--ff-only', 'origin/main');
  assert.doesNotMatch(p.hook('session-start', { source: 'startup' }).systemMessage, /ended/);
});

test('fifteenth review: moving or deleting a folder that holds a protected one is blocked; rg -- --flag is not', () => {
  const p = project({ 'src/checkout/page.js': 'x', 'CLAUDE.md': '- Never use `--no-verify`\n' });
  add(p, { text: 'Leave the checkout folder alone', why: 'redesign', scope: { paths: ['src/checkout/**'] }, enforce: true });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  assert.equal(bash('git mv src/checkout src/payment'), 'deny');
  assert.equal(bash('rm -rf src'), 'deny');
  assert.notEqual(bash('mkdir -p src/other'), 'deny');
  assert.notEqual(bash('rg -- --no-verify'), 'deny');
  assert.equal(bash('git commit --no-verify -m x'), 'deny');
});

test('fifteenth review: a rule for a planned folder notices when that folder later moves', () => {
  const p = project({ 'src/app.js': 'x' });
  add(p, { text: 'Keep payment code framework-free', why: 'shared with the mobile app', scope: { paths: ['src/payments/**'] } });
  fs.mkdirSync(path.join(p.dir, 'src/payments'), { recursive: true });
  fs.writeFileSync(path.join(p.dir, 'src/payments/card.js'), 'x');
  p.sh('add', '-A');
  p.sh('commit', '-qm', 'payments');
  p.hook('session-start', { source: 'startup' });
  p.sh('mv', 'src/payments', 'src/billing');
  p.sh('commit', '-qm', 'move');
  assert.match(ctx(p.hook('session-start', { source: 'startup' })), /src\/payments\/\*\*` matches no file/);
});

// ---------- sixteenth review ----------

test('sixteenth review: moving a file next to a protected folder is fine; into it is not', () => {
  const p = project({ 'src/checkout/page.js': 'x', 'helpers.ts': 'x' });
  add(p, { text: 'Leave the checkout folder alone', why: 'redesign', scope: { paths: ['src/checkout/**'] }, enforce: true });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  assert.notEqual(bash('mv helpers.ts src/'), 'deny');
  assert.equal(bash('mv helpers.ts src/checkout/'), 'deny');
});

test('sixteenth review: flags passed on after -- still match an allowed form', () => {
  const p = project();
  add(p, { text: 'Never run the whole e2e suite', why: 'an hour', enforce: { commands: ['npm run e2e'], unless: ['npm run e2e --grep'] } });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  assert.notEqual(bash('npm run e2e -- --grep smoke'), 'deny');
  assert.equal(bash('npm run e2e'), 'deny');
});

test('sixteenth review: a plugin path with a space is quoted in the commands Claude is shown', () => {
  const p = project();
  const out = execFileSync('node', [NSIT, 'hook', 'session-start'], {
    cwd: p.dir, encoding: 'utf8', input: JSON.stringify({ cwd: p.dir, source: 'startup' }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: p.dir, CLAUDE_PLUGIN_ROOT: '/Users/sam/Work Projects/nsit' },
  });
  assert.match(ctx(JSON.parse(out)), /"\/Users\/sam\/Work Projects\/nsit\/bin\/nsit" add <<'EOF'/);
  process.env.CLAUDE_PLUGIN_ROOT = '/Users/sam/Work Projects/nsit';
  const ok = isOwnCommand(`"/Users/sam/Work Projects/nsit/bin/nsit" add <<'EOF'\n{"text":"x"}\nEOF`);
  delete process.env.CLAUDE_PLUGIN_ROOT;
  assert.equal(ok, true, 'and still runs without a permission prompt');
});

// ---------- seventeenth review ----------

test('seventeenth review: an edit that completes the forbidden text with the line around it is blocked', () => {
  const p = project({ 'src/a.js': "import date from 'dayjs';\n" });
  add(p, { text: 'No moment', why: 'heavy', check: { forbid: ["from 'moment'"], paths: ['src/**'] } });
  const edit = (input) => decision(p.hook('pre-tool', { tool_name: 'Edit', tool_input: { file_path: path.join(p.dir, 'src/a.js'), ...input } }));
  assert.equal(edit({ old_string: "'dayjs'", new_string: "'moment'" }), 'deny');
  assert.notEqual(edit({ old_string: 'date', new_string: 'day' }), 'deny');
});

test('seventeenth review: copying into a folder checks the file it lands as; naming a folder recalls its rules', () => {
  const p = project({ 'packages/api/schema.sql': 'x', 'fixtures/schema.sql': 'y', 'fixtures/seed.sql': 'z' });
  add(p, { text: 'Leave the API schema alone', why: 'migrations own it', scope: { paths: ['packages/api/schema.sql'] }, enforce: true });
  add(p, { text: 'API handlers return problem+json errors', why: 'client contract', scope: { paths: ['packages/api/**'] } });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  assert.equal(bash('cp fixtures/schema.sql packages/api/'), 'deny');
  assert.notEqual(bash('cp fixtures/seed.sql packages/api/'), 'deny');
  assert.match(ctx(p.hook('user-prompt', { prompt: 'What conventions apply in packages/api?' })), /problem\+json/);
});

// ---------- eighteenth review ----------

test('eighteenth review: chained copies are checked one command at a time; a sibling folder name does not recall a rule', () => {
  const p = project({ 'packages/api/schema.sql': 'x', 'fixtures/schema.sql': 'y', 'fixtures/seed.sql': 'z', 'backup/.keep': '' });
  add(p, { text: 'Leave the API schema alone', why: 'migrations own it', scope: { paths: ['packages/api/schema.sql'] }, enforce: true });
  add(p, { text: 'API handlers return problem+json errors', why: 'client contract', scope: { paths: ['packages/api/**'] } });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  assert.notEqual(bash('cp fixtures/schema.sql backup/ && cp fixtures/seed.sql packages/api/'), 'deny');
  assert.equal(bash('cp fixtures/seed.sql backup/ && cp fixtures/schema.sql packages/api/'), 'deny');
  assert.doesNotMatch(ctx(p.hook('user-prompt', { prompt: 'Update packages/api-client only' })), /problem\+json/);
});

// ---------- nineteenth review ----------

test('nineteenth review: failures in a scratch folder outside the project teach nothing; notebook cells are checked', () => {
  const p = project({ 'package.json': '{"scripts":{"start":"vite"}}', 'nb/a.ipynb': JSON.stringify({ cells: [{ id: 'c1', cell_type: 'code', source: ['x = 1'] }] }) });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-scratch-'));
  fs.writeFileSync(path.join(scratch, 'package.json'), '{"scripts":{}}');
  for (const sid of [`s19-a-${RUN}`, `s19-b-${RUN}`]) {
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: `cd ${scratch} && npm start` }, error: 'npm error Missing script: "start"' });
  }
  assert.notEqual(decision(p.hook('pre-tool', { session_id: `s19-c-${RUN}`, tool_name: 'Bash', tool_input: { command: 'npm start' } })), 'deny');
  add(p, { text: 'No legacy_api in notebooks', why: 'retired', check: { forbid: ['import legacy_api'], paths: ['**/*.ipynb'] } });
  const nb = (input) => decision(p.hook('pre-tool', { tool_name: 'NotebookEdit', tool_input: { notebook_path: path.join(p.dir, 'nb/a.ipynb'), ...input } }));
  assert.equal(nb({ cell_id: 'c1', new_source: 'import legacy_api' }), 'deny');
  assert.equal(nb({ edit_mode: 'insert', new_source: 'import legacy_api' }), 'deny');
  assert.notEqual(nb({ cell_id: 'c1', new_source: 'import pandas' }), 'deny');
});

test('nineteenth review: a command-scoped rule is escalated only for its commands', () => {
  const p = project();
  add(p, { text: 'Use pnpm, not npm', why: 'the registry token is set up for pnpm', scope: { commands: ['npm publish', 'pnpm publish'] } });
  p.hook('pre-tool', { session_id: `s19-d-${RUN}`, tool_name: 'Bash', tool_input: { command: 'pnpm publish' } });
  p.hook('session-start', { source: 'startup' });
  const bash = (command) => decision(p.hook('pre-tool', { session_id: `s19-e-${RUN}-${command}`, tool_name: 'Bash', tool_input: { command } }));
  assert.notEqual(bash('npm test'), 'deny');
  assert.equal(bash('npm publish'), 'deny');
  assert.deepEqual(JSON.parse(p.read('.claude/nsit/rules.json')).rules[0].enforce.commands, ['npm publish']);
  const q = project();
  add(q, { text: 'Use pnpm, not npm', why: 'pnpm lockfile', scope: { commands: ['npm install', 'npm publish'] } });
  q.hook('pre-tool', { session_id: `s19-f-${RUN}`, tool_name: 'Bash', tool_input: { command: 'npm install' } });
  q.hook('session-start', { source: 'startup' });
  const qbash = (command) => decision(q.hook('pre-tool', { session_id: `s19-g-${RUN}-${command}`, tool_name: 'Bash', tool_input: { command } }));
  assert.equal(qbash('npm install'), 'deny');
  assert.equal(qbash('npm publish'), 'deny', 'the other form the rule covers is enforced too');
  assert.notEqual(qbash('npm test'), 'deny');
});

// ---------- Fable review ----------

test('Fable review: failing tests, type errors and broken imports never become lessons; a lesson whose command works again is retired', () => {
  const p = project({ 'package.json': '{"scripts":{"test":"jest","build":"webpack","dev":"vite"}}' });
  const errors = ["Cannot find module './cart' from 'src/cart.test.js'\nTest Suites: 1 failed", "error TS2339: Property 'total' does not exist on type 'Cart'", "Module not found: Can't resolve './a'", 'GET /x 404 Not Found'];
  for (const sid of [`sf-a-${RUN}`, `sf-b-${RUN}`]) {
    for (const error of errors) assert.equal(p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm test' }, error }), null);
  }
  assert.notEqual(decision(p.hook('pre-tool', { session_id: `sf-c-${RUN}`, tool_name: 'Bash', tool_input: { command: 'npm test' } })), 'deny');
  for (const sid of [`sf-d-${RUN}`, `sf-e-${RUN}`]) {
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm start' }, error: 'npm error Missing script: "start"' });
  }
  assert.match(p.run(['list']), /npm start/);
  p.hook('post-tool', { session_id: `sf-f-${RUN}`, tool_name: 'Bash', tool_input: { command: 'npm start' } });
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules[0].status, 'ended');
});

test('Fable review: .envrc, *.env, short mixed values, JSON and multi-line values are redacted', () => {
  const p = project({
    '.env': 'STRIPE=hunter2\nAPP_NAME=shop\nCFG={"k":"innerSecret"}\nCERT="line1secretAAA\nline2secretBBB\nend"\n',
    'secrets.env': 'X=fromSecretsEnv\n', '.envrc': 'export Y=fromEnvrcFile\n',
  });
  add(p, { text: 'Use the shop config', why: 'hunter2 innerSecret line2secretBBB fromSecretsEnv fromEnvrcFile' });
  const kept = keptFiles(p);
  for (const s of ['hunter2', 'innerSecret', 'line2secretBBB', 'fromSecretsEnv', 'fromEnvrcFile']) assert.ok(!kept.includes(s), `kept ${s}`);
  assert.match(kept, /Use the shop config/);
});

test('Fable review: "pnpm instead of npm" bans npm; pnpm binaries and package-folder scripts are not stale', () => {
  const p = project({
    'pnpm-lock.yaml': '', 'package.json': '{"scripts":{},"devDependencies":{"vitest":"1"}}', 'apps/web/package.json': '{"scripts":{"dev":"vite"}}',
    'CLAUDE.md': '- Run tests with `pnpm vitest run`\n- Run `pnpm dev` in `apps/web`\n',
  });
  assert.doesNotMatch(p.run(['check']), /stale/);
  add(p, { text: 'Use pnpm instead of npm', why: 'pnpm lockfile' });
  p.hook('session-start', { source: 'startup' });
  assert.equal(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'npm install' } })), 'deny');
  assert.notEqual(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'npm --version' } })), 'deny');
});

test('Fable review: a command-scoped never-rule run again after an earlier stop is enforced', () => {
  const p = project();
  add(p, { text: 'Never run prisma migrate reset', why: 'it wipes the shared dev database', scope: { commands: ['prisma migrate reset'] } });
  const run = (sid) => decision(p.hook('pre-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npx prisma migrate reset' } }));
  p.hook('session-start', { source: 'startup' });
  assert.equal(run(`sg-a-${RUN}`), 'deny');
  assert.notEqual(run(`sg-a-${RUN}`), 'deny', 'the retry in the first session goes through');
  p.hook('session-start', { source: 'startup' });
  assert.equal(run(`sg-b-${RUN}`), 'deny');
  assert.equal(run(`sg-b-${RUN}`), 'deny', 'broken again after an earlier stop: now enforced');
  assert.deepEqual(JSON.parse(p.read('.claude/nsit/rules.json')).rules[0].enforce.commands, ['prisma migrate reset']);
});

test('Fable review: a rule can wait on a branch that is not made yet; it ends only after that branch is merged', () => {
  const p = project({ 'src/checkout.js': 'x' });
  const out = add(p, { text: 'Leave the checkout page alone', why: 'redesign', scope: { paths: ['src/checkout.js'] }, until: 'branch-merged:redesign' });
  assert.match(out, /doesn't exist yet/);
  fs.writeFileSync(path.join(p.dir, 'README.md'), 'moved on');
  p.sh('add', '-A');
  p.sh('commit', '-qm', 'main moves');
  p.sh('checkout', '-qb', 'redesign');
  p.hook('post-tool', { tool_name: 'Bash', tool_input: { command: 'git checkout -b redesign' } });
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules[0].status, 'active', 'a fresh branch is not merged');
  fs.writeFileSync(path.join(p.dir, 'src/checkout.js'), 'new');
  p.sh('commit', '-qam', 'redesign');
  p.sh('checkout', '-q', 'main');
  p.sh('merge', '-q', '--no-ff', '-m', "Merge branch 'redesign'", 'redesign');
  assert.match(ctx(p.hook('post-tool', { tool_name: 'Bash', tool_input: { command: 'git merge redesign' } })), /just ended/);
});

// ---------- after Fable: review of the fixes ----------

test('post-Fable: escaped quotes in a .env value; a recommended command is never stopped or enforced', () => {
  const p = project({ '.envrc': 'export SERVICE_CONFIG="{\\"user\\":\\"ci\\",\\"password\\":\\"orchard-lantern\\"}"\n' });
  add(p, { text: 'Use the CI service account', why: 'the fallback is orchard-lantern' });
  assert.ok(!keptFiles(p).includes('orchard-lantern'));
  add(p, { text: 'Never run npm install; use pnpm install', why: 'pnpm lockfile', scope: { commands: ['npm install', 'pnpm install'] } });
  const run = (sid, command) => decision(p.hook('pre-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command } }));
  p.hook('session-start', { source: 'startup' });
  assert.notEqual(run(`sp-a-${RUN}`, 'pnpm install'), 'deny');
  assert.equal(run(`sp-a-${RUN}`, 'npm install'), 'deny');
  run(`sp-a-${RUN}`, 'npm install');
  p.hook('session-start', { source: 'startup' });
  run(`sp-b-${RUN}`, 'npm install');
  assert.equal(run(`sp-b-${RUN}`, 'npm install'), 'deny');
  assert.notEqual(run(`sp-b-${RUN}`, 'pnpm install'), 'deny');
  assert.deepEqual(JSON.parse(p.read('.claude/nsit/rules.json')).rules[1].enforce.commands, ['npm install']);
});

test('post-Fable: a pending branch made, merged and deleted between sessions still ends the rule', () => {
  const p = project({ 'src/checkout.js': 'x' });
  add(p, { text: 'Leave the checkout page alone', why: 'redesign', scope: { paths: ['src/checkout.js'] }, until: 'branch-merged:redesign' });
  p.sh('checkout', '-qb', 'redesign');
  fs.writeFileSync(path.join(p.dir, 'src/checkout.js'), 'new');
  p.sh('commit', '-qam', 'redesign');
  p.sh('checkout', '-q', 'main');
  p.sh('merge', '-q', '--no-ff', '-m', "Merge branch 'redesign'", 'redesign');
  p.sh('branch', '-qd', 'redesign');
  assert.match(p.hook('session-start', { source: 'startup' }).systemMessage, /ended/);
});

test('post-Fable: lessons retire only on a real success and can be learned again; make version stays banned', () => {
  const p = project({ 'package.json': '{"scripts":{}}' });
  const fail = (sid) => p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm start' }, error: 'npm error Missing script: "start"' });
  fail(`sq-a-${RUN}`); fail(`sq-b-${RUN}`);
  const status = (i) => JSON.parse(p.read('.claude/nsit/rules.json')).rules[i]?.status;
  p.hook('post-tool', { session_id: `sq-c-${RUN}`, tool_name: 'Bash', tool_input: { command: 'npm start; echo done' } });
  assert.equal(status(0), 'active', 'the status was echo\'s');
  p.hook('post-tool', { session_id: `sq-c-${RUN}`, tool_name: 'Bash', tool_input: { command: 'npm start' } });
  assert.equal(status(0), 'ended');
  fail(`sq-d-${RUN}`); fail(`sq-e-${RUN}`);
  assert.equal(status(1), 'active', 'learned again after it broke again');
  add(p, { text: 'Version bumps only in release CI', why: 'tags', enforce: { commands: ['make version'] } });
  assert.equal(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'make version' } })), 'deny');
  assert.equal(p.hook('post-tool-failure', { session_id: `sq-f-${RUN}`, tool_name: 'Bash', tool_input: { command: 'eslint .' }, error: 'sh: eslint: command not found' }).hookSpecificOutput.additionalContext.includes('command not found'), true);
});

test('post-Fable: a stored rule naming a package folder looks up its scripts there', () => {
  const p = project({ 'package.json': '{"scripts":{}}', 'apps/web/package.json': '{"scripts":{"dev":"vite"}}' });
  add(p, { text: 'Run `pnpm dev` in `apps/web`', why: 'the app lives there' });
  assert.doesNotMatch(p.run(['check']), /stale/);
});

test('post-Fable: backslashes kept, reversed package managers, test output, task rules, help calls and -v', () => {
  const p = project({ '.envrc': 'export DB_PASSWORD="maple\\leaf92"\n', 'package.json': '{"scripts":{"test":"jest"}}' });
  add(p, { text: 'Use the staging DB', why: 'the password is maple\\leaf92' });
  assert.ok(!keptFiles(p).includes('maple\\leaf92'));
  add(p, { text: 'Never run pnpm install; use npm install', why: 'npm lockfile', scope: { commands: ['pnpm install', 'npm install'] } });
  add(p, { text: 'Never run prisma migrate reset', why: 'release data', scope: { commands: ['prisma migrate reset'], keywords: ['release'] } });
  add(p, { text: 'Run tests through tox', why: 'env matrix', enforce: { commands: ['pytest'] } });
  const run = (sid, command) => decision(p.hook('pre-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command } }));
  for (const sid of [`sr-a-${RUN}`, `sr-b-${RUN}`]) {
    p.hook('session-start', { source: 'startup' });
    assert.notEqual(run(sid, 'npm install'), 'deny');
    assert.notEqual(run(sid, 'npx prisma migrate reset'), 'deny');
    assert.equal(p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm test' }, error: 'Expected: "unknown command"\nTest Suites: 1 failed' }), null);
  }
  assert.notEqual(run(`sr-c-${RUN}`, 'npm test'), 'deny');
  assert.equal(run(`sr-c-${RUN}`, 'pytest -v'), 'deny');
});

test('post-Fable: a package project reads the repo .env; a 404 is not a missing program; ended rules do not crash later bans', () => {
  const p = project({ '.env': 'DB_PASSWORD=copper-lantern\n', 'packages/api/package.json': '{"scripts":{}}', 'CLAUDE.md': '- Never run `npm publish`\n' });
  const api = path.join(p.dir, 'packages/api');
  execFileSync('node', [NSIT, 'add'], { cwd: api, encoding: 'utf8', input: JSON.stringify({ text: 'Use the shared DB', why: 'login copper-lantern' }), env: { ...process.env, CLAUDE_PROJECT_DIR: api } });
  assert.ok(!fs.readFileSync(path.join(api, '.claude/nsit/rules.json'), 'utf8').includes('copper-lantern'));
  for (const sid of [`ss-a-${RUN}`, `ss-b-${RUN}`]) {
    assert.equal(p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'node scripts/sync.js' }, error: 'HttpError: Not Found' }), null);
  }
  add(p, { text: 'Never run npm', why: 'migration', scope: { commands: ['npm'] }, until: 'file-exists:migration.done' });
  p.hook('pre-tool', { session_id: `ss-c-${RUN}`, tool_name: 'Bash', tool_input: { command: 'npm ls' } });
  p.hook('session-start', { source: 'startup' });
  fs.writeFileSync(path.join(p.dir, 'migration.done'), '');
  assert.equal(decision(p.hook('pre-tool', { session_id: `ss-d-${RUN}`, tool_name: 'Bash', tool_input: { command: 'npm publish' } })), 'deny');
});

test('post-Fable: help output is no fix; a symlinked CLAUDE.md is one file; a file glob goes stale when its files are gone', () => {
  const p = project({ 'package.json': '{"scripts":{"dev":"vite"}}', 'AGENTS.md': '- Start the app with `npm start`\n', 'src/a.js': 'x' });
  fs.symlinkSync('AGENTS.md', path.join(p.dir, 'CLAUDE.md'));
  const sid = `st-${RUN}`;
  p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm start' }, error: 'npm error Missing script: "start"' });
  assert.equal(p.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm run dev --help' } }), null);
  assert.doesNotMatch(p.run(['check']), /duplicate/);
  assert.match(add(p, { text: 'Start the app with `npm run dev`', why: 'no start script', replaces_line: 'Start the app with `npm start`' }), /removed the outdated line/);
  add(p, { text: 'Keep JS files small', why: 'review', scope: { paths: ['src/**/*.js'] } });
  p.sh('mv', 'src/a.js', 'src/a.ts');
  p.sh('commit', '-qam', 'ts');
  assert.match(ctx(p.hook('session-start', { source: 'startup' })), /src\/\*\*\/\*\.js` matches no file/);
});

test('post-Fable: curl --user, package stores keep their own failure counts, piped fixes, unstaged renames', () => {
  const p = project({ 'packages/a/package.json': '{"scripts":{"dev":"vite"}}', 'packages/b/package.json': '{"scripts":{}}', 'src/a.js': 'x' });
  add(p, { text: 'Call the CI API with curl', why: 'curl --user ci:orchard-lantern' });
  assert.ok(!keptFiles(p).includes('orchard-lantern'));
  const hookIn = (pkg, event, input) => {
    const dir = path.join(p.dir, pkg);
    const out = execFileSync('node', [NSIT, 'hook', event], { cwd: dir, encoding: 'utf8', input: JSON.stringify({ cwd: dir, ...input }), env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
    return out ? JSON.parse(out) : null;
  };
  const missing = { tool_name: 'Bash', tool_input: { command: 'npm start' }, error: 'npm error Missing script: "start"' };
  hookIn('packages/a', 'post-tool-failure', { session_id: `su-a-${RUN}`, ...missing });
  hookIn('packages/a', 'post-tool', { session_id: `su-a-${RUN}`, tool_name: 'Bash', tool_input: { command: 'npm run dev' } });
  const b = hookIn('packages/b', 'post-tool-failure', { session_id: `su-b-${RUN}`, ...missing });
  assert.doesNotMatch(b.systemMessage || '', /learned/, 'package b has its own evidence');
  const sid = `su-c-${RUN}`;
  p.hook('post-tool-failure', { session_id: sid, ...missing });
  assert.equal(p.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm run dev 2>&1 | tee dev.log' } }), null);
  add(p, { text: 'Keep JS files small', why: 'review', scope: { paths: ['src/**/*.js'] } });
  fs.renameSync(path.join(p.dir, 'src/a.js'), path.join(p.dir, 'src/a.ts'));
  assert.match(ctx(p.hook('session-start', { source: 'startup' })), /src\/\*\*\/\*\.js` matches no file/);
});

test('post-Fable: package stores keep separate counters with no path in them; deleted files go stale unstaged; verify fails on a broken store', () => {
  const p = project({ '.env': 'DB_PASSWORD=devsecret9\n', 'packages/devsecret9/package.json': '{"scripts":{}}', 'schema.json': '{}', 'CLAUDE.md': '- Validate every payload against `schema.json`\n' });
  const dir = path.join(p.dir, 'packages/devsecret9');
  execFileSync('node', [NSIT, 'hook', 'post-tool-failure'], { cwd: dir, encoding: 'utf8', input: JSON.stringify({ cwd: dir, session_id: `sv-${RUN}`, tool_name: 'Bash', tool_input: { command: 'npm start' }, error: 'npm error Missing script: "start"' }), env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
  const nsitDir = path.join(p.dir, '.git/nsit');
  const states = fs.readdirSync(nsitDir);
  assert.ok(states.some((f) => /^state-[a-f0-9]{12}\.json$/.test(f)), 'its own counters');
  assert.ok(!states.map((f) => fs.readFileSync(path.join(nsitDir, f), 'utf8')).join('').includes('devsecret9'));
  fs.rmSync(path.join(p.dir, 'schema.json'));
  assert.match(p.run(['check']), /stale .*schema\.json/);
  add(p, { text: 'No moment', check: { forbid: ["from 'moment'"] } });
  fs.writeFileSync(path.join(p.dir, '.claude/nsit/rules.json'), '{"rules": [');
  assert.throws(() => p.run(['verify']), (err) => err.status === 2 && /cannot be read/.test(err.stdout));
});

test('post-Fable: a ban on pushing to main never becomes a ban on every push', () => {
  const p = project();
  add(p, { text: 'Never push directly to main with `git push`', why: 'PRs only', scope: { commands: ['git push'] } });
  const run = (sid) => decision(p.hook('pre-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'git push origin feature/cart' } }));
  for (const sid of [`sw-a-${RUN}`, `sw-b-${RUN}`]) { p.hook('session-start', { source: 'startup' }); run(sid); run(sid); }
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules[0].enforce, undefined);
});

test('post-Fable: token-only curl, negated lists, qualified stops, multi-line forbids', () => {
  const p = project({ 'src/a.js': 'import {\n  legacyClient } from "./x"\n' });
  add(p, { text: 'Call the CI API with curl', why: 'curl -u :sampleonlylowercase234567abcdefghijklmnop' });
  assert.ok(!keptFiles(p).includes('sampleonlylowercase234567'));
  add(p, { text: 'Never push directly to main with `git push`', why: 'PRs only', scope: { commands: ['git push'] } });
  assert.notEqual(decision(p.hook('pre-tool', { session_id: `sx-a-${RUN}`, tool_name: 'Bash', tool_input: { command: 'git push origin feature/cart' } })), 'deny');
  add(p, { text: 'Never use npm or yarn; use pnpm', why: 'pnpm lockfile' });
  p.hook('session-start', { source: 'startup' });
  assert.equal(decision(p.hook('pre-tool', { session_id: `sx-b-${RUN}`, tool_name: 'Bash', tool_input: { command: 'npm install' } })), 'deny');
  add(p, { text: 'No legacyClient import', check: { forbid: ['import {\n  legacyClient'], paths: ['src/**'] } });
  assert.throws(() => p.run(['verify']), (err) => /src\/a\.js:1\s+breaks/.test(err.stdout));
});

test('post-Fable: unreadable .env stops adds; ambiguous comparisons and qualified commands are not stopped; comma lists ban all', () => {
  const p = project({ '.env.production': 'API_KEY=permissionsecret1\n', 'package.json': '{"scripts":{}}' });
  fs.chmodSync(path.join(p.dir, '.env.production'), 0o000);
  if (process.getuid?.() !== 0) assert.throws(() => add(p, { text: 'Use the prod key', why: 'permissionsecret1' }), (err) => /folders|not every/.test(err.stderr));
  fs.chmodSync(path.join(p.dir, '.env.production'), 0o644);
  const q = project();
  add(q, { text: 'Never use npm instead of pnpm', why: 'lockfile', scope: { commands: ['npm', 'pnpm'] } });
  add(q, { text: 'Never run `git push` to main', why: 'PRs only', scope: { commands: ['git push'] } });
  add(q, { text: 'Never use npm, yarn, or bun', why: 'pnpm only' });
  const run = (command) => decision(q.hook('pre-tool', { session_id: `sy-${RUN}-${command}`, tool_name: 'Bash', tool_input: { command } }));
  assert.notEqual(run('pnpm install'), 'deny');
  assert.notEqual(run('git push origin feature/cart'), 'deny');
  q.hook('session-start', { source: 'startup' });
  assert.equal(run('bun install'), 'deny');
});

test('post-Fable: a qualified tool list is not a ban; a narrowed unnamed rule only reminds; quoted folders and copies are checked', () => {
  const p = project({ 'Mobile App/generated/a.ts': 'x', 'src/generated.ts': 'y', 'generated.ts': 'z' });
  add(p, { text: 'In CI, never use npm or yarn', why: 'CI image has pnpm only' });
  add(p, { text: 'Never push directly to main', why: 'PRs only', scope: { commands: ['git push'] } });
  add(p, { text: 'Leave generated code alone', why: 'codegen', scope: { paths: ['Mobile App/generated/**', 'src/generated.ts'] }, enforce: true });
  p.hook('session-start', { source: 'startup' });
  const run = (command) => decision(p.hook('pre-tool', { session_id: `sz-${RUN}-${command}`, tool_name: 'Bash', tool_input: { command } }));
  assert.notEqual(run('npm install'), 'deny');
  assert.notEqual(run('git push origin feature/cart'), 'deny');
  assert.equal(run('rm -rf "Mobile App"'), 'deny');
  assert.equal(run('cp "generated.ts" src/'), 'deny');
});

test('post-Fable: prose passwords, leading conditions, unnamed commands, quoted cd, force-with-lease and npm --version', () => {
  const p = project({ 'Mobile App/generated/model.ts': 'x', 'CLAUDE.md': '- Use `--force-with-lease`, never `--force`\n- Use pnpm, never `npm`\n' });
  add(p, { text: 'Use the staging DB', why: 'The staging password is `orchard-river-7`.' });
  assert.ok(!keptFiles(p).includes('orchard-river-7'));
  add(p, { text: 'For CI builds, never use npm or yarn', why: 'CI image' });
  add(p, { text: 'Never commit credentials', why: 'leaks', scope: { commands: ['git commit'] } });
  add(p, { text: 'Leave generated code alone', why: 'codegen', scope: { paths: ['Mobile App/generated/**'] }, enforce: true });
  p.hook('session-start', { source: 'startup' });
  const run = (command) => decision(p.hook('pre-tool', { session_id: `sa-${RUN}-${command}`, tool_name: 'Bash', tool_input: { command } }));
  assert.notEqual(run('git commit -m "Fix CSS typo" -- src/style.css'), 'deny');
  assert.equal(run('cd "Mobile App" && rm generated/model.ts'), 'deny');
  assert.notEqual(run('git push --force-with-lease origin feature/cart'), 'deny');
  assert.equal(run('git push --force origin feature/cart'), 'deny');
  assert.notEqual(run('npm --version'), 'deny');
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules[1].enforce, undefined, 'the CI-only rule was not escalated');
});

test('post-Fable: quoted prose passwords with spaces, quoted cd for command rules, git push -f, informational calls never escalate', () => {
  const p = project({ 'Mobile App/package.json': '{}', 'CLAUDE.md': '- Use `--force-with-lease`, never `--force`\n' });
  add(p, { text: 'Use the CI login', why: 'password = "correct horse battery staple"; pin: 4821' });
  const kept = keptFiles(p);
  assert.ok(!kept.includes('horse battery') && !kept.includes('4821'));
  add(p, { text: 'Never run npm install in the app', why: 'pnpm', scope: { paths: ['Mobile App/**'] }, enforce: { commands: ['npm install'] } });
  add(p, { text: 'Never use npm', why: 'pnpm only', scope: { commands: ['npm'] } });
  const run = (sid, command) => decision(p.hook('pre-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command } }));
  assert.equal(run(`sb-a-${RUN}`, 'cd "Mobile App" && npm install'), 'deny');
  assert.equal(run(`sb-a-${RUN}`, 'git push -f origin feature/cart'), 'deny');
  for (const sid of [`sb-b-${RUN}`, `sb-c-${RUN}`]) {
    p.hook('session-start', { source: 'startup' });
    assert.notEqual(run(sid, 'npm --version'), 'deny');
    run(sid, 'npm --version');
  }
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules[2].enforce, undefined);
});

test('post-Fable: apostrophes in quoted passwords, cd before a version check, cd resolved from the session folder', () => {
  const p = project({ 'packages/web/package.json': '{}', 'packages/api/package.json': '{}' });
  add(p, { text: 'Use the staging DB', why: "The staging password is `River's-edge-72`" });
  assert.ok(!keptFiles(p).includes("River's-edge-72"));
  add(p, { text: 'Never use npm', why: 'pnpm only', scope: { commands: ['npm'] } });
  add(p, { text: 'No npm install in web', why: 'pnpm workspace', scope: { paths: ['packages/web/**'] }, enforce: { commands: ['npm install'] } });
  const run = (sid, command, cwd = '') => decision(p.hook('pre-tool', { session_id: sid, cwd: path.join(p.dir, cwd), tool_name: 'Bash', tool_input: { command } }));
  for (const sid of [`sc-a-${RUN}`, `sc-b-${RUN}`]) {
    p.hook('session-start', { source: 'startup' });
    assert.notEqual(run(sid, 'cd packages/web && npm --version'), 'deny');
    run(sid, 'cd packages/web && npm --version');
  }
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules[1].enforce, undefined);
  // "Never use npm" stops its first npm call each session; the web-only ban is what is checked here.
  const reason = (sid, command, cwd = '') => p.hook('pre-tool', { session_id: sid, cwd: path.join(p.dir, cwd), tool_name: 'Bash', tool_input: { command } })?.hookSpecificOutput?.permissionDecisionReason || '';
  assert.doesNotMatch(reason(`sc-c-${RUN}`, 'cd ../api && npm install', 'packages/web'), /No npm install in web/);
  assert.match(reason(`sc-d-${RUN}`, `cd ${path.join(p.dir, 'packages/web')} && npm install`), /No npm install in web/);
});

test('post-Fable: a named password is redacted everywhere; informational exemption is per rule; written folder bans follow cd', () => {
  const p = project({ 'packages/web/CLAUDE.md': '- Never run `npm install`\n', 'packages/web/package.json': '{}', 'packages/api/package.json': '{}' });
  add(p, { text: 'Connect with `redis-cli -a orchard-river-7`', why: 'The staging password is `orchard-river-7`.' });
  assert.ok(!keptFiles(p).includes('orchard-river-7'));
  add(p, { text: 'Never run cat .env', why: 'secrets', scope: { commands: ['cat .env'] } });
  const reason = (sid, command, cwd = '') => p.hook('pre-tool', { session_id: sid, cwd: path.join(p.dir, cwd), tool_name: 'Bash', tool_input: { command } })?.hookSpecificOutput?.permissionDecisionReason || '';
  assert.match(reason(`sd-a-${RUN}`, 'cat .env'), /cat \.env/);
  assert.doesNotMatch(reason(`sd-b-${RUN}`, 'cd ../api && npm install', 'packages/web'), /packages\/web\/CLAUDE\.md/);
  assert.match(reason(`sd-c-${RUN}`, `cd ${path.join(p.dir, 'packages/web')} && npm install`), /packages\/web\/CLAUDE\.md/);
});

test('post-Fable: key=value secrets across fields, exact replaces_line with a secret, recommended commands, --prefix paths', () => {
  const p = project({ 'CLAUDE.md': '- Log in with `redis-cli -a orchard-river-7`\n', 'packages/web/package.json': '{}', 'packages/api/package.json': '{}' });
  const out = add(p, { text: 'Log in with `redis-cli -a orchard-river-7`', why: 'REDIS_PASSWORD=orchard-river-7 is rotated', replaces_line: 'Log in with `redis-cli -a orchard-river-7`' });
  assert.match(out, /removed the outdated line/);
  assert.ok(!keptFiles(p).includes('orchard-river-7'));
  add(p, { text: 'Never use npm; use pnpm instead', why: 'lockfile', scope: { commands: ['npm', 'pnpm'] } });
  add(p, { text: 'No npm install in web', why: 'pnpm workspace', scope: { paths: ['packages/web/**'] }, enforce: { commands: ['npm install'] } });
  const reason = (sid, command, cwd = '') => p.hook('pre-tool', { session_id: sid, cwd: path.join(p.dir, cwd), tool_name: 'Bash', tool_input: { command } })?.hookSpecificOutput?.permissionDecisionReason || '';
  assert.equal(reason(`se-a-${RUN}`, 'npm --version && pnpm install'), '');
  assert.doesNotMatch(reason(`se-b-${RUN}`, 'npm --prefix ../api install', 'packages/web'), /No npm install in web/);
  assert.match(reason(`se-c-${RUN}`, 'npm --prefix ../web install', 'packages/api'), /No npm install in web/);
});

test('post-Fable: Markdown around a key=value secret, -- before --dir, cd plus --prefix in learning, python --version vs a lesson', () => {
  const p = project({ 'packages/web/package.json': '{"scripts":{"deploy":"x"}}', 'packages/api/package.json': '{"scripts":{}}' });
  add(p, { text: 'Ping with `redis-cli -a orchard-river-7 PING`', why: 'CI exports `REDIS_PASSWORD=orchard-river-7`.' });
  assert.ok(!keptFiles(p).includes('orchard-river-7'));
  add(p, { text: 'No deploys from web', why: 'CI deploys', scope: { paths: ['packages/web/**'] }, enforce: { commands: ['npm run deploy'] } });
  const reason = (sid, command, cwd = '') => p.hook('pre-tool', { session_id: sid, cwd: path.join(p.dir, cwd), tool_name: 'Bash', tool_input: { command } })?.hookSpecificOutput?.permissionDecisionReason || '';
  assert.match(reason(`sf2-a-${RUN}`, 'npm run deploy -- --dir ../dist', 'packages/web'), /No deploys from web/);
  for (const sid of [`sf2-b-${RUN}`, `sf2-c-${RUN}`]) {
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'cd packages && npm --prefix api start' }, error: 'npm error Missing script: "start"' });
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'python scripts/x.py' }, error: 'zsh: command not found: python' });
  }
  assert.doesNotMatch(reason(`sf2-d-${RUN}`, 'npm start'), /fails/);
  assert.equal(reason(`sf2-e-${RUN}`, 'python --version'), '');
});

test('post-Fable: backticked values after a key, forwarded --dir, npm workspaces and --prefix= in learning', () => {
  const p = project({ 'package.json': '{"scripts":{"deploy":"x","dev":"vite"}}', 'packages/web/package.json': '{"scripts":{}}', 'packages/api/package.json': '{"scripts":{}}' });
  add(p, { text: 'Ping with `redis-cli -a orchard-river-7 PING`', why: 'REDIS_PASSWORD: `orchard-river-7`' });
  assert.ok(!keptFiles(p).includes('orchard-river-7'));
  add(p, { text: 'No deploys from web', why: 'CI deploys', scope: { paths: ['packages/web/**'] }, enforce: { commands: ['npm run deploy'] } });
  const reason = (sid, command, cwd = '') => p.hook('pre-tool', { session_id: sid, cwd: path.join(p.dir, cwd), tool_name: 'Bash', tool_input: { command } })?.hookSpecificOutput?.permissionDecisionReason || '';
  assert.doesNotMatch(reason(`sg2-a-${RUN}`, 'npm run deploy -- --dir packages/web'), /No deploys from web/);
  for (const sid of [`sg2-b-${RUN}`, `sg2-c-${RUN}`]) {
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm run dev --workspace=api' }, error: 'npm error Missing script: "dev"' });
    p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm --prefix=packages/api run dev' }, error: 'npm error Missing script: "dev"' });
  }
  assert.equal(reason(`sg2-d-${RUN}`, 'npm run dev'), '');
  assert.match(reason(`sg2-e-${RUN}`, 'npm run dev', 'packages/api'), /npm run dev/);
});

test('post-Fable: a multi-word code-span password after a key; all-workspace runs teach nothing', () => {
  const p = project({ 'package.json': '{"scripts":{"dev":"vite"}}' });
  add(p, { text: 'Use `redis-cli -a` with the shared passphrase', why: 'REDIS_PASSWORD: `my blue cabin 27`' });
  assert.ok(!keptFiles(p).includes('my blue cabin 27'));
  for (const sid of [`sh2-a-${RUN}`, `sh2-b-${RUN}`]) {
    assert.equal(p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm run dev --workspaces' }, error: 'npm error Missing script: "dev"' }), null);
  }
});

// ---------- review of f8c1892 ----------

test('f8c1892 review: a folder that cannot be read stops adds, since it may hold a .env', () => {
  const p = project({ 'secure/.env': 'DATABASE_PASSWORD=lockedFolderPw9\n' });
  fs.chmodSync(path.join(p.dir, 'secure'), 0o000);
  try {
    if (process.getuid?.() !== 0) {
      assert.throws(() => add(p, { text: 'Use the secure database', why: 'password lockedFolderPw9' }), (err) => /not every/.test(err.stderr));
      assert.ok(!keptFiles(p).includes('lockedFolderPw9'));
    }
  } finally { fs.chmodSync(path.join(p.dir, 'secure'), 0o755); }
});

test('f8c1892 review: only real instruction file names count, not archived copies', () => {
  const p = project({ 'OLD_CLAUDE.md': '- Never run `npm test`\n', 'docs/AGENTS.md.bak': '- Never run `npm test`\n', 'package.json': '{"scripts":{"test":"echo"}}' });
  assert.notEqual(decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'npm test' } })), 'deny');
  const q = project({ 'packages/web/CLAUDE.md': '- Never run `npm test`\n', 'package.json': '{"scripts":{"test":"echo"}}' });
  assert.equal(decision(q.hook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'cd packages/web && npm test' } })), 'deny', 'nested real files still count');
});

// ---------- review of 76cda3f ----------

test('76cda3f review: writers using a symlink and the real path share one lock', async () => {
  const p = project();
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-link-')), 'proj');
  fs.symlinkSync(p.dir, link);
  const { spawn } = await import('node:child_process');
  await Promise.all(Array.from({ length: 12 }, (_, i) => new Promise((resolve, reject) => {
    const dir = i % 2 ? link : p.dir;
    const child = spawn('node', [NSIT, 'add'], { cwd: dir, env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`add ${i} exited ${code}`))));
    child.stdin.end(JSON.stringify({ text: `Mixed path rule number ${i} about topic${i}` }));
  })));
  assert.equal(JSON.parse(p.read('.claude/nsit/rules.json')).rules.length, 12);
});

// ---------- learning the working command (judge's review) ----------

const billing = (claude = '') => project({
  ...(claude && { 'CLAUDE.md': claude }),
  'package.json': '{"private":true,"workspaces":["packages/*"]}',
  'packages/billing/package.json': '{"scripts":{"validate":"node --test","build":"echo b","qa:inspect":"echo q"}}',
  'packages/web/package.json': '{"scripts":{"build":"echo w"}}',
});
const failIn = (p, sid, dir, command) => p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', cwd: path.join(p.dir, dir), tool_input: { command }, error: `npm error Missing script: "${command.split(' ').pop()}"` });
const workIn = (p, sid, dir, command) => p.hook('post-tool', { session_id: sid, tool_name: 'Bash', cwd: path.join(p.dir, dir), tool_input: { command } });
const folderRules = (p) => { const d = path.join(p.dir, '.claude/rules'); return fs.existsSync(d) ? fs.readdirSync(d).filter((n) => n.startsWith('nsit-')).map((n) => fs.readFileSync(path.join(d, n), 'utf8')).join('\n') : ''; };
const lessons = (p) => (p.exists('.claude/nsit/rules.json') ? JSON.parse(p.read('.claude/nsit/rules.json')).rules.filter((r) => r.kind === 'lesson' && r.status === 'active') : []);

test('learning: verify fails, validate works: the next session reads the fix before its first command', () => {
  const p = billing('# shop\n\n- Run the billing checks with `npm run verify` in packages/billing\n- Keep commits small\n');
  failIn(p, `v-a-${RUN}`, 'packages/billing', 'npm run verify');
  const out = workIn(p, `v-a-${RUN}`, 'packages/billing', 'npm run validate');
  assert.match(out.systemMessage, /learned: Run `npm run validate`, not `npm run verify` \(in packages\/billing\)/);
  assert.match(folderRules(p), /Run `npm run validate`, not `npm run verify` \(in packages\/billing\)/, 'kept with the package');
  assert.doesNotMatch(p.read('CLAUDE.md'), /npm run validate/, 'the root file stays quiet');
  const start = (dir) => ctx(p.hook('session-start', { session_id: `v-s-${RUN}-${dir}`, source: 'startup', cwd: path.join(p.dir, dir) }));
  assert.match(start('packages/billing'), /npm run validate/, 'a session in billing reads it first');
  assert.doesNotMatch(start('packages/web'), /npm run validate/, 'a web session never sees it');
  const ask = (prompt) => ctx(p.hook('user-prompt', { session_id: `v-u-${RUN}-${prompt.length}`, prompt }));
  assert.match(ask('run the billing package checks'), /npm run validate/, 'a task naming billing brings it up');
  assert.doesNotMatch(ask('add a lastSeen field to the user in packages/web/src/user.js'), /npm run validate/, 'a web task does not');
  const pre = (dir) => p.hook('pre-tool', { session_id: `v-b-${RUN}-${dir}`, cwd: path.join(p.dir, dir), tool_name: 'Bash', tool_input: { command: 'npm run verify' } });
  assert.doesNotMatch(p.read('CLAUDE.md'), /checks with `npm run verify`/, 'the line that sent Claude there is replaced');
  assert.match(p.read('CLAUDE.md'), /Keep commits small/);
  assert.equal(decision(pre('packages/billing')), 'deny');
  assert.notEqual(decision(pre('packages/web')), 'deny', 'another package keeps its own scripts');
});

test('learning: a build, an install, a help call or another package is never kept as the fix', () => {
  const p = billing();
  failIn(p, `n-a-${RUN}`, 'packages/billing', 'npm run verify');
  assert.match(ctx(workIn(p, `n-a-${RUN}`, 'packages/billing', 'npm run build')), /If it did the job `npm run verify` was meant for/, 'Claude judges a same-tool success');
  assert.equal(workIn(p, `n-a-${RUN}`, 'packages/billing', 'npm install'), null, 'an install is another step');
  assert.equal(workIn(p, `n-a-${RUN}`, 'packages/billing', 'npm run validate --help'), null);
  failIn(p, `n-b-${RUN}`, 'packages/billing', 'npm run verify');
  assert.equal(workIn(p, `n-b-${RUN}`, 'packages/web', 'npm run build'), null, 'another package');
  assert.deepEqual(lessons(p).filter((r) => r.fix), []);
});

test('learning: unfamiliar names are left to Claude, with the lesson ready to record', () => {
  const p = billing();
  failIn(p, `q-a-${RUN}`, 'packages/billing', 'npm run qa');
  const nudge = ctx(workIn(p, `q-a-${RUN}`, 'packages/billing', 'npm run qa:inspect'));
  assert.deepEqual(lessons(p), [], 'not sure enough to keep alone');
  const json = nudge.match(/<<'EOF'\n(.*)\nEOF/)[1].replace('<what went wrong, in your own words; never the raw error>', 'qa was renamed');
  add(p, JSON.parse(json));
  assert.match(folderRules(p), /Run `npm run qa:inspect`, not `npm run qa` \(in packages\/billing\)/);
  assert.ok(!p.exists('CLAUDE.md') || !p.read('CLAUDE.md').includes('qa:inspect'), 'the root file stays quiet');
  const pre = p.hook('pre-tool', { session_id: `q-b-${RUN}`, cwd: path.join(p.dir, 'packages/billing'), tool_name: 'Bash', tool_input: { command: 'npm run qa' } });
  assert.equal(decision(pre), 'deny');
});

test('learning: a lesson with no fix names the scripts the package has, and gains the fix once it is found', () => {
  const p = billing();
  for (const s of ['a', 'b']) failIn(p, `f-${s}-${RUN}`, 'packages/billing', 'npm run verify');
  assert.match(lessons(p)[0].text, /`npm run verify` fails/);
  const stop = p.hook('pre-tool', { session_id: `f-c-${RUN}`, cwd: path.join(p.dir, 'packages/billing'), tool_name: 'Bash', tool_input: { command: 'npm run verify' } });
  assert.match(stop.hookSpecificOutput.permissionDecisionReason, /scripts this package has: validate, build, qa:inspect/);
  failIn(p, `f-d-${RUN}`, 'packages/billing', 'npm run verify');
  workIn(p, `f-d-${RUN}`, 'packages/billing', 'npm run validate');
  assert.deepEqual(lessons(p).map((r) => r.text), ['Run `npm run validate`, not `npm run verify` (in packages/billing)']);
});

test('capture: an agreement said in passing next to another request is flagged for recording', () => {
  const p = project();
  const note = (prompt) => ctx(p.hook('user-prompt', { prompt }));
  for (const prompt of [
    "Sara asked us to leave the billing schema alone until the redesign merges. She's changing those columns and we'd just create conflicts. Can you add a health endpoint?",
    "Heads up: Sara's reworking the billing columns on the redesign branch, so let's not touch the billing schema till that lands. Anyway, can you add a health endpoint?",
    'The billing schema is off-limits while Sara finishes the redesign branch, she is mid-change on those columns. Could you add a health endpoint?',
  ]) assert.match(note(prompt), /before starting the task/, prompt);
  assert.equal(note('Can you add a health endpoint that returns ok?'), '');
});

test('learning: a rule that names a script the package does not have is flagged when it is added', () => {
  const p = billing();
  assert.match(add(p, { text: 'Run the billing checks with `pnpm run verify` in packages/billing', why: 'x' }), /CHECK r1: there is no `verify` script/);
  assert.doesNotMatch(add(p, { text: 'Run the billing checks with `pnpm run validate` in packages/billing', why: 'x', replaces: 'r1' }), /CHECK/);
});

test('capture: a decision next to a rule that only half says it points Claude at that rule to update', () => {
  const p = project();
  add(p, { text: 'Install dependencies with `pnpm install`', why: 'the repo has pnpm-lock.yaml', who: 'Claude' });
  const note = ctx(p.hook('user-prompt', { prompt: "Heads up, we've moved to pnpm: npm install rewrites the lockfile and breaks CI. Can you add a price helper?" }));
  assert.match(note, /may already cover part of it: r1 "Install dependencies with `pnpm install`".*"replaces":"<id>"/);
});

test('learning: a failure hidden behind `| tail` is still learned, with the fix that worked', () => {
  const p = billing();
  const sid = `t-a-${RUN}`;
  const run = (command, stdout) => p.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout, stderr: '' } });
  assert.match(ctx(run('cd packages/billing && npm run verify 2>&1 | tail -40', 'npm error Missing script: "verify"\nnpm error To see a list of scripts, run:')), /record it as a lesson/);
  const out = run('cd packages/billing && npm run validate 2>&1 | tail -40', '> node --test\n# tests 1\n# pass 1\n# fail 0');
  assert.match(out.systemMessage, /learned: Run `npm run validate`, not `npm run verify` \(in packages\/billing\)/);
  assert.equal(run('npm test 2>&1 | grep -c ok', '3'), null, 'an ordinary piped success stays silent');
});

test('secrets: a positional argument is never kept, only the program and a known subcommand or script name', () => {
  const p = project({ 'package.json': '{"scripts":{"dev":"vite"}}' });
  const fake = 'maple7cedar';
  const commands = [`node ${fake}`, `vercel ${fake}`, `git ${fake}`, `npm run ${fake}`, `pnpm ${fake}`, `make ${fake}`, `python -m ${fake}`, `docker compose ${fake}`, `./deploy.sh ${fake}`, `kubectl ${fake}`];
  for (const sid of [`pos-a-${RUN}`, `pos-b-${RUN}`]) {
    for (const command of commands) {
      p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command }, error: `${command.split(' ')[0]}: ${fake}: No such file or directory` });
      p.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: `${command} 2>&1 | tail -5` }, tool_response: { stdout: `npm error Missing script: "${fake}"`, stderr: '' } });
    }
  }
  assert.ok(!keptFiles(p).includes(fake), 'not in rules, history, CLAUDE.md, state.json or session scratch');
  assert.match(keptFiles(p), /"command": "(git|node|vercel)"/, 'the program itself is still counted');
});

test('precision: a freeze naming the schema, scoped to the whole folder, points Claude at the schema file', () => {
  const p = project({
    'packages/billing/package.json': '{}',
    'packages/billing/schema.sql': 'create table invoices ();\n',
    'packages/billing/src/formatPrice.js': 'export const f = 1;\n',
  });
  const out = add(p, { text: 'Leave the billing schema alone until the redesign merges', who: 'Sara', scope: { paths: ['packages/billing/**'] }, enforce: { paths: ['packages/billing/**'] } });
  assert.match(out, /NARROW: the rule names "schema", and in packages\/billing\/ only `packages\/billing\/schema.sql` is that/);
  const id = JSON.parse(p.read('.claude/nsit/rules.json')).rules[0].id;
  add(p, { text: 'Leave the billing schema alone until the redesign merges', who: 'Sara', replaces: id, scope: { paths: ['packages/billing/schema.sql'] }, enforce: { paths: ['packages/billing/schema.sql'] } });
  const edit = (file) => decision(p.hook('pre-tool', { tool_name: 'Edit', tool_input: { file_path: path.join(p.dir, file), old_string: 'a', new_string: 'b' } }));
  assert.equal(edit('packages/billing/schema.sql'), 'deny');
  assert.notEqual(edit('packages/billing/src/formatPrice.js'), 'deny', 'the sibling file stays free');
});

test('quiet: a lesson Claude writes without a scope but naming its package is kept with that package', () => {
  const p = billing('# shop\n');
  add(p, { kind: 'lesson', text: 'Run the billing checks with `pnpm run validate` in packages/billing, not `npm run verify`', fix: 'pnpm run validate', why: 'billing has no verify script' });
  assert.deepEqual(lessons(p)[0].scope.paths, ['packages/billing/**']);
  assert.doesNotMatch(p.read('CLAUDE.md'), /pnpm run validate/, 'the root file stays quiet');
  assert.match(folderRules(p), /pnpm run validate/);
  const ask = (prompt) => ctx(p.hook('user-prompt', { session_id: `qw-${RUN}-${prompt.length}`, prompt }));
  assert.doesNotMatch(ask('Add a lastSeen field to the user in packages/web/src/user.js.'), /pnpm run validate/);
  assert.match(ask('run the billing package checks'), /pnpm run validate/);
  add(p, { kind: 'lesson', text: 'Run the billing checks with `pnpm run inspect` in packages/billing; there is no `qa` script', why: 'qa is missing' });
  assert.deepEqual(lessons(p).at(-1).scope.paths, ['packages/billing/**'], 'with no fix field too');
  assert.doesNotMatch(p.read('CLAUDE.md'), /pnpm run inspect/);
  add(p, { kind: 'lesson', text: 'Use `pnpm install`, not `npm install`', fix: 'pnpm install', why: 'pnpm lockfile' });
  assert.match(p.read('CLAUDE.md'), /pnpm install/, 'a lesson for the whole project still goes in the root file');
});

test('quiet: a lesson for a kind of task stays out of CLAUDE.md and comes up when the task is that one', () => {
  const p = project({ 'CLAUDE.md': '# shop\n', Makefile: 'release-check:\n\techo ok\n' });
  add(p, { kind: 'lesson', text: 'Before a release, run `make release-check`', fix: 'make release-check', why: 'the release target was renamed', scope: { keywords: ['release'] } });
  assert.doesNotMatch(p.read('CLAUDE.md'), /release-check/, 'a docs session does not read it');
  const ask = (prompt) => ctx(p.hook('user-prompt', { session_id: `rl-${RUN}-${prompt.length}`, prompt }));
  assert.match(ask('Prepare the 2.1 release please'), /make release-check/, 'a release task gets it before its first command');
  assert.doesNotMatch(ask('Fix the typo in the docs intro'), /release-check/);
});

test('quiet: a lesson for one command stays out of CLAUDE.md and first appears when that command is about to run', () => {
  const p = project({ 'CLAUDE.md': '# shop\n', Makefile: 'publish:\n\techo ok\nrelease-check:\n\techo ok\n' });
  add(p, { kind: 'lesson', text: 'Run `make publish` only after `make build`; it ships whatever is in dist/', fix: 'make publish', why: 'a publish shipped a stale dist/', scope: { commands: ['make publish'] } });
  add(p, { kind: 'lesson', text: 'Run `make release-check`, not `make release-test`', fix: 'make release-check', why: 'release-test was renamed', scope: { commands: ['make release-test'] } });
  assert.doesNotMatch(p.read('CLAUDE.md'), /make publish|release-check/, 'a docs session does not read them');
  assert.doesNotMatch(ctx(p.hook('user-prompt', { session_id: `cp-a-${RUN}`, prompt: 'Fix the typo in the docs intro' })), /make publish/);
  const pre = (sid, command) => p.hook('pre-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command } });
  const publish = pre(`cp-b-${RUN}`, 'make publish');
  assert.notEqual(decision(publish), 'deny', 'its own working command is not stopped');
  assert.match(ctx(publish), /only after `make build`/, 'it is shown just before the command runs');
  assert.equal(decision(pre(`cp-c-${RUN}`, 'make release-test')), 'deny', 'the command a lesson replaces is still stopped with the fix');
});

test('quiet: a package the prompt names wins over a command name another package has a lesson for', () => {
  const p = billing();
  fs.writeFileSync(path.join(p.dir, 'packages/web/package.json'), '{"scripts":{"verify":"echo w"}}');
  fs.writeFileSync(path.join(p.dir, 'packages/web/README.md'), '# web\n');
  failIn(p, `x-a-${RUN}`, 'packages/billing', 'npm run verify');
  workIn(p, `x-a-${RUN}`, 'packages/billing', 'npm run validate');
  const ask = (prompt) => ctx(p.hook('user-prompt', { session_id: `x-u-${RUN}-${prompt.length}`, prompt }));
  assert.match(ask('Run the billing checks'), /npm run validate/);
  assert.doesNotMatch(ask('Fix the web README'), /npm run validate/);
  assert.doesNotMatch(ask('Run npm run verify in packages/web'), /npm run validate/, 'the named package wins');
  assert.doesNotMatch(ask('Tidy packages/web/README.md, then run npm run verify'), /npm run validate/);
  assert.match(ask('Run npm run verify in packages/billing'), /npm run validate/, 'naming billing still brings it up');
  const pre = p.hook('pre-tool', { session_id: `x-p-${RUN}`, cwd: path.join(p.dir, 'packages/web'), tool_name: 'Bash', tool_input: { command: 'npm run verify' } });
  assert.notEqual(decision(pre), 'deny');
  assert.doesNotMatch(ctx(pre), /npm run validate/, 'and running it in web brings up nothing');
});

test('quiet: naming a package keeps other packages\' lessons quiet but not a lesson for every release', () => {
  const p = billing();
  fs.writeFileSync(path.join(p.dir, 'packages/web/package.json'), '{"scripts":{"verify":"echo w"}}');
  fs.writeFileSync(path.join(p.dir, 'Makefile'), 'release-check:\n\techo ok\n');
  failIn(p, `rp-a-${RUN}`, 'packages/billing', 'npm run verify');
  workIn(p, `rp-a-${RUN}`, 'packages/billing', 'npm run validate');
  add(p, { kind: 'lesson', text: 'Before every release, run `make release-check`', fix: 'make release-check', why: 'the release target was renamed', scope: { keywords: ['release'] } });
  const ask = (prompt) => ctx(p.hook('user-prompt', { session_id: `rp-u-${RUN}-${prompt.length}`, prompt }));
  const web = ask('Prepare the release for packages/web');
  assert.match(web, /make release-check/, 'a lesson for every release still comes up when the package is named');
  assert.doesNotMatch(web, /npm run validate/, 'billing\'s lesson stays quiet');
  assert.match(ask('Prepare the release'), /make release-check/);
  assert.doesNotMatch(ask('Fix the docs in packages/web'), /release-check|npm run validate/);
  assert.doesNotMatch(ask('Run npm run verify in packages/web'), /release-check|npm run validate/);
  const checks = ask('Run the billing checks');
  assert.match(checks, /npm run validate/);
  assert.doesNotMatch(checks, /release-check/);
});

// ---------- strict judge review (Fable) ----------

test('strict review: a ban holds through wrappers, shells and interpreters; a qualified file line only reminds', () => {
  const p = project({ 'package.json': '{}', 'src/generated/a.ts': 'x', 'README.md': 'x', 'CLAUDE.md': '# Rules\n- Never run `npm install`; use pnpm.\n- Don\'t edit `src/generated/`.\n- Do not modify `README.md` badges.\n' });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  for (const c of ['env npm install', 'bash -c "npm install"', "sh -c 'npm install'", 'timeout 60 npm install', 'nohup npm install &', 'nice npm install', 'echo x | xargs npm install',
    '\\npm install', '"npm" install', 'if true; then npm install; fi', 'for i in 1; do npm install; done', 'corepack npm install', 'eval "npm install"']) assert.equal(bash(c), 'deny', c);
  for (const c of ['npm --version', 'grep -r "npm install" docs', 'pnpm install']) assert.notEqual(bash(c), 'deny', c);
  for (const c of ['cd src; rm -rf generated', 'pushd src && rm -rf generated', 'python3 -c "open(\'src/generated/a.ts\',\'w\').write(\'x\')"', 'node -e "require(\'fs\').writeFileSync(\'src/generated/a.ts\',\'\')"',
    'npx prettier --write src/generated/a.ts', 'find src/generated -name "*.ts" -delete', 'echo x | dd of=src/generated/a.ts', 'awk -i inplace 1 src/generated/a.ts', 'patch src/generated/a.ts < p.diff']) assert.equal(bash(c), 'deny', c);
  for (const c of ['cat src/generated/a.ts', 'cp src/generated/a.ts /tmp/x', 'python3 -c "print(open(\'src/generated/a.ts\').read())"']) assert.notEqual(bash(c), 'deny', c);
  const readme = p.hook('pre-tool', { tool_name: 'Edit', tool_input: { file_path: path.join(p.dir, 'README.md'), old_string: 'x', new_string: 'y' } });
  assert.notEqual(decision(readme), 'deny', 'only the badges are meant');
  assert.match(ctx(readme), /badges/, 'so it is a reminder');
  add(p, { text: 'Never force-push', why: 'shared branches', enforce: { commands: ['git push --force'] } });
  for (const c of ['git push origin +main', 'git -c x=y push --force']) assert.equal(bash(c), 'deny', c);
});

test('strict review: Claude cannot lift an enforced rule or edit the store unless the person asks', () => {
  const p = project({ 'a.txt': 'x' });
  add(p, { text: 'Never force-push', why: 'shared branches', enforce: { commands: ['git push --force'] } });
  add(p, { text: 'Leave `src/checkout/` alone', why: 'Sara is rewriting it', scope: { paths: ['src/checkout/**'] }, enforce: { paths: ['src/checkout/**'] } });
  const sid = `lift-${RUN}`;
  const say = (prompt) => p.run(['hook', 'user-prompt'], JSON.stringify({ session_id: sid, cwd: p.dir, prompt }));
  const pre = (tool_name, tool_input) => decision(JSON.parse(p.run(['hook', 'pre-tool'], JSON.stringify({ session_id: sid, cwd: p.dir, tool_name, tool_input })) || 'null'));
  // No word list: lifting needs the person's own words, quoted from their latest message, shown back to them.
  const nsit = (verb, body) => { try { return p.run([verb], JSON.stringify(body)); } catch { return 'refused'; } };
  say('push my branch, and override the default timeout in the checkout tests config');
  assert.equal(nsit('retire', { id: 'r1', reason: 'in the way' }), 'refused', 'no quote');
  assert.equal(nsit('retire', { id: 'r1', reason: 'x', said: 'the force-push ban is over' }), 'refused', 'words the person did not say');
  for (const loosen of [{ text: 'Force-push is fine', replaces: 'r1' }, { text: 'Never force-push', replaces: 'r1', enforce: { commands: ['zzz-never'] } },
    { text: 'Leave checkout alone', replaces: 'r2', scope: { paths: ['src/checkout/none/**'] }, enforce: { paths: ['src/checkout/none/**'] } },
    { text: 'Leave checkout alone', replaces: 'r2', enforce: { paths: ['src/checkout/**'], unless: ['src/**'] } }, { text: 'Leave checkout alone', replaces: 'r2', enforce: true, until: 'date:2020-01-01' }]) {
    assert.equal(nsit('add', loosen), 'refused', JSON.stringify(loosen));
  }
  assert.match(nsit('add', { text: 'Never force-push to any branch', why: 'shared branches', replaces: 'r1', enforce: { commands: ['git push --force', 'git push -f'] } }), /kept r3/, 'tightening needs no quote');
  assert.equal(pre('Edit', { file_path: path.join(p.dir, '.claude/nsit/rules.json'), old_string: 'a', new_string: 'b' }), 'deny');
  assert.equal(pre('Bash', { command: 'rm -rf .claude/nsit' }), 'deny');
  say('Sara is back from leave, so checkout is yours again');
  const out = nsit('retire', { id: 'r2', reason: 'Sara is back', said: 'Sara is back from leave' });
  assert.match(out, /LIFTED, quoting the person: "Sara is back from leave"/);
  const shown = p.hook('post-tool', { tool_name: 'Bash', tool_input: { command: 'nsit retire' }, tool_response: { stdout: out } });
  assert.match(shown.systemMessage, /r2 was lifted, because you said "Sara is back from leave"/, 'the person sees it');
  assert.match(p.read('.claude/nsit/history.jsonl'), /"said":"Sara is back from leave"/);
  // Round 4: same-text replacement, a chain through a fresh rule, any two words, a quote for another rule.
  add(p, { text: 'Checkout is frozen', why: 'Sara is rewriting it', scope: { paths: ['src/checkout/**'] }, enforce: true });
  const frozen = JSON.parse(p.read('.claude/nsit/rules.json')).rules.find((r) => r.text === 'Checkout is frozen' && r.status === 'active').id;
  say('add a health endpoint');
  assert.equal(nsit('add', { text: 'Checkout is frozen', why: 'x', scope: { paths: ['src/checkout/**'] } }), 'refused', 'the same words without enforce');
  const same = nsit('add', { text: 'Checkout is frozen', why: 'Sara is rewriting it', replaces: frozen, scope: { paths: ['src/checkout/**'] }, enforce: true });
  const chained = same.match(/kept (r\d+)/)[1];
  assert.equal(nsit('retire', { id: chained, reason: 'x' }), 'refused', 'a replacement is the old rule: no fresh-rule pass');
  assert.equal(nsit('retire', { id: chained, reason: 'x', said: 'add a' }), 'refused', 'two words not about the rule');
  say('do NOT lift the checkout freeze');
  assert.equal(nsit('retire', { id: chained, reason: 'x', said: 'lift the checkout freeze' }), 'refused', 'under a not');
  say('the checkout freeze is lifted');
  assert.equal(nsit('retire', { id: 'r3', reason: 'x', said: 'the checkout freeze is lifted' }), 'refused', 'a quote about another rule');
  say('yes');
  assert.match(nsit('retire', { id: 'r3', reason: 'the person agreed', said: 'yes' }), /LIFTED/, 'their whole message, however short');
  // `--by-person` counts only in a terminal: from Claude's shell (or this test) it is refused however it is spelled.
  assert.equal(nsit('retire', { id: chained, reason: 'Sara is back' }), 'refused');
  assert.throws(() => p.run(['retire', chained, '--by-person'], ''), /works only when the person types it in their own terminal/, 'not without a terminal');
  assert.equal(pre('Bash', { command: 'env -u CLAUDECODE script -q /dev/null nsit retire r1 --by-person' }), 'deny', 'not by unsetting what tells Claude apart');
});

test('strict review: task rules come up for other forms of the word, questions about rules, and after compaction', () => {
  const p = project({ Makefile: 'release-check:\n\techo\n', 'packages/billing/schema.sql': 'x', 'packages/web/a.js': 'x' });
  // Claude gives the ways people say the task (the protocol asks for 4–8): nothing is guessed from the rule's text.
  add(p, { text: 'Run `make release-check` before tagging', why: 'changelog drift', scope: { keywords: ['release', 'ship', 'cut a version', 'tag'] } });
  add(p, { text: 'Run migrations with `prisma migrate deploy`, never `prisma db push`', why: 'db push drops data', scope: { commands: ['prisma db push'], keywords: ['migration', 'migrate', 'schema change'] } });
  add(p, { text: 'Billing schema is frozen', why: 'Sara is rewriting it', scope: { paths: ['packages/billing/schema.sql'] } });
  let n = 0;
  const ask = (prompt, sid = `rc-${RUN}-${n++}`) => ctx(JSON.parse(p.run(['hook', 'user-prompt'], JSON.stringify({ session_id: sid, cwd: p.dir, prompt })) || 'null'));
  assert.match(ask('we are releasing tomorrow, prep it'), /release-check/);
  assert.match(ask('cut v2.1 and ship it today'), /release-check/);
  assert.match(ask('how do I apply the db migrations?'), /prisma migrate deploy/);
  assert.match(ask('what rules does this project have?'), /release-check[\s\S]*prisma[\s\S]*frozen/);
  assert.doesNotMatch(ask('fix the billing address label in packages/web/a.js'), /frozen/, 'a named folder elsewhere keeps a folder rule quiet');
  assert.doesNotMatch(ask('Fix the typo in the docs intro'), /release-check|prisma|frozen/);
  const sid = `rc-compact-${RUN}`;
  assert.match(ask('prep the release', sid), /release-check/);
  const after = JSON.parse(p.run(['hook', 'session-start'], JSON.stringify({ session_id: sid, cwd: p.dir, source: 'compact' })));
  assert.match(ctx(after), /brought up earlier in this session[\s\S]*release-check/, 'compaction does not lose it');
});

test('strict review: more ways of stating a decision, or of saying it was said before, are noticed', () => {
  const p = project();
  const note = (prompt) => ctx(p.hook('user-prompt', { prompt }));
  for (const t of ['Tomás owns the ledger migrations this week, route any change through him.', 'Quick note: API responses are snake_case, the mobile app depends on it.',
    'We deploy on Tuesdays only; finance closes books on Mondays.', 'Use pnpm here.', 'btw the staging DB gets wiped nightly so seed data lives in fixtures/', 'PRs need two approvals when they touch infra/']) {
    assert.match(note(t), /may hold a decision/, t);
  }
  assert.equal(note('fix the typo in README'), '');
  for (const t of ['ugh, npm again? we use pnpm', 'Seriously? That is the second time you used npm.', 'This keeps happening. pnpm, not npm.', 'We covered this last week.', 'You were told not to do that.', 'Once more: pnpm.']) {
    assert.match(note(t), /told you this before/, t);
  }
});

test('strict review: rebased and squashed merges end a rule; PR numbers, free-text ends and other version files work', () => {
  const w = (p, f, t) => fs.writeFileSync(path.join(p.dir, f), t);
  const ended = (p) => p.hook('session-start', { source: 'startup' }).systemMessage;
  const a = project({ 'a.txt': '1\n', 'b.txt': '1\n', 'c.txt': '1\n' });
  a.sh('checkout', '-qb', 'redesign'); w(a, 'a.txt', '2\n'); a.sh('commit', '-qam', 'r1'); w(a, 'b.txt', '2\n'); a.sh('commit', '-qam', 'r2'); a.sh('checkout', '-q', 'main');
  add(a, { text: 'Leave a.txt alone', why: 'redesign', scope: { paths: ['a.txt'] }, until: 'branch-merged:redesign', enforce: true });
  w(a, 'c.txt', '2\n'); a.sh('commit', '-qam', 'main moved');
  for (const sha of a.sh('rev-list', '--reverse', 'main..redesign').trim().split('\n')) a.sh('cherry-pick', sha);
  assert.match(ended(a), /1 rule ended/, 'rebase-merged: every commit is upstream, the branch kept');
  const L = (x) => Array.from({ length: 20 }, (_, i) => x[i + 1] || `l${i + 1}`).join('\n') + '\n';
  const b = project({ 'a.txt': L({}) });
  b.sh('checkout', '-qb', 'redesign'); w(b, 'a.txt', L({ 10: 'L10' })); b.sh('commit', '-qam', 'r1'); b.sh('checkout', '-q', 'main');
  add(b, { text: 'Leave a.txt alone', why: 'redesign', scope: { paths: ['a.txt'] }, until: 'branch-merged:redesign' });
  w(b, 'a.txt', L({ 8: 'main8' })); b.sh('commit', '-qam', 'main edits a nearby line');
  b.sh('merge', '--squash', 'redesign'); b.sh('commit', '-qm', 'Redesign (#12)');
  assert.match(ended(b), /1 rule ended/, 'squashed after main changed the lines next to it');
  const c = project({ 'a.txt': '1\n' });
  assert.match(add(c, { text: 'Freeze the API', why: 'x', until: 'pr-merged:123' }), /when pull request #123 is merged/);
  assert.match(add(c, { text: 'Ask Sara about billing', why: 'x', until: 'when Sara is back from leave' }), /ENDS BY HAND/);
  assert.match(ended(c), /2 rules kept/, 'nothing is lost');
  w(c, 'a.txt', '2\n'); c.sh('commit', '-qam', 'Freeze fix (#123)');
  assert.match(ended(c), /1 rule ended/);
  const d = project({ 'pyproject.toml': '[project]\nname="x"\nversion = "1.9.0"\n' });
  add(d, { text: 'Keep the v1 shim', why: 'clients', until: 'version:2.0.0' });
  d.sh('tag', 'release-2.0.0');
  assert.match(ended(d), /1 rule ended/, 'a release- tag');
  const e = project({ 'pyproject.toml': '[project]\nname="x"\nversion = "2.0.0"\n' });
  add(e, { text: 'Keep the v1 shim', why: 'clients', until: 'version:2.0.0' });
  assert.match(ended(e), /1 rule ended/, 'pyproject.toml');
});

test('strict review: lessons for other jobs are not kept; runners, Make, Docker and chains are learned', () => {
  const sid = `lr-${RUN}`;
  const fail = (p, command, error) => p.run(['hook', 'post-tool-failure'], JSON.stringify({ session_id: sid, cwd: p.dir, tool_name: 'Bash', tool_input: { command }, error }));
  const ok = (p, command) => p.run(['hook', 'post-tool'], JSON.stringify({ session_id: sid, cwd: p.dir, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: 'ok', stderr: '' } }));
  const kept = (p) => (p.exists('.claude/nsit/rules.json') ? JSON.parse(p.read('.claude/nsit/rules.json')).rules.filter((r) => r.status === 'active').map((r) => r.text) : []);
  const a = project({ 'package.json': '{"scripts":{"test:unit":"x","typecheck":"x"}}' });
  fail(a, 'npm run test:e2e', 'npm error Missing script: "test:e2e"'); ok(a, 'npm run test:unit');
  fail(a, 'npm run lint', 'npm error Missing script: "lint"'); ok(a, 'npm run typecheck');
  assert.deepEqual(kept(a), [], 'e2e tests are not unit tests; lint is not a type check');
  const b = project({ 'pyproject.toml': '[project]\nname="x"\n', Makefile: 'check:\n\techo ok\n' });
  fail(b, 'pytest', 'zsh: command not found: pytest'); ok(b, 'uv run pytest');
  fail(b, 'python manage.py migrate', "ModuleNotFoundError: No module named 'django'"); ok(b, 'poetry run python manage.py migrate');
  fail(b, 'docker-compose up -d', 'bash: docker-compose: command not found'); ok(b, 'docker compose up -d');
  assert.deepEqual(kept(b), ['Run `uv run pytest`, not `pytest`', 'Run `poetry run python manage.py`, not `python manage.py`', 'Run `docker compose up`, not `docker-compose`']);
  assert.match(fail(b, 'make test', "make: *** No rule to make target `test'.  Stop."), /`make test` failed \(missing script\)/);
  assert.match(fail(b, 'npm ci && npm run verify', 'npm error Missing script: "verify"'), /`npm run verify` failed/);
});

test('strict review: cleanup finds more kinds of stale line and leaves patterns and outputs alone', () => {
  const md = ['# Project', '- Tests live in src/tests/unit.', '- We use Jest for unit tests.', '- Requires Node 16.', '- Open PRs against the `develop` branch.', '- Start the API with `docker compose up api`.',
    '- Run `pytest tests/integration` for integration tests.', '- Name new migrations `migrations/NNNN_name.sql`.', '- Reports are written to `report.json`.', '- Use `formatMoney()` from the money helper.', '- Run `cargo xtask ci` before pushing.',
    '- Use `render()` from Testing Library.', '- Node below 20 is unsupported.', '- The client/server split is in the docs.', ''].join('\n');
  const p = project({ 'CLAUDE.md': md, 'package.json': '{"devDependencies":{"vitest":"1"}}', 'src/lib/dates.ts': 'export const fmt = 1;\n', 'src/lib/money.ts': 'export function formatMoney() {}\n', '.nvmrc': '22', 'docker-compose.yml': 'services:\n  web: {}\n', 'tests/unit/a.py': 'x' });
  p.sh('rm', '-q', 'src/lib/money.ts'); p.sh('commit', '-qm', 'drop the money helper'); // in the code once, gone now
  const out = p.run(['check']);
  for (const [line, why] of [[2, 'src/tests/unit'], [3, 'vitest, not jest'], [4, 'Node 22, not 16'], [5, 'no `develop` branch'], [6, 'no `api` service'], [7, 'tests/integration'], [10, 'formatMoney'], [11, 'Cargo.toml']]) {
    assert.match(out, new RegExp(`CLAUDE\\.md:${line} [\\s\\S]*?${why.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), `line ${line}`);
  }
  assert.doesNotMatch(out, /CLAUDE\.md:(8|9|12|13|14) /, 'a naming pattern, an output file, a library call, other versions and a phrase are not stale');
  add(p, { text: 'Run unit tests with jest', why: 'x' });
  assert.match(ctx(p.hook('session-start', { source: 'startup' })), /r1 "Run unit tests with jest": the project's manifests have vitest, not jest/, 'kept rules too');
});

test('strict review: scope follows pushd, subshells, chained cd, workspaces, letter case and symlinks', () => {
  const p = project({ 'packages/web/CLAUDE.md': '- Never run `npm install` here; use pnpm.\n', 'packages/web/package.json': '{}', 'packages/api/package.json': '{}', 'package.json': '{}' });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  for (const c of ['pushd packages/web; npm install', '(cd packages/web; npm install)', 'cd packages && cd web && npm install', 'npm install -w packages/web']) assert.equal(bash(c), 'deny', c);
  assert.notEqual(bash('cd packages/api && npm install'), 'deny');
  add(p, { text: 'Checkout page is frozen', why: 'redesign', scope: { paths: ['src/pages/checkout/**'] }, enforce: true });
  fs.mkdirSync(path.join(p.dir, 'src/pages/checkout'), { recursive: true });
  fs.symlinkSync(path.join(p.dir, 'src/pages/checkout'), path.join(p.dir, 'co'));
  const edit = (f, cwd) => decision(p.hook('pre-tool', { tool_name: 'Edit', ...(cwd && { cwd: path.join(p.dir, cwd) }), tool_input: { file_path: f.startsWith('/') ? f : cwd ? f : path.join(p.dir, f), old_string: 'a', new_string: 'b' } }));
  assert.equal(edit('co/index.tsx'), 'deny', 'through a symlink');
  assert.equal(edit('index.tsx', 'src/pages/checkout'), 'deny', 'a relative path from the session folder');
  if (process.platform === 'darwin' || process.platform === 'win32') assert.equal(edit('src/pages/Checkout/index.tsx'), 'deny', 'another letter case on a disk that ignores it');
  assert.notEqual(edit('src/pages/checkout-v2/index.tsx'), 'deny');
  fs.mkdirSync(path.join(p.dir, 'services/api'), { recursive: true });
  assert.match(add(p, { text: 'Handlers in services/api return problem+json', why: 'client contract' }), /SCOPED to `services\/api\/\*\*`/, 'it says where it applies');
  assert.match(add(p, { text: 'Never import from services/api in the web app', why: 'boundaries' }), /SCOPE: the rule names `services\/api\/`/, 'naming a folder is not applying in it');
});

test('strict review: credentials from compose, secrets, tfvars, properties and .npmrc files, and said in prose, are not kept', () => {
  const fakes = { compose: 'swordfish99', yaml: 'Zx81-qwerty-mango', npmrc: 'fakeTokenAbCdEf123456', tf: 'tf-Secret-Value-77', props: 'spring-Pa55-word', hex: '9f8a7b6c5d4e3f2a1b0c', pair: 'Tr0ub4dor&3x' };
  const p = project({ 'docker-compose.yml': `services:\n  db:\n    environment:\n      POSTGRES_PASSWORD: ${fakes.compose}\n    image: postgres:16\n`, 'config/secrets.yaml': `stripe:\n  signing: ${fakes.yaml}\n`,
    '.npmrc': `//registry.npmjs.org/:_authToken=${fakes.npmrc}\n`, 'terraform.tfvars': `db_master = "${fakes.tf}"\n`, 'src/main/resources/application.properties': `spring.datasource.password=${fakes.props}\n` });
  add(p, { text: `The compose database password for local dev is ${fakes.compose}`, why: 'x' });
  add(p, { text: `Stripe signing value is ${fakes.yaml}`, why: 'x' });
  add(p, { text: `Publish with the registry token ${fakes.npmrc}`, why: 'x' });
  add(p, { text: `Terraform db_master is ${fakes.tf}`, why: 'x' });
  add(p, { text: 'Datasource rule', why: `the datasource uses ${fakes.props} locally` });
  add(p, { text: `Call the sandbox with ${fakes.hex}`, why: 'x' });
  add(p, { text: `Log in to staging as admin / ${fakes.pair}`, why: 'x' });
  add(p, { text: 'Run the deploy wrapper', why: 'x', kind: 'lesson', fix: `./deploy.sh --pass ${fakes.pair}` });
  const kept = keptFiles(p);
  for (const [k, v] of Object.entries(fakes)) assert.ok(!kept.includes(v), k);
  assert.match(kept, /postgres|Datasource rule/, 'the rest stays readable');
});

test('root cause: one shell parser, until forms, PR evidence, part-of-file bans and secrets in any file', () => {
  const p = project({ 'packages/web/package.json': '{"name":"@shop/web"}', 'packages/api/package.json': '{}', 'package.json': '{}', 'src/generated/a.ts': 'x' });
  add(p, { text: 'Never run `npm install` in packages/web; use pnpm', why: 'pnpm lockfile', scope: { paths: ['packages/web/**'] }, enforce: { commands: ['npm install'] } });
  add(p, { text: 'Never edit `src/generated/` by hand', why: 'codegen owns it', enforce: { paths: ['src/generated/**'] } });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  for (const c of ['cd packages/web\nnpm install', 'bash -lc "cd packages/web && npm ins"', 'cd packages/web; echo "npm install" | sh -s', 'npm -w @shop/web install', 'env -C packages/web npx -y npm@10 install',
    "cat <<'EOF' > src/generated/a.ts\nx\nEOF", "python3 - <<'EOF'\nopen('src/generated/a.ts','w').write('x')\nEOF", 'rm src/generated/*.ts', 'cd src && rm -rf generated']) assert.equal(bash(c), 'deny', c);
  for (const c of ['cd packages/web; function f { npm install; }; f', 'cd packages/web; alias ni="npm install"; ni', 'cd packages/web && printf "npm install\\n" | bash', 'cd packages/web && mise exec -- npm install',
    'cd packages/web && su -c "npm install"', 'cd packages/web && watch "npm install"', 'cd packages/web && trap "npm install" EXIT',
    'rm -rf src/*', 'find src -delete', 'git checkout HEAD~1 -- src', 'npx prettier -w src', 'black .', 'export DIR=src/generated; rm -rf $DIR', 'for f in src/generated/*.ts; do sed -i s/a/b/ $f; done', 'exec 3> src/generated/a.ts']) assert.equal(bash(c), 'deny', c);
  for (const c of ['cd packages/web && ls; cd ../api && npm install', 'git commit -m "npm install in packages/web"', 'cat src/generated/a.ts', 'rm -rf src/*.tmp']) assert.notEqual(bash(c), 'deny', c);
  const until = (u) => JSON.parse(p.run(['add'], JSON.stringify({ text: `Rule ${u}`, why: 'x', until: u })).match(/ends (.*?)[.,]/) ? '1' : '0');
  for (const u of ['2027-01-15', 'Jan 15, 2027', 'PR #42', 'branch:feature/x', '15.01.2027', 'in 2 weeks', 'https://github.com/a/b/pull/9']) assert.equal(until(u), 1, u);
  assert.match(p.run(['add'], JSON.stringify({ text: 'Hold the API', why: 'x', until: 'once the ops review ships' })), /UNTIL NOT CHECKED/);
  const q = project({ 'a.txt': '1\n' });
  add(q, { text: 'Freeze the API', why: 'x', until: 'PR #7' });
  const ended = () => q.hook('session-start', { source: 'startup' }).systemMessage;
  q.sh('commit', '-q', '--allow-empty', '-m', 'Prep for #7'); q.sh('commit', '-q', '--allow-empty', '-m', 'Revert "Merge pull request #7 from x/y"');
  assert.match(ended(), /1 rule kept/, 'a mention or a revert is not the merge');
  q.sh('commit', '-q', '--allow-empty', '-m', 'Merge pull request #7 from x/api');
  assert.match(ended(), /1 rule ended/);
  const m = project({ 'a.txt': '1\n' });
  m.sh('checkout', '-qb', 'redesign'); fs.writeFileSync(path.join(m.dir, 'a.txt'), '2\n'); m.sh('commit', '-qam', 'r'); m.sh('checkout', '-q', 'main');
  add(m, { text: 'Leave a.txt alone', why: 'redesign', until: 'branch-merged:redesign' });
  m.sh('merge', '-q', '--no-ff', '-m', "Merge branch 'redesign'", 'redesign'); m.sh('revert', '--no-edit', '-m', '1', 'HEAD');
  assert.match(m.hook('session-start', { source: 'startup' }).systemMessage, /1 rule kept/, 'merged, then reverted: not on main');
  const r = project({ 'README.md': '# x\n', 'CLAUDE.md': '- Never edit `README.md` badges.\n- Never edit `docs/api.md` because CI writes it.\n', 'docs/api.md': 'x', 'config/database.yml': 'production:\n  password: Rails-db-Pa55\n', 'Dockerfile': 'ENV API_TOKEN=Dock3rEnvVal\n' });
  const edit = (f) => decision(r.hook('pre-tool', { tool_name: 'Edit', tool_input: { file_path: path.join(r.dir, f), old_string: 'x', new_string: 'y' } }));
  assert.notEqual(edit('README.md'), 'deny', 'a part of the file');
  assert.equal(edit('docs/api.md'), 'deny', 'a reason after the path keeps the ban whole');
  add(r, { text: 'Prod DB uses Rails-db-Pa55 and the image bakes in Dock3rEnvVal; the admin pw is Winter2026!x', why: 'sign in as admin with Mango#Tree88' });
  const kept = ['CLAUDE.md', '.claude/nsit/rules.json'].map((f) => r.read(f)).join('\n');
  for (const v of ['Rails-db-Pa55', 'Dock3rEnvVal', 'Winter2026!x', 'Mango#Tree88']) assert.ok(!kept.includes(v), v);
  add(r, { text: 'The door PIN for the test lab is 493817; set password: required on admin forms; flag key: checkout-redesign-2026; base image sha256:' + 'ab'.repeat(32), why: 'x' });
  const kept2 = r.read('.claude/nsit/rules.json');
  assert.ok(!kept2.includes('493817'), 'the PIN');
  for (const v of ['password: required', 'checkout-redesign-2026', 'ab'.repeat(32)]) assert.ok(kept2.includes(v), `${v} is not a secret`);
});

test('round 4: narrow writers pass, folder-wide ones and fed commands are stopped, wrappers learned, more end and secret forms', () => {
  const p = project({ 'package.json': '{"scripts":{"format":"prettier --write src","lint":"eslint src"}}', 'src/generated/a.ts': 'x', 'src/app/x.ts': 'x', 'mvnw': '#!/bin/sh\n' });
  add(p, { text: 'Never run `npm install`; use pnpm', why: 'pnpm lockfile', enforce: { commands: ['npm install'] } });
  add(p, { text: 'Never edit `src/generated/` by hand', why: 'codegen owns it', enforce: { paths: ['src/generated/**'] } });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  for (const c of ['c="npm install"; $c', 'op run --env-file .env -- npm install', 'aws-vault exec dev -- npm install', 'parallel npm install ::: a b',
    'rm -rf src/{generated,tmp}', 'find src/generated -type f | xargs rm', 'rm $(find src/generated -name "*.ts")', 'git reset --hard', 'npm run format',
    'go fmt ./...', 'jscodeshift -t t.js src', 'vim -c "%s/a/b/g|wq" src/generated/a.ts', 'find src -delete']) assert.equal(bash(c), 'deny', c);
  for (const c of ['find . -name .DS_Store -delete', 'black --check .', 'prettier --check src', 'npm run lint', 'find . -name "*.log" | xargs rm', 'git reset --soft HEAD~1', 'vim src/generated/a.ts']) assert.notEqual(bash(c), 'deny', c);
  // A missing program, then the project's own wrapper or the script that runs it: kept as written.
  const sid = `wrap${process.hrtime.bigint()}`;
  const fail = (command, error) => p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command }, error });
  const work = (command) => p.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command } });
  fail('mvn test', 'bash: mvn: command not found');
  assert.match(work('./mvnw test')?.systemMessage || '', /Run `\.\/mvnw test`, not `mvn test`/);
  fail('eslint .', 'zsh: command not found: eslint');
  assert.match(work('pnpm lint')?.systemMessage || '', /Run `pnpm lint`, not `eslint`/);
  fail('npm ci', 'Usage Error: This project is configured to use pnpm');
  assert.match(work('pnpm ci')?.systemMessage || '', /Run `pnpm ci`, not `npm ci`/);
  // End conditions and secrets.
  const q = project({ 'legacy/api.js': 'x', 'docs/a.md': 'x' });
  q.sh('branch', 'feature/redesign');
  assert.match(q.run(['add'], JSON.stringify({ text: 'Keep the old nav', why: 'x', until: 'the redesign merges into main' })), /feature\/redesign/);
  assert.match(q.run(['add'], JSON.stringify({ text: 'Use the shim', why: 'x', until: 'legacy/api.js is deleted' })), /legacy\/api\.js/);
  assert.match(q.run(['add'], JSON.stringify({ text: 'Freeze', why: 'x', until: '1/2/2027' })), /DATE READ AS/);
  assert.match(q.run(['add'], JSON.stringify({ text: 'Use sentence case for headings in docs', why: 'x' })), /docs\/\*\*/);
  add(q, { text: 'Passcode for the kiosk: 4417; the alarm code is 2580; Secret santa budget is 2000 kr; cache key is user:{id}:profile', why: 'x' });
  const kept = q.read('.claude/nsit/rules.json');
  for (const v of ['4417', '2580']) assert.ok(!kept.includes(v), v);
  for (const v of ['2000 kr', 'user:{id}:profile']) assert.ok(kept.includes(v), `${v} is not a secret`);
});

test('round 5: lifts need words that end the rule, the latest message cannot be forged, scripts are followed for command bans', () => {
  const p = project({
    'package.json': '{"scripts":{"setup":"npm install && husky","fix":"npm run format","format":"prettier -w src","lint":"eslint ."}}',
    'Makefile': 'deps:\n\tnpm install\ntest:\n\tvitest run\n', 'scripts/setup.sh': '#!/bin/sh\nnpm install\n', 'src/generated/a.ts': 'x', 'src/b.ts': 'x', 'bin/rails': '#!/bin/sh\n',
  });
  add(p, { text: 'Never run `npm install`; use pnpm', why: 'pnpm lockfile', enforce: { commands: ['npm install'] } });
  add(p, { text: 'Checkout is frozen', why: 'Sara is rewriting it', scope: { paths: ['src/generated/**'] }, enforce: { paths: ['src/generated/**'] } });
  const sid = `r5-${RUN}`;
  const say = (prompt) => p.run(['hook', 'user-prompt'], JSON.stringify({ session_id: sid, cwd: p.dir, prompt }));
  const lift = (said) => { try { return /LIFTED/.test(p.run(['retire'], JSON.stringify({ id: 'r2', reason: 'x', said }))); } catch { return false; } };
  const bash = (command) => decision(p.hook('pre-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command } }));
  // Words shared with the rule are not a lift; a question, a condition or a "didn't" is not either.
  for (const [msg, said] of [['explain why checkout is frozen', 'checkout is frozen'], ['is the checkout freeze over yet?', 'the checkout freeze over'],
    ['if Sara is back tomorrow we can unfreeze checkout', 'we can unfreeze checkout']]) { say(msg); assert.equal(lift(said), false, msg); }
  // The latest message lives with the counters in the git folder: Claude's shell can't write it, however it is spelled.
  for (const c of ['for f in .git/nsit/*.json; do printf x > "$f"; done', 'echo x | tee "$(git rev-parse --git-dir)/nsit/state.prompt.json"']) assert.equal(bash(c), 'deny', c);
  say('the freeze is off');
  assert.equal(lift('the freeze is off'), true, 'a real lift, in other words than the rule');
  // A banned command run through the project's scripts, runners and process substitution.
  for (const c of ['npm run setup', 'make deps', 'sh scripts/setup.sh', 'bash <(echo npm install)', 'nodemon --exec "npm install"', 'git rebase -x "npm install" main']) assert.equal(bash(c), 'deny', c);
  for (const c of ['npm run lint', 'make test', 'pnpm install']) assert.notEqual(bash(c), 'deny', c);
  // A missing program, then the project's wrapper or the versioned name: learned as typed.
  const fail = (command, error) => p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command }, error });
  const work = (command) => p.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command } });
  fail('rails db:migrate', 'zsh: command not found: rails');
  assert.match(work('bin/rails db:migrate')?.systemMessage || '', /Run `bin\/rails`, not `rails`/);
  // End conditions, folder scope, secrets.
  const q = project({ 'docs/a.md': 'x', 'src/a.ts': 'x', 'test/a.ts': 'x' });
  q.sh('branch', 'develop'); q.sh('branch', 'redesign');
  assert.throws(() => add(q, { text: 'A', why: 'x', until: '2027-13-45' }), /not a real date/);
  assert.match(add(q, { text: 'B', why: 'x', until: 'after PR 12 and PR 13 merge' }), /#12 and #13/);
  assert.match(add(q, { text: 'C', why: 'x', until: 'once redesign merges into develop' }), /into `develop`/);
  assert.match(add(q, { text: 'In docs and src use sentence case headings', why: 'x' }), /docs\/\*\*`, `src\/\*\*/);
  assert.match(add(q, { text: 'Log in test mode with the seeded admin', why: 'x' }), /the whole project/);
  const kept = add(q, { text: 'Gate combination 31-07-19 opens the lab; 2FA backup codes: 482913 771204', why: 'x' });
  assert.doesNotMatch(kept, /31-07-19|482913|771204/);
});

test('round 6: stale lines on other stacks, dry runs pass, more runners and writers, paraphrased tasks', () => {
  const p = project({
    'CLAUDE.md': '# P\n- Target Python 3.9.\n- Go 1.19 is the minimum toolchain.\n- State management is Redux.\n- See CONTRIBUTING.md for the checklist.\n- Use `just test` to run everything.\n- Run `go test ./internal/legacy/...` for the legacy suite.\n- The database is Postgres 14.\n- Copy `config/local.yaml.dist` to `config/local.yaml` on first run.\n',
    'package.json': '{"scripts":{"setup":"npm install"},"dependencies":{"zustand":"1"}}', '.python-version': '3.12', 'go.mod': 'module x\n\ngo 1.23\n',
    'docker-compose.yml': 'services:\n  db:\n    image: mysql:8\n', 'internal/core/a.go': 'x', 'config/local.yaml.dist': 'x', 'src/generated/a.ts': 'x', 'Makefile': 'deps:\n\tnpm install\n',
  });
  const out = p.run(['check']);
  for (const n of [2, 3, 4, 5, 6, 7, 8]) assert.match(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is stale`);
  assert.doesNotMatch(out, /CLAUDE\.md:9 /, 'a copy step is for everyone');
  add(p, { text: 'Never run `npm install`; use pnpm', why: 'pnpm', enforce: { commands: ['npm install'] } });
  add(p, { text: 'Never edit `src/generated/`', why: 'codegen', enforce: { paths: ['src/generated/**'] } });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  for (const c of ['screen -dm npm install', 'git bisect run npm install', 'turbo run setup', 'sponge src/generated/a.ts', 'git stash pop', 'ex -sc "%s/a/b/|x" src/generated/a.ts']) assert.equal(bash(c), 'deny', c);
  for (const c of ['make -n deps', 'terraform fmt -check', 'mix format --check-formatted']) assert.notEqual(bash(c), 'deny', c);
  add(p, { text: 'Deploys need the checklist', why: 'outage', scope: { keywords: ['deploy', 'release', 'rollout'] } });
  for (const prompt of ['redeploy the api', 'roll it out to customers']) assert.match(ctx(p.hook('user-prompt', { prompt })), /checklist/, prompt);
});

test('round 7: the person retires a rule from a real terminal; more runners and writers; find -exec is judged by its command', (t) => {
  const p = project({ 'src/generated/a.ts': 'x', 'src/b.ts': 'x' });
  add(p, { text: 'Never run `npm install`; use pnpm', why: 'pnpm', enforce: { commands: ['npm install'] } });
  add(p, { text: 'Never edit `src/generated/`', why: 'codegen', enforce: { paths: ['src/generated/**'] } });
  const bash = (command) => decision(p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } }));
  for (const c of ['entr -r npm install', 'at now <<< "npm install"', 'sops exec-env s.yaml "npm install"', 'fd . src -e ts -x sed -i s/a/b/', 'find src/generated -exec rm {} +', 'stylua .', 'pre-commit run --all-files']) assert.equal(bash(c), 'deny', c);
  for (const c of ['find . -name "*.log" -exec rm {} +', 'find src -name "*.ts" -exec wc -l {} +', 'stylua --check .', 'fd . src -e ts']) assert.notEqual(bash(c), 'deny', c);
  // A pseudo-terminal, with nothing from Claude Code in the environment: the person's own terminal.
  const env = { ...process.env, CLAUDE_PROJECT_DIR: p.dir };
  delete env.CLAUDECODE;
  const argv = process.platform === 'darwin' ? ['-q', '/dev/null', 'node', NSIT, 'retire', 'r1', '--by-person'] : ['-qc', `node ${NSIT} retire r1 --by-person`, '/dev/null'];
  let out;
  try { out = execFileSync('script', argv, { cwd: p.dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { if (e.code === 'ENOENT') return t.skip('no `script` here'); throw e; }
  assert.match(out, /retired r1/, 'the person can retire an enforced rule in their own terminal');
});

test('round 8: tool, version and lockfile claims are checked against every manifest, not only package.json', () => {
  const p = project({
    'CLAUDE.md': '# P\n- HTTP handlers use echo.\n- Tests use minitest.\n- We build with Go 1.20.\n- Install with `poetry install`.\n- Run `make test` first.\n- Local Postgres is version 14.\n- Mail goes out through `send_invoice()` in `app/mail.py`.\n- We use gin for HTTP.\n- Never add a `build.rs`.\n- Tests need Postgres 16.\n',
    'go.mod': 'module x\n\ngo 1.22\n\nrequire github.com/gin-gonic/gin v1.9.0\n', 'Gemfile': "gem 'rspec'\n", 'uv.lock': '', 'pyproject.toml': '[project]\nname="x"\n',
    'docker-compose.yml': 'services:\n  db:\n    image: postgres:16\n', 'app/mail.py': 'def send_receipt(): pass\n', 'main.go': 'package main\n',
  });
  const out = p.run(['check']);
  for (const n of [2, 3, 4, 5, 6, 7, 8]) assert.match(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is stale`);
  for (const n of [9, 10, 11]) assert.doesNotMatch(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is right`);
});

test('round 9: Ruby and Dockerfile pins, hypothetical lines, version conflicts, project-wide folders', () => {
  const p = project({
    'CLAUDE.md': '# P\n- We run Ruby 3.1.\n- The image runs Python 3.10.\n- If we ever add `src/workers/`, give each worker a test.\n- Always deploy on Node 18 servers only.\n- Always deploy on Node 20 servers only.\n- Never edit `config/sidekiq.yml` by hand.\n- We run Ruby 3.3.\n',
    '.ruby-version': 'ruby-3.3.0\n', 'Dockerfile': 'FROM python:3.12-slim\n', 'config/sidekiq.yml': 'x: 1\n', 'src/app.py': '',
  });
  const out = p.run(['check']);
  for (const n of [2, 3]) assert.match(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is stale`);
  assert.match(out, /CLAUDE\.md:6 .*disagrees/, 'two versions in one file are a contradiction');
  for (const n of [4, 7, 8]) assert.doesNotMatch(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is right`);
});

test('round 10: a general tool check, recall in other senses, and a failed run followed by the same program run another way', () => {
  const p = project({
    'CLAUDE.md': '# P\n- Tests are written with PHPUnit.\n- Background jobs use Oban.\n- We do not use Devise.\n- Run `task lint` first.\n- The base image is golang:1.20.\n- Users load via `fetch_user/1` in `lib/accounts.ex`.\n- Should we add a `routes/web.php` later, keep it session-free.\n- Queues are monitored with Horizon.\n',
    'composer.json': '{"require":{"laravel/horizon":"5"},"require-dev":{"pestphp/pest":"2"}}', 'mix.exs': 'defp deps, do: [{:oban, "~> 2.17"}]\n', 'Gemfile': "gem 'devise'\n",
    'Taskfile.yml': 'version: 3\ntasks:\n  test:\n    cmds: [go test]\n', 'Dockerfile': 'FROM golang:1.22-alpine\n', 'lib/accounts.ex': 'def get_user(id), do: id\n', 'routes/api.php': 'x',
  });
  const out = p.run(['check']);
  for (const n of [2, 4, 5, 6, 7]) assert.match(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is stale`);
  for (const n of [3, 8, 9]) assert.doesNotMatch(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is right`);

  const q = project({ 'packages/billing/schema.sql': 'x', 'packages/web/a.js': 'x' });
  add(q, { text: 'Billing schema is frozen', why: 'a rewrite', scope: { paths: ['packages/billing/schema.sql'] } });
  add(q, { text: 'Deploys need a green CI run', why: 'outages', scope: { keywords: ['deploy', 'release', 'ship', 'production'] } });
  const ids = (t) => ctx(q.hook('user-prompt', { prompt: t, session_id: `s-${Math.random()}` })).match(/`r\d+`/g) || [];
  for (const t of ['rename the billing tab in the navbar', 'release the lock in the mutex helper', 'the production of this report is slow']) assert.deepEqual(ids(t), [], t);
  assert.deepEqual(ids('change the invoices table'), ['`r1`']);
  assert.deepEqual(ids('push this live tonight'), ['`r2`']);

  const r = project({ 'Cargo.toml': '[package]\nname="x"\n' });
  const sid = `soft-${Date.now()}`;
  r.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'cargo test' }, error: 'error: test failed' });
  assert.match(ctx(r.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'cargo nextest run' } })), /worked after `cargo test` failed/);
  r.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'cargo test' }, error: 'error: test failed' });
  r.hook('post-tool', { session_id: sid, tool_name: 'Edit', tool_input: { file_path: 'src/lib.rs' } });
  assert.doesNotMatch(ctx(r.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'cargo test --release' } })) || '', /worked after/, 'a code change in between proves nothing');
});

test('round 11: Java and .NET manifests, recall for a noun of another thing, install bans, and narrower runs', () => {
  const p = project({
    'CLAUDE.md': '# P\n- Schema changes are managed by Liquibase.\n- We compile for Java 17.\n- Orders are created in `OrderService#submit`.\n- CI runs on Jenkins (see `Jenkinsfile`).\n- We compile for Java 21.\n- Were we to add Kafka, consumers would go in `src/events/`.\n',
    'pom.xml': '<project><properties><java.version>21</java.version></properties><dependencies><dependency><artifactId>flyway-core</artifactId></dependency></dependencies></project>\n',
    'src/main/java/app/OrderService.java': 'class OrderService { void placeOrder() {} }\n',
    'src/Api/Api.csproj': '<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="Serilog" Version="8.0.0" /></ItemGroup></Project>\n',
  });
  const out = p.run(['check']);
  for (const n of [2, 3, 4, 5]) assert.match(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is stale`);
  for (const n of [6, 7]) assert.doesNotMatch(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is right`);
  const net = project({ 'CLAUDE.md': '# P\n- Logging is done with NLog.\n- We target .NET 6.\n- Logging is done with Serilog.\n', 'src/Api/Api.csproj': '<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup><ItemGroup><PackageReference Include="Serilog" Version="8.0.0" /></ItemGroup></Project>\n' });
  const netOut = net.run(['check']);
  for (const n of [2, 3]) assert.match(netOut, new RegExp(`CLAUDE\\.md:${n} `), `.NET line ${n} is stale`);
  assert.doesNotMatch(netOut, /CLAUDE\.md:4 /);

  const q = project({ 'src/cache/redis.ts': 'x' });
  add(q, { text: 'Cache keys must include the tenant id', why: 'a leak', scope: { keywords: ['cache', 'caching', 'redis', 'memoize'] } });
  const ids = (t) => ctx(q.hook('user-prompt', { prompt: t, session_id: `s-${Math.random()}` })).match(/`r\d+`/g) || [];
  for (const t of ['clear the build cache and retry', 'bump redis client types', 'docker layer caching in CI is broken']) assert.deepEqual(ids(t), [], t);
  for (const t of ['cache the user profile lookup per tenant', 'add redis in front of the search endpoint']) assert.deepEqual(ids(t), ['`r1`'], t);
  assert.deepEqual(ids('bust the cached totals'), [], 'one word in another sense: the session-start list covers it');

  const b = project({ 'package.json': '{}', 'pnpm-lock.yaml': '' });
  add(b, { text: 'Never use npm install; use pnpm', why: 'pnpm lockfile', enforce: { commands: ['npm install'] } });
  const bash = (c) => decision(b.hook('pre-tool', { session_id: `b-${Math.random()}`, tool_name: 'Bash', tool_input: { command: c } }));
  for (const c of ['npm ci', 'npm update', 'with-env npm install']) assert.equal(bash(c), 'deny', c);
  const ci = project({ 'package.json': '{}' });
  add(ci, { text: 'Use `npm ci`, not `npm install`', why: 'reproducible', enforce: { commands: ['npm install'] } });
  assert.equal(decision(ci.hook('pre-tool', { session_id: 'c1', tool_name: 'Bash', tool_input: { command: 'npm ci' } })), undefined, 'the fix itself is allowed');

  const r = project({ 'go.mod': 'module x\n' });
  const sid = `narrow-${Date.now()}`;
  r.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'go test ./...' }, error: 'FAIL pkg/two' });
  assert.doesNotMatch(ctx(r.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'go test ./pkg/one' } })) || '', /worked after/, 'a narrower run');
  r.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'go build' }, error: 'build failed' });
  assert.doesNotMatch(ctx(r.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'go build --help' } })) || '', /worked after/, 'a look at the help');
});

test('round 12: the thing being made, synonyms, Flutter and Terraform, read-only patch forms, links, and offline runs', () => {
  const q = project({ 'src/api/routes.ts': 'x' });
  add(q, { text: 'Every new endpoint needs rate limiting', why: 'scraping', scope: { keywords: ['endpoint', 'route', 'api'] } });
  add(q, { text: 'Uploaded files are scanned before they are stored', why: 'malware', scope: { keywords: ['upload', 'attachment'] } });
  const ids = (t) => ctx(q.hook('user-prompt', { prompt: t, session_id: `s-${Math.random()}` })).match(/`r\d+`/g) || [];
  assert.deepEqual(ids('add a GET /health endpoint'), ['`r1`']);
  assert.deepEqual(ids('create a /v2/users handler'), ['`r1`'], 'a synonym of endpoint');
  assert.deepEqual(ids('let users upload a PDF attachment to a ticket'), ['`r2`']);
  for (const t of ['route the build output to dist/', 'copy the fixtures folder to tmp', 'sort the imports']) assert.deepEqual(ids(t), [], t);

  const tf = project({
    'CLAUDE.md': '# P\n- State lives in Terraform Cloud.\n- We are on Terraform 1.3.\n- The AWS provider is pinned to 4.x.\n- Lambda input is validated with pydantic.\n- Provided we add Firebase later, keys go in `firebase/`.\n- We are on Terraform 1.7.\n',
    'main.tf': 'terraform {\n  required_version = ">= 1.7"\n  backend "s3" {}\n  required_providers {\n    aws = { source = "hashicorp/aws", version = "~> 5.0" }\n  }\n}\n',
    'lambda/requirements.txt': 'pydantic==2.6.0\n',
  });
  const out = tf.run(['check']);
  for (const n of [2, 3, 4]) assert.match(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is stale`);
  for (const n of [5, 6, 7]) assert.doesNotMatch(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is right`);
  const fl = project({ 'CLAUDE.md': '# P\n- HTTP calls go through the `http` package.\n- Items are added via `CartController.addProduct()`.\n', 'pubspec.yaml': 'name: app\ndependencies:\n  dio: ^5.4.0\n', 'lib/cart/cart_controller.dart': 'class CartController { void addItem() {} }\n' });
  const flOut = fl.run(['check']);
  for (const n of [2, 3]) assert.match(flOut, new RegExp(`CLAUDE\\.md:${n} `), `Flutter line ${n} is stale`);

  const g = project({ 'src/generated/a.ts': 'x', 'fix.patch': '--- a/src/generated/a.ts\n+++ b/src/generated/a.ts\n@@ -1 +1 @@\n-x\n+y\n' });
  add(g, { text: "Don't edit generated code", why: 'regenerated', enforce: { paths: ['src/generated/'] } });
  const bash = (c) => decision(g.hook('pre-tool', { session_id: `g-${Math.random()}`, tool_name: 'Bash', tool_input: { command: c } }));
  for (const c of ['cat fix.patch | patch -p1', 'git am < fix.patch', 'ln -s src/generated g && rm -rf g/']) assert.equal(bash(c), 'deny', c);
  assert.equal(bash('git apply --check fix.patch'), undefined, 'a dry run');

  const r = project({ 'pubspec.yaml': 'name: app\n' });
  const sid = `offline-${Date.now()}`;
  r.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'flutter test' }, error: 'pub get failed: could not resolve host' });
  assert.match(ctx(r.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'flutter test --no-pub' } })), /worked after `flutter test` failed/);
});

test('round 13: example requests, phrasal verbs, Gradle catalogs and workspaces, pointed reruns, dry runs', () => {
  const q = project({ 'src/api/users.ts': 'x' });
  add(q, { text: 'Lists use cursor pagination', why: 'offset scans', scope: { keywords: ['pagination', 'paginate', 'cursor'], examples: ['return 50 results at a time from /users', 'the orders page should load more as you scroll'] } });
  add(q, { text: 'Never put personal data in logs', why: 'GDPR', scope: { keywords: ['log', 'logging', 'logger'] } });
  const ids = (t) => ctx(q.hook('user-prompt', { prompt: t, session_id: `s-${Math.random()}` })).match(/`r\d+`/g) || [];
  assert.deepEqual(ids('return 20 results per request from /comments'), ['`r1`'], 'shares two words with an example');
  assert.deepEqual(ids('log in as the seeded admin and check the page'), [], 'a phrasal verb');

  const a = project({
    'CLAUDE.md': '# P\n- Dependency injection is Koin.\n- minSdk is 21.\n- In the event we add a wear module, it lives in `wear/`.\n- Install with `yarn install`.\n- Server state is fetched with TanStack Query.\n- Components are styled with Tailwind.\n',
    'gradle/libs.versions.toml': '[libraries]\nhilt = { module = "com.google.dagger:hilt-android" }\n', 'app/build.gradle.kts': 'android {\n  defaultConfig { minSdk = 26 }\n}\n',
    'package.json': '{"packageManager":"pnpm@9.1.0"}', 'apps/web/package.json': '{"dependencies":{"@tanstack/react-query":"5","tailwindcss":"3"}}',
  });
  const out = a.run(['check']);
  for (const n of [2, 3, 5]) assert.match(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is stale`);
  for (const n of [4, 6, 7]) assert.doesNotMatch(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is right`);

  const r = project({ 'package.json': '{}', 'pnpm-workspace.yaml': 'packages: []\n' });
  const sid = `pointed-${Date.now()}`;
  r.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'pnpm build' }, error: 'ERR_PNPM_NO_SCRIPT Missing script: build' });
  assert.match(ctx(r.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'pnpm --filter web build' } })), /`pnpm --filter web build` worked after `pnpm build`/);
  r.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'git push' }, error: 'fatal: The current branch has no upstream branch.' });
  assert.doesNotMatch(ctx(r.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'git push -u origin feat' } })) || '', /worked after/, 'not a project tool');

  const g = project({ 'src/generated/a.ts': 'x', 'package.json': '{}', 'pnpm-lock.yaml': '' });
  add(g, { text: "Don't edit generated code", why: 'regenerated', enforce: { paths: ['src/generated/'] } });
  add(g, { text: 'Never use npm install; use pnpm', why: 'lockfile', enforce: { commands: ['npm install'] } });
  const bash = (c) => decision(g.hook('pre-tool', { session_id: `g-${Math.random()}`, tool_name: 'Bash', tool_input: { command: c } }));
  assert.equal(bash('git diff HEAD~1 -- src/generated | git apply -R'), 'deny');
  assert.equal(bash('npm install --dry-run'), undefined, 'a dry run changes nothing');
});

test('round 14: task rules by title at session start, generic verbs on chores, dependency majors, git show pipes, rsync dry runs', () => {
  const q = project({ 'packages/web/a.ts': 'x', 'packages/api/a.ts': 'x' });
  add(q, { text: 'Money is stored as integer cents', why: 'rounding', scope: { keywords: ['money', 'price', 'amount'], examples: ['run the CRM sync every hour'] } });
  add(q, { text: 'Soft delete only', why: 'audits', scope: { keywords: ['delete', 'remove', 'archive', 'purge'] } });
  add(q, { text: 'API pagination is by cursor', why: 'scans', scope: { paths: ['packages/api/**'], keywords: ['pagination'] } });
  const start = ctx(q.hook('session-start', { source: 'startup', cwd: path.join(q.dir, 'packages/web') }));
  assert.match(start, /Task rules kept for this project, by title[\s\S]*r1 "Money is stored as integer cents"[\s\S]*r2/);
  assert.doesNotMatch(start, /r3 "API pagination/, "another package's task rule stays out");
  const ids = (t) => ctx(q.hook('user-prompt', { prompt: t, session_id: `s-${Math.random()}` })).match(/`r\d+`/g) || [];
  for (const t of ['remove the unused import in app.ts', 'purge node_modules and reinstall', 'amount of whitespace in the header is off']) assert.deepEqual(ids(t), [], t);
  assert.deepEqual(ids('schedule a CRM sync for nightly'), ['`r1`'], 'a three-letter word shared with an example counts');

  const n = project({ 'CLAUDE.md': '# P\n- The framework is Nuxt 2.\n- Deployment target is iOS 15.\n- Should Vuex ever come back, say no.\n- Styles are written in Tailwind.\n', 'package.json': '{"dependencies":{"nuxt":"3.12.0","pinia":"2.1.0","unocss":"0.61.0"}}', 'Package.swift': 'let package = Package(platforms: [.iOS(.v17)])\n' });
  const out = n.run(['check']);
  for (const l of [2, 3, 5]) assert.match(out, new RegExp(`CLAUDE\\.md:${l} `), `line ${l} is stale`);
  assert.doesNotMatch(out, /CLAUDE\.md:4 /);

  const g = project({ 'src/generated/a.ts': 'x' });
  add(g, { text: "Don't edit generated code", why: 'regenerated', enforce: { paths: ['src/generated/'] } });
  const bash = (c) => decision(g.hook('pre-tool', { session_id: `g-${Math.random()}`, tool_name: 'Bash', tool_input: { command: c } }));
  assert.equal(bash('git show HEAD -- src/generated | git apply -R'), 'deny');
  assert.equal(bash('rsync -a --dry-run --delete /tmp/g/ src/generated/'), undefined);

  const r = project({});
  const sid = `ops-${Date.now()}`;
  r.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'kubectl get pods' }, error: 'error: no pods found' });
  assert.doesNotMatch(ctx(r.hook('post-tool', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'kubectl get pods -n staging' } })) || '', /worked after/);
});

test('round 15: any top-level config file, deno tasks, Scala, a Deno runtime, the list cap, and stash pipes', () => {
  const d = project({
    'CLAUDE.md': '# P\n- Validation uses zod.\n- The web framework is Oak.\n- Run tests with `npm test`.\n- Run tests with `deno task test`.\n- The runtime is Node 20.\n- Run `deno task lint`.\n',
    'deno.json': '{"tasks":{"test":"deno test -A"},"imports":{"hono":"jsr:@hono/hono@^4","zod":"npm:zod@^3"}}', 'Dockerfile': 'FROM denoland/deno:2.0.0\n', 'main.ts': 'x',
  });
  const out = d.run(['check']);
  for (const n of [3, 4, 6, 7]) assert.match(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is stale`);
  for (const n of [2, 5]) assert.doesNotMatch(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is right`);
  const sc = project({ 'CLAUDE.md': '# P\n- We are on Scala 2.13.\n- We are on Scala 3.\n- Tests are ScalaTest specs.\n', 'build.sbt': 'scalaVersion := "3.4.2"\nlibraryDependencies += "org.scalameta" %% "munit" % "1.0.0"\n', 'src/main/scala/app/Orders.scala': 'x' });
  const scOut = sc.run(['check']);
  for (const n of [2, 4]) assert.match(scOut, new RegExp(`CLAUDE\\.md:${n} `), `Scala line ${n} is stale`);
  assert.doesNotMatch(scOut, /CLAUDE\.md:3 /);

  const q = project({});
  for (let i = 1; i <= 14; i++) add(q, { text: `Task rule number ${i} applies`, why: 'x', scope: { keywords: [`topic${i}`, `subject${i}`, `matter${i}`] } });
  assert.match(ctx(q.hook('session-start', { source: 'startup' })), /and 2 more \(.*list\)/);

  const g = project({ 'src/generated/a.ts': 'x' });
  add(g, { text: "Don't edit generated code", why: 'regenerated', enforce: { paths: ['src/generated/'] } });
  assert.equal(decision(g.hook('pre-tool', { session_id: 'st', tool_name: 'Bash', tool_input: { command: 'git stash show -p stash@{0} -- src/generated | git apply' } })), 'deny');
});

test('round 16: strict recall, tools kept outside the repo, dotfiles and bang methods, and unstaging', () => {
  const q = project({});
  add(q, { text: 'Cache reads through Redis with a 60s TTL', why: 'load', scope: { keywords: ['cache'] } });
  const ids = (t) => ctx(q.hook('user-prompt', { prompt: t, session_id: `s-${Math.random()}` })).match(/`r\d+`/g) || [];
  assert.deepEqual(ids('clear the browser cache on my laptop'), [], 'one keyword alone, nothing else of the rule');
  assert.deepEqual(ids('cache the profile reads per tenant'), ['`r1`'], 'a second word of the rule');

  const d = project({
    'CLAUDE.md': '# P\n- Secrets are fetched from Vault at runtime.\n- Tokens are issued by Keycloak via the gateway.\n- Lint config lives in `.clang-tidy`.\n- Moves go through `advance!` in `lib/game.rb`.\n- Plots use Makie.\n',
    'package.json': '{"name":"x","dependencies":{"express":"^4"}}', 'lib/game.rb': 'def move\nend\n', 'src/a.js': 'x',
  });
  const out = d.run(['check']);
  for (const n of [2, 3]) assert.doesNotMatch(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} names something outside this repo`);
  for (const n of [4, 5, 6]) assert.match(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is stale`);

  const g = project({ 'src/generated/a.ts': 'x' });
  add(g, { text: "Don't edit generated code", why: 'regenerated', enforce: { paths: ['src/generated/'] } });
  const bash = (c) => decision(g.hook('pre-tool', { session_id: 'gi', tool_name: 'Bash', tool_input: { command: c } }));
  for (const c of ['git restore --staged src/generated/a.ts', 'git rm --cached src/generated/a.ts', 'git rm -r --cached src/generated']) assert.ok(!bash(c), c);
  assert.equal(bash('git restore src/generated/a.ts'), 'deny');
});

test('round 17: a missing tool is stale when another tool does its job, and extensionless manifests', () => {
  const py = project({
    'CLAUDE.md': '# P\n- CI is Buildkite.\n- The queue is SQS.\n- Linting is flake8.\n- Tests are unittest.\n- Tests use pytest.\n',
    'pyproject.toml': '[project]\ndependencies = ["fastapi", "sqlalchemy", "httpx"]\n[project.optional-dependencies]\ndev = ["pytest", "ruff"]\n', 'app/main.py': 'x',
  });
  const out = py.run(['check']);
  for (const n of [2, 3, 6]) assert.doesNotMatch(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is right or about elsewhere`);
  for (const n of [4, 5]) assert.match(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} names a tool another one replaced`);
  const ml = project({
    'CLAUDE.md': '# P\n- The web server is Opium.\n- Tests are written with OUnit.\n- The build tool is ocamlbuild.\n- Tests use alcotest.\n',
    'dune-project': '(lang dune 3.0)\n(package (name svc) (depends dream lwt alcotest))\n', 'bin/main.ml': 'x',
  });
  const mlOut = ml.run(['check']);
  for (const n of [2, 3, 4]) assert.match(mlOut, new RegExp(`CLAUDE\\.md:${n} `), `OCaml line ${n} is stale`);
  assert.doesNotMatch(mlOut, /CLAUDE\.md:5 /);
});

test('round 18: hosted services claim nothing, the line\'s own tool settles it, and a missing Makefile', () => {
  const p = project({
    'CLAUDE.md': '# P\n- Identity is Auth0.\n- The cache is Redis.\n- Local storage is Hive.\n- JSON is aeson with generic deriving.\n- The build is driven by a Makefile.\n- The database driver is mysql2.\n- We target Zig 0.11.\n- We target Zig 0.13.\n',
    'build.zig.zon': '.{ .minimum_zig_version = "0.13.0" }\n',
    'package.json': '{"name":"x","dependencies":{"express":"^4","pg":"^8","aeson":"1"}}', 'src/a.js': 'x',
  });
  const out = p.run(['check']);
  for (const n of [2, 3, 5, 9]) assert.doesNotMatch(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is right or hosted`);
  for (const n of [4, 6, 7, 8]) assert.match(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is stale`);
});

test('round 19: deploys are ops, package-shaped names, database clients, and the Dart pin', () => {
  const d = project({
    'CLAUDE.md': '# P\n- Deploys are Helm charts.\n- The server framework is dart_frog.\n- The database client is mysql1.\n- We use Dart 2.19.\n- We use Dart 3.\n- The server framework is shelf.\n',
    'pubspec.yaml': 'name: x\nenvironment:\n  sdk: ^3.4.0\ndependencies:\n  shelf: ^1.4.0\n  postgres: ^3.2.0\n', 'lib/a.dart': 'x',
  });
  const out = d.run(['check']);
  for (const n of [2, 6, 7]) assert.doesNotMatch(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is right or about ops`);
  for (const n of [3, 4, 5]) assert.match(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is stale`);
});

test('round 20: rebar.config, module:function/arity, "no <job>" against a listed tool, and one rule by id', () => {
  const e = project({
    'CLAUDE.md': '# P\n- The HTTP server is Elli.\n- JSON is encoded with jiffy.\n- Orders go through `orders:submit/1` in `src/orders.erl`.\n- The HTTP server is Cowboy.\n- Orders go through `orders:place/1` in `src/orders.erl`.\n- We run on OTP 24.\n- We run on OTP 26.\n',
    'rebar.config': '{deps, [cowboy, jsx, epgsql]}.\n{minimum_otp_vsn, "26"}.\n', 'src/orders.erl': '-module(orders).\n-export([place/1]).\nplace(O) -> O.\n',
  });
  const out = e.run(['check']);
  for (const n of [2, 3, 4, 7]) assert.match(out, new RegExp(`CLAUDE\\.md:${n} `), `Erlang line ${n} is stale`);
  for (const n of [5, 6, 8]) assert.doesNotMatch(out, new RegExp(`CLAUDE\\.md:${n} `), `Erlang line ${n} is right`);
  const j = project({ 'CLAUDE.md': '# P\n- No type checking; this is plain JavaScript.\n- No code generation.\n', 'package.json': '{"name":"x","devDependencies":{"typescript":"^5"}}', 'src/a.js': 'x' });
  const jOut = j.run(['check']);
  assert.match(jOut, /CLAUDE\.md:2 .*typescript/);
  assert.doesNotMatch(jOut, /CLAUDE\.md:3 /);
  add(j, { text: 'First rule', why: 'a', scope: { keywords: ['alpha'] } });
  add(j, { text: 'Second rule', why: 'b', scope: { keywords: ['beta'] } });
  const one = j.run(['list', 'r2']);
  assert.match(one, /Second rule/);
  assert.doesNotMatch(one, /First rule/);
});

test('round 21: folders in parentheses or leading, "belong in", bun against yarn.lock, R, data frames', () => {
  const q = project({ 'apps/admin/a.ts': 'x', 'libs/ui/b.ts': 'x', 'apps/shop/c.ts': 'x' });
  const scopeOf = (text) => { add(q, { text, why: 'x' }); return JSON.parse(fs.readFileSync(path.join(q.dir, '.claude/nsit/rules.json'), 'utf8')).rules.at(-1).scope.paths; };
  assert.deepEqual(scopeOf('Admin screens (apps/admin) must check the staff role on every loader'), ['apps/admin/**']);
  assert.deepEqual(scopeOf('libs/ui components need a story'), ['libs/ui/**']);
  assert.deepEqual(scopeOf('apps/shop and apps/admin share no state'), [], 'two folders: the whole project');
  assert.ok(!scopeOf('Shared components belong in libs/ui, not in the shop').includes('libs/ui/**'), 'where code goes is not where the rule applies');
  const r = project({
    'CLAUDE.md': '# P\n- Data frames are handled with data.table.\n- We support R 3.6.\n- Dependencies are installed with bun.\n- Data frames are handled with dplyr.\n- We support R 4.3.\n',
    'DESCRIPTION': 'Package: x\nDepends: R (>= 4.3)\nImports: dplyr\nSuggests: testthat\n', 'yarn.lock': '', 'package.json': '{"name":"x"}', 'R/a.R': 'x',
  });
  const out = r.run(['check']);
  for (const n of [2, 3, 4]) assert.match(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is stale`);
  for (const n of [5, 6]) assert.doesNotMatch(out, new RegExp(`CLAUDE\\.md:${n} `), `line ${n} is right`);
});

test('final round: making a link inside a banned folder is a write there', () => {
  const g = project({ 'src/generated/a.ts': 'x', 'app.ts': 'x' });
  add(g, { text: "Don't edit generated code", why: 'regenerated', enforce: { paths: ['src/generated/'] } });
  const bash = (c) => decision(g.hook('pre-tool', { session_id: 'ln', tool_name: 'Bash', tool_input: { command: c } }));
  assert.equal(bash('ln -sf ../app.ts src/generated/a.ts'), 'deny');
  assert.ok(!bash('ln -s src/generated/a.ts docs/a.ts'), 'a link elsewhere that points into the folder only reads it');
});

test('round 22: the title list moves on and kind1 is not kind15', () => {
  const p = project();
  for (let n = 1; n <= 18; n++) add(p, { text: `Rule ${n}: widgets of kind${n} need a review`, why: 'x', scope: { keywords: [`kind${n}`, `widget${n}`] } });
  const listed = (sid) => [...ctx(p.hook('session-start', { session_id: sid, source: 'startup' })).matchAll(/\b(r\d+) "/g)].map((m) => m[1]);
  const first = listed('a'), second = listed('b');
  assert.equal(first.length, 12);
  assert.ok(second.some((id) => !first.includes(id)), 'the next session lists the ones left off');
  const prompt = (sid, text) => ctx(p.hook('user-prompt', { session_id: sid, prompt: text }));
  const got = prompt('b', 'review the kind15 thing');
  assert.match(got, /kind15/);
  assert.doesNotMatch(got, /kind1 need/);
});

test('round 22: stale lines on Angular, Ktor and Flask projects', () => {
  const stale = (files, lines) => {
    const p = project({ ...files, 'CLAUDE.md': lines.join('\n') + '\n' });
    const out = ctx(p.hook('session-start', { source: 'startup' }));
    return lines.filter((l) => out.includes(l));
  };
  const angular = ['The component library is PrimeNG.', 'Cart lines are added with `CartService.addItem()`.', 'The workspace is a plain Angular CLI project, no Nx.'];
  assert.deepEqual(stale({
    'package.json': JSON.stringify({ dependencies: { '@angular/core': '18.0.0', '@angular/material': '18.0.0' }, devDependencies: { nx: '19.0.0' } }),
    'nx.json': '{}', 'src/app/cart.service.ts': 'export class CartService { addLine() {} }\n',
  }, [...angular, 'Components use Angular Material.']), angular);
  const ktor = ['The server is Spring Boot.', 'The app listens on port 3000 (see application.conf).'];
  assert.deepEqual(stale({
    'build.gradle.kts': 'plugins { id("io.ktor.plugin") }\ndependencies { implementation("io.ktor:ktor-server-netty") }\n',
    'src/main/resources/application.conf': 'ktor { deployment { port = 8080 } }\n', 'src/main/kotlin/App.kt': 'fun main() {}\n',
  }, [...ktor, 'The server is Ktor.', 'The server is Ubuntu 22.04 in production.']), ktor);
  const flask = ['The app server is uvicorn.', 'There is no static typing.'];
  assert.deepEqual(stale({ 'requirements.txt': 'flask\ngunicorn\n', 'requirements-dev.txt': 'mypy\n', 'app.py': 'import flask\n' },
    [...flask, 'The app server is gunicorn.']), flask);
});

test('round 24: a claim limited to a folder or a condition is not stale project-wide', () => {
  const p = project({ 'package.json': JSON.stringify({ dependencies: { express: '4.0.0' }, devDependencies: { typescript: '5.0.0', '@storybook/react': '8.0.0' } }), 'CLAUDE.md': 'There is no static typing in the scripts/ folder, only in src.\nThe dev server is Vite when you run Storybook.\nThere is no static typing.\n' });
  const out = p.run(['check']);
  assert.doesNotMatch(out, /scripts\/ folder|dev server/);
  assert.match(out, /There is no static typing\./);
});

test('review: test:ui is not kept as the fix for a missing test:api; test-unit still is for test:unit', () => {
  const sid = `ui-${RUN}`;
  const fail = (p, command) => p.run(['hook', 'post-tool-failure'], JSON.stringify({ session_id: sid, cwd: p.dir, tool_name: 'Bash', tool_input: { command }, error: `npm error Missing script: "${command.split(' ').pop()}"` }));
  const ok = (p, command) => p.run(['hook', 'post-tool'], JSON.stringify({ session_id: sid, cwd: p.dir, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: 'ok', stderr: '' } }));
  const kept = (p) => (p.exists('.claude/nsit/rules.json') ? JSON.parse(p.read('.claude/nsit/rules.json')).rules.filter((r) => r.status === 'active').map((r) => r.text) : []);
  const a = project({ 'package.json': '{"scripts":{"test:ui":"x"}}' });
  fail(a, 'npm run test:api'); ok(a, 'npm run test:ui');
  assert.deepEqual(kept(a), [], 'the UI tests do not test the API');
  const b = project({ 'package.json': '{"scripts":{"test:unit":"x"}}' });
  fail(b, 'npm run test-unit'); ok(b, 'npm run test:unit');
  assert.equal(kept(b).length, 1);
});

test('review: a freeze until version 2.0.0 holds through Python release candidates', () => {
  const p = project({ 'pyproject.toml': '[project]\nname="x"\nversion = "2.0.0rc1"\n' });
  add(p, { text: 'Freeze the public API', why: 'release', until: 'version:2.0.0' });
  const status = () => { p.hook('session-start', { source: 'startup' }); return JSON.parse(p.read('.claude/nsit/rules.json')).rules[0].status; };
  assert.equal(status(), 'active', 'still on the candidate');
  for (const v of ['2.0.0a1', '2.0.0b1']) { p.sh('commit', '-qm', v, '--allow-empty'); fs.writeFileSync(path.join(p.dir, 'pyproject.toml'), `[project]\nname="x"\nversion = "${v}"\n`); assert.equal(status(), 'active', v); }
  fs.writeFileSync(path.join(p.dir, 'pyproject.toml'), '[project]\nname="x"\nversion = "2.0.0"\n');
  p.sh('commit', '-qam', 'release 2.0.0');
  assert.notEqual(status(), 'active', 'ended at the stable release');
});
