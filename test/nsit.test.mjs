// Run: node --test test/
// Each test builds a throwaway git project and drives the plugin the way Claude Code does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
  const run = (args, input) => execFileSync('node', [NSIT, ...args], {
    cwd: dir, input, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir, CLAUDE_PLUGIN_ROOT: '' },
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
  assert.match(md, /\*From:\* Test Person, \d{4}-\d{2}-\d{2}, the person, reviewing the cart PR/);
  assert.match(md, /\*Applies:\* the whole project/);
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

test('job 6: a written never-rule is blocked; a conditional one is reminded, then blocked', () => {
  const p = project({ 'CLAUDE.md': '- Never run `npm install`, use `pnpm install`\n- Do not run `git push` without running the tests first\n', 'pnpm-lock.yaml': '' });
  const bash = (command) => p.hook('pre-tool', { tool_name: 'Bash', tool_input: { command } });
  assert.equal(decision(bash('cd web && npm i lodash')), 'deny');
  assert.equal(bash('pnpm install'), null);
  assert.match(ctx(bash('git push origin main')), /careful/);
  assert.equal(decision(bash('git push origin main')), 'deny');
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
  assert.equal(pre('/opt/plugins/x/bin/nsit list'), 'allow');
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

test('fails open on a broken store and keeps a copy', () => {
  const p = project();
  fs.mkdirSync(path.join(p.dir, '.claude/nsit'), { recursive: true });
  fs.writeFileSync(path.join(p.dir, '.claude/nsit/rules.json'), '{nope');
  assert.ok(p.hook('session-start', {}));
  assert.ok(fs.readdirSync(path.join(p.dir, '.claude/nsit')).some((f) => f.startsWith('rules.json.corrupt-')));
});

// ---------- extensions ----------

test('extension: a command failing in two sessions becomes a lesson by itself, with the fix that worked', () => {
  const p = project({ 'package.json': '{"scripts":{"dev":"vite"}}' });
  const fail = (sid) => p.hook('post-tool-failure', { session_id: sid, tool_name: 'Bash', tool_input: { command: 'cd web && npm start' }, error: 'npm error Missing script: "start"' });
  assert.match(ctx(fail(`s-a-${RUN}`)), /record it as a lesson/);
  p.hook('post-tool', { session_id: `s-a-${RUN}`, tool_name: 'Bash', tool_input: { command: 'npm run dev' } });
  const out = fail(`s-b-${RUN}`);
  assert.match(out.systemMessage, /learned from a repeated failure: Use `npm run dev` instead of `npm start`/);
  assert.match(p.run(['list']), /Use `npm run dev` instead of `npm start`\n\s+applies: when running `npm start`/);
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
