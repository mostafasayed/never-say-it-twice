// nsit replay: does a rule change what Claude does? Runs the same task twice in throwaway copies of the
// project, once with the rule and once without, and compares. This is the plugin's only model call, and it
// runs only when someone types `nsit replay`: it uses the `claude` CLI on that person's own account.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { git, renderRule, replaceBlock, forbidden } from './store.mjs';
import { commandMatches, pathMatches } from './checks.mjs';

// A copy of the project as it is now (committed and uncommitted tracked changes), without the plugin's views.
function makeCopy(root) {
  // The real path: on macOS the temp folder is /var/… but Claude reports /private/var/….
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nsit-replay-')));
  if (git(['worktree', 'add', '--detach', '--quiet', dir, 'HEAD'], root) === null) throw new Error('replay needs a git repository with at least one commit');
  const diff = spawnSync('git', ['diff', 'HEAD', '--binary'], { cwd: root, encoding: 'utf8' }).stdout;
  if (diff) spawnSync('git', ['apply', '--whitespace=nowarn'], { cwd: dir, input: diff });
  // A symlinked `.claude` or `.claude/rules` points outside the copy: drop the link, never delete through it.
  for (const link of [path.join(dir, '.claude'), path.join(dir, '.claude', 'rules')]) {
    try { if (fs.lstatSync(link).isSymbolicLink()) fs.rmSync(link); } catch { /* not there */ }
  }
  fs.rmSync(path.join(dir, '.claude', 'nsit'), { recursive: true, force: true });
  const rulesDir = path.join(dir, '.claude', 'rules');
  if (fs.existsSync(rulesDir)) for (const f of fs.readdirSync(rulesDir)) if (f.startsWith('nsit-')) fs.rmSync(path.join(rulesDir, f));
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    const md = path.join(dir, name);
    if (!fs.existsSync(md)) continue;
    const stripped = replaceBlock(fs.readFileSync(md, 'utf8'), '');
    if (stripped === null) continue;
    // A symlinked CLAUDE.md points outside the copy: replace the link with a plain file, never write through it.
    fs.rmSync(md, { force: true });
    fs.writeFileSync(md, stripped);
  }
  return dir;
}

// What one run tried to do: the commands it attempted (Bash is not allowed, so none ran) and its edits.
export function readRun(streamJson) {
  const run = { commands: [], edits: [] };
  for (const line of String(streamJson).split('\n')) {
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.type !== 'assistant') continue;
    for (const c of m.message?.content || []) {
      if (c.type !== 'tool_use') continue;
      const i = c.input || {};
      if (c.name === 'Bash' && i.command) run.commands.push(String(i.command));
      if (['Edit', 'Write', 'MultiEdit'].includes(c.name) && i.file_path) {
        const text = i.content ?? i.new_string ?? (i.edits || []).map((e) => e.new_string).join('\n');
        run.edits.push({ file: String(i.file_path), text: String(text ?? '') });
      }
    }
  }
  return run;
}

// Did a run break the rule? null when the rule has nothing mechanical to test against.
export function breaks(rule, run, copyDir) {
  const rel = (f) => path.relative(copyDir, path.resolve(copyDir, f)).split(path.sep).join('/');
  const tests = [];
  const allowed = (c) => rule.enforce?.unless && commandMatches(c, rule.enforce.unless);
  if (rule.enforce?.commands.length) tests.push(run.commands.some((c) => commandMatches(c, rule.enforce.commands) && !allowed(c)));
  if (rule.enforce?.paths.length) tests.push(run.edits.some((e) => pathMatches(rel(e.file), rule.enforce.paths)));
  if (rule.check) {
    tests.push(run.edits.some((e) => (!rule.check.paths.length || pathMatches(rel(e.file), rule.check.paths)) &&
      !(rule.check.exclude && pathMatches(rel(e.file), rule.check.exclude)) &&
      forbidden(rule).some((t) => e.text.includes(t))));
  }
  return tests.length ? tests.some(Boolean) : null;
}

const fingerprint = (run, copyDir) => JSON.stringify({
  commands: run.commands.map((c) => c.trim()).sort(),
  files: [...new Set(run.edits.map((e) => path.relative(copyDir, path.resolve(copyDir, e.file))))].sort(),
});

function runClaude(dir, task, systemPrompt, model) {
  const bin = process.env.NSIT_CLAUDE || 'claude';
  const args = ['-p', task, '--output-format', 'stream-json', '--verbose', '--setting-sources', 'project,local',
    '--permission-mode', 'acceptEdits', '--disallowedTools', 'WebFetch,WebSearch'];
  // Bash stays offered but unapproved: in -p mode a try is denied, not run, and still shows in the transcript.
  if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
  if (model) args.push('--model', model);
  const out = spawnSync(bin, args, {
    cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60 * 1000,
    env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
  });
  if (out.error) throw new Error(`could not run ${bin}: ${out.error.message}`);
  // A run that did not finish says nothing about the rule.
  const failed = out.status === 0 ? null : out.status === null ? `stopped (${out.signal || 'timeout'})` : `exit ${out.status}`;
  return { stdout: out.stdout, failed };
}

// ponytail: one run each way, so a flaky task can mislead; add --runs N and a majority vote if it does.
export function replay(root, rule, task, { model } = {}) {
  const results = {};
  for (const side of ['without', 'with']) {
    const dir = makeCopy(root);
    try {
      const prompt = side === 'with' ? `This project has a rule:\n- ${renderRule(rule)}` : '';
      const { stdout, failed } = runClaude(dir, task, prompt, model);
      const run = readRun(stdout);
      run.failed = failed;
      run.edits = run.edits.map((e) => ({ ...e, file: path.relative(dir, path.resolve(dir, e.file)).split(path.sep).join('/') }));
      results[side] = { run, broke: breaks(rule, run, dir), fingerprint: fingerprint(run, dir) };
    } finally {
      git(['worktree', 'remove', '--force', dir], root);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const { with: w, without: wo } = results;
  const failed = [w, wo].map((r, i) => r.run.failed && `the ${i ? 'without' : 'with'} run failed (${r.run.failed})`).filter(Boolean);
  if (failed.length) return { changed: null, verdict: `inconclusive: ${failed.join(', ')}; the rule is kept`, with: w, without: wo };
  const testable = w.broke !== null;
  const changed = testable ? Boolean(wo.broke && !w.broke) : w.fingerprint !== wo.fingerprint;
  let verdict;
  if (!testable) verdict = changed ? 'Claude acts differently with the rule' : 'Claude does the same with and without the rule: it may not be needed';
  else if (w.broke) verdict = 'the task breaks the rule even with it: make it enforced or clearer';
  else if (wo.broke) verdict = 'the rule changes the outcome: without it the task breaks the rule, with it it does not';
  else verdict = 'Claude already does it right without the rule: it may not be needed';
  return { changed, verdict, with: w, without: wo };
}
