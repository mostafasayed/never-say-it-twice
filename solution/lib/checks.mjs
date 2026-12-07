// Deterministic checks: does a rule's end condition hold, has an instruction gone stale,
// does a command or file path break a written rule.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WHOLE_PROJECT, TOOL_WORDS, today, git, defaultBranch, active, backticked, clauses, instructionFiles, isManagedFile, similarity, relation, projectWords, MARK_START, MARK_END, load } from './store.mjs';

// ---------- end conditions ----------

// x.y.z with an optional prerelease: 2.0.0-rc.1 comes before 2.0.0.
function semver(v) {
  const [core, pre] = String(v).trim().replace(/^v/, '').split('+')[0].split(/-(.*)/s);
  return { nums: core.split('.').map((n) => parseInt(n, 10) || 0), pre: pre || null };
}
export function versionAtLeast(have, want) {
  const a = semver(have);
  const b = semver(want);
  for (let i = 0; i < 3; i++) if ((a.nums[i] || 0) !== (b.nums[i] || 0)) return (a.nums[i] || 0) > (b.nums[i] || 0);
  if (!a.pre || !b.pre) return !a.pre; // a release is at least any prerelease of it; a prerelease is not the release
  return a.pre.localeCompare(b.pre, undefined, { numeric: true }) >= 0;
}

// The project's version: package.json, pyproject.toml, Cargo.toml, setup.cfg, or a VERSION file.
function packageVersion(root) {
  const read = (f) => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } };
  try { const v = JSON.parse(read('package.json') || '{}').version; if (v) return v; } catch { /* not JSON */ }
  for (const f of ['pyproject.toml', 'Cargo.toml', 'setup.cfg']) {
    const v = read(f).match(/^\s*version\s*[=:]\s*["']?(\d+\.\d+[\w.+-]*)/m)?.[1];
    if (v) return v;
  }
  return read('VERSION').trim().match(/^v?(\d+\.\d+[\w.+-]*)$/)?.[1] || null;
}
// `v2.0.0`, `2.0.0`, `release-2.0.0`, `api@2.0.0`: the version a tag names.
const tagVersion = (t) => t.match(/(?:^|[^\w.])v?(\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?)$/)?.[1] || null;

// Did the branch's work land on the default branch after the rule was made? A merge commit naming it,
// the branch (or its tip when the rule was made, if the branch was deleted since) now in the default
// branch, or a squash merge: the same changes applied in one commit.
function branchMerged(root, branch, opts = {}) {
  const base = opts.base || defaultBranch(root);
  if (!base) return false; // no branch to be merged into: never guess
  // The fetched copy too: a PR merged on the remote counts once fetched, though local main is behind (no network call).
  // Measured from where that copy was when the rule was made (it may have been ahead of local main then).
  const upstream = !opts.base && opts.upstreamAtCreation && git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`], root);
  // A tip already in either copy when the rule was made (a fresh branch) is not "merged" when local main catches up.
  const baselines = [opts.baseAtCreation, opts.upstreamAtCreation, opts.seenAt].filter(Boolean);
  return mergedInto(root, branch, base, { ...opts, baselines }) ||
    Boolean(upstream && mergedInto(root, branch, `origin/${base}`, { ...opts, baselines, baseAtCreation: opts.upstreamAtCreation }));
}

// A merge commit naming the branch ("Merge branch 'redesign'"), made since the rule: enough even with the branch deleted.
function namedMerge(root, branch, base, baseAtCreation) {
  const escaped = branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const range = baseAtCreation ? `${baseAtCreation}..${base}` : base;
  const merges = git(['log', range, '--merges', '--format=%s', '-n', '500'], root) || '';
  return merges.split('\n').some((s) => new RegExp(`(branch '|from [^ ]*/|from )${escaped}(?=['\\s]|$)`).test(s));
}

function mergedInto(root, branch, base, { baseAtCreation, tipAtCreation, lastTip, baselines = [] }) {
  if (namedMerge(root, branch, base, baseAtCreation)) return true;
  const tips = [branch, `origin/${branch}`].map((ref) => git(['rev-parse', '--verify', '--quiet', ref], root)).filter(Boolean);
  // Deleted after a merge: what it last pointed at (seen at an earlier check), or when the rule was made.
  if (!tips.length) tips.push(...[lastTip, tipAtCreation].filter(Boolean));
  const newSince = (sha) => baselines.every((b) => git(['merge-base', '--is-ancestor', sha, b], root) === null);
  for (const tip of tips) {
    if (git(['merge-base', '--is-ancestor', tip, base], root) !== null) {
      // Contained now. A branch already contained when the rule was made (fresh, no commits) is not "merged".
      if (newSince(tip)) return true;
      continue;
    }
    if (squashMerged(root, base, tip, baseAtCreation)) return true;
  }
  return false;
}

// `git cherry` marks a commit `-` when an equal change is already upstream. One commit with the
// branch's whole change, compared with the default branch since the rule was made.
function squashMerged(root, base, tip, baseAtCreation) {
  const fork = git(['merge-base', base, tip], root);
  if (!fork || fork === git(['rev-parse', tip], root)) return false;
  // Merging the branch would change nothing: its work is in the default branch already, however it got there
  // (squashed, rebased, cherry-picked, or squashed after main changed the lines next to it). Needs git 2.38+.
  const absorbed = (ref) => {
    const merged = (git(['merge-tree', '--write-tree', ref, tip], root) || '').split('\n')[0];
    return Boolean(merged) && merged === git(['rev-parse', `${ref}^{tree}`], root);
  };
  if (absorbed(base) && !(baseAtCreation && absorbed(baseAtCreation))) return true;
  // Rebased: every commit of the branch has an equal one upstream.
  const marks = (ref) => (git(['cherry', ref, tip], root) || '').split('\n').filter(Boolean);
  const allUpstream = (ref) => { const m = marks(ref); return m.length > 0 && m.every((l) => l.startsWith('-')); };
  if (allUpstream(base) && !(baseAtCreation && allUpstream(baseAtCreation))) return true;
  const tree = git(['rev-parse', `${tip}^{tree}`], root);
  if (!tree || git(['diff', '--quiet', fork, tip], root) !== null) return false; // no change to look for
  const whole = git(['commit-tree', tree, '-p', fork, '-m', 'nsit squash check'], root);
  if (!whole) return false;
  const upstreamHas = (ref) => (git(['cherry', ref, whole], root) || '').startsWith('-');
  return upstreamHas(base) && !(baseAtCreation && upstreamHas(baseAtCreation)); // there now, not when the rule was made
}

export function untilMet(root, until) {
  if (!until) return null;
  const v = until.value;
  switch (until.type) {
    case 'date': return today() >= v ? `the date ${v} has come` : null;
    case 'file-exists': return fs.existsSync(path.join(root, v)) ? `\`${v}\` now exists` : null;
    case 'file-missing': return fs.existsSync(path.join(root, v)) ? null : `\`${v}\` is gone`;
    case 'tag': {
      const tags = (git(['tag', '--list'], root) || '').split('\n');
      return tags.includes(v) || tags.includes(`v${v.replace(/^v/, '')}`) ? `tag \`${v}\` was created` : null;
    }
    case 'version': {
      const tags = (git(['tag', '--list'], root) || '').split('\n').filter(tagVersion);
      const have = packageVersion(root);
      if (have && versionAtLeast(have, v)) return `the version is now ${have}`;
      const tag = tags.find((t) => versionAtLeast(tagVersion(t), v));
      return tag ? `release tag \`${tag}\` exists` : null;
    }
    case 'branch-merged': {
      // Not seen yet: only a merge commit naming it counts (made, merged and deleted between two sessions).
      const base = until.base || defaultBranch(root);
      const named = () => (base && namedMerge(root, v, base, until.baseAtCreation)) ||
        (until.upstreamAtCreation && git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`], root) && namedMerge(root, v, `origin/${base}`, until.upstreamAtCreation));
      const merged = until.pending ? Boolean(named()) : branchMerged(root, v, until);
      return merged ? `branch \`${v}\` was merged` : null;
    }
    case 'pr-merged': {
      // "Merge pull request #123", "Add login (#123)", "!123" (GitLab): a commit on the default branch since the rule.
      const base = defaultBranch(root);
      const n = v.replace(/^#|^!/, '');
      const range = (ref, from) => (from ? `${from}..${ref}` : ref);
      const refs = [[base, until.baseAtCreation], ...(until.upstreamAtCreation ? [[`origin/${base}`, until.upstreamAtCreation]] : [])];
      const landed = base && refs.some(([ref, from]) => (git(['log', range(ref, from), '--format=%s', '-n', '1000'], root) || '')
        .split('\n').some((subject) => new RegExp(`(#|!)${n}(?!\\d)`).test(subject)));
      return landed ? `pull request #${n} was merged` : null;
    }
    default: return null; // "when Sara is back": checked by the person, not by git
  }
}

// ---------- staleness of instructions ----------

const FORBIDS = /\b(never|not|don'?t|do not|avoid|instead of|no longer)\b/i;
const LOCKFILES = { 'pnpm-lock.yaml': 'pnpm', 'yarn.lock': 'yarn', 'bun.lockb': 'bun', 'bun.lock': 'bun', 'package-lock.json': 'npm' };
const PM_BUILTINS = new Set(['install', 'i', 'add', 'remove', 'rm', 'uninstall', 'ci', 'exec', 'dlx', 'x', 'init', 'create', 'update', 'up', 'upgrade', 'link', 'publish', 'audit', 'outdated', 'why', 'list', 'ls', 'config', 'store', 'cache', 'version', 'pack', 'login', 'help', 'import', 'patch', 'rebuild', 'prune', 'dedupe', 'info', 'view', 'workspace', 'run', 'test', 't', 'start', 'restart', 'stop', 'npx']);

function packageManager(root) {
  const found = Object.entries(LOCKFILES).filter(([f]) => fs.existsSync(path.join(root, f))).map(([, pm]) => pm);
  return new Set(found).size === 1 ? found[0] : null;
}

function nearestPackageScripts(root, dir) {
  for (let d = dir; d.startsWith(root); d = path.dirname(d)) {
    try {
      return JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).scripts || {};
    } catch { /* keep walking */ }
    if (d === root) break;
  }
  return null;
}

function makeTargets(root) {
  try {
    const text = fs.readFileSync(path.join(root, 'Makefile'), 'utf8');
    return new Set([...text.matchAll(/^([A-Za-z0-9_.-]+)\s*:(?!=)/gm)].map((m) => m[1]));
  } catch {
    return null;
  }
}

const FILE_NAME = /^[\w.-]+\.(md|json|ya?ml|toml|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|css|scss|html|sh|sql|lock|env|txt|cfg|ini)$/;

// A backticked token that names a file or folder in this repo. Not `@scope/pkg`, `origin/main`,
// `owner/repo`, `~/x` or `/abs/x`: a slash alone doesn't make a path.
export function looksLikePath(t, root) {
  if (/\s/.test(t) || /^[a-z]+:\/\//i.test(t) || /^[-@~/]/.test(t) || /[*?{}<>$|]/.test(t)) return false;
  const clean = t.replace(/:\d+$/, '');
  if (FILE_NAME.test(path.basename(clean))) return true;
  if (!clean.includes('/')) return false;
  if (clean.startsWith('./') || clean.endsWith('/')) return true;
  return Boolean(root) && fs.existsSync(path.join(root, clean.split('/')[0]));
}

function trackedFiles(root) {
  const out = git(['ls-files'], root);
  if (!out) return [];
  const deleted = new Set((git(['ls-files', '--deleted'], root) || '').split('\n').filter(Boolean)); // removed, not staged yet
  return out.split('\n').filter((f) => !deleted.has(f));
}

// Ignored by git, as a file or as a folder (`dist/` in .gitignore only matches a folder, which may not exist yet).
const ignored = (root, rel) => [rel, `${rel.replace(/\/$/, '')}/x`].some((r) => git(['check-ignore', '-q', '--no-index', r], root) !== null);

// A token the line turns away from is meant to be missing: "use `npm run dev` instead of `npm start`",
// "`npm start` fails in this project". Its absence supports the line.
function rejected(line, token) {
  const at = line.indexOf(`\`${token}\``);
  if (at < 0) return false;
  const before = line.slice(Math.max(0, at - 30), at);
  const after = line.slice(at + token.length + 2, at + token.length + 40);
  return /\b(instead of|rather than|not|never|don'?t|avoid|no)\s+((run|use|call)(ning)?\s+)?$/i.test(before) ||
    /^\s*(fails|doesn'?t (work|exist)|does not (work|exist)|is gone|no longer|was removed)/i.test(after);
}

// Package folders a line names, backticked or not (`apps/web`): their scripts count too.
function packageDirsNamed(root, line) {
  return [...new Set([...backticked(line), ...(line.match(/[\w.-]+\/[\w./-]*/g) || [])].map((t) => t.replace(/\/+$/, '')))]
    .filter((t) => !t.startsWith('.') && fs.existsSync(path.join(root, t, 'package.json')));
}

const MANIFEST_OF = { cargo: /^Cargo\.toml$/, go: /^go\.mod$/, poetry: /^pyproject\.toml$/, bundle: /^Gemfile$/, composer: /^composer\.json$/, mvn: /^pom\.xml$/, gradle: /^build\.gradle(\.kts)?$/ };
const CODE_FILE = /\.(m?[jt]sx?|cjs|py|rb|go|rs|java|kt|php|cs|swift|dart|vue|svelte)$/;
function composeServices(root) {
  const file = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'].find((f) => fs.existsSync(path.join(root, f)));
  if (!file) return null;
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  const block = text.match(/^services:[ \t]*\n((?:[ \t]+.*\n?|\s*\n)*)/m)?.[1] || '';
  const indent = block.match(/^([ \t]+)\S/m)?.[1];
  const names = indent ? [...block.matchAll(new RegExp(`^${indent}([\\w.-]+):`, 'gm'))].map((m) => m[1]) : [];
  return names.length ? names : null;
}
// Local and fetched branch names; null when a remote is set up but nothing was fetched (its branches are unknown).
function branchList(root) {
  const out = git(['branch', '-a', '--format=%(refname:short)'], root);
  if (out === null) return null;
  const names = out.split('\n').filter(Boolean).map((b) => b.replace(/^origin\//, '')).filter((b) => b !== 'HEAD' && b !== 'origin');
  if (git(['remote'], root) && !out.includes('origin/')) return null;
  return names.length ? new Set(names) : null;
}

// Plain-text claims a line makes about the setup: "Requires Node 16" when .nvmrc says 22, "We use Jest" when
// package.json has vitest and no jest.
const ALTERNATIVES = [['jest', 'vitest', 'mocha', 'ava', 'jasmine'], ['webpack', 'vite', 'rollup', 'parcel', 'esbuild', 'rspack'], ['eslint', 'biome', 'oxlint'], ['prettier', 'biome', 'dprint'], ['moment', 'dayjs', 'date-fns', 'luxon'], ['express', 'fastify', 'koa', 'hono']];
export function lineStale(root, line, ctx) {
  const node = line.match(/\bnode(?:\.js)?\s*(?:v|version\s*)?(\d{1,2})(?:\.\d+)*(?!\d|\.\d|\s*\+)/i);
  const pinned = node && nodePin(root);
  if (pinned && pinned !== node[1] && !/\b(at least|or (newer|later|above)|>=?)\b/i.test(line)) return `the project pins Node ${pinned}, not ${node[1]}`;
  // "Tests live in src/tests/unit": a path written without backticks, in a folder that exists, that is gone.
  for (const m of line.replace(/`[^`]*`/g, ' ').matchAll(/(?:^|[\s(])((?:[\w-]+\/)+[\w.-]+)\/?(?=[\s).,;:]|$)/g)) {
    const p = m[1];
    if (/^https?$|\.\.|[*?{}<>]/.test(p) || /\b(writ(es|ten)|generat\w*|outputs?|creat(e|es|ed)|will be|e\.g\.|for example)\b/i.test(line)) continue;
    const top = path.join(root, p.split('/')[0]);
    if (fs.existsSync(top) && fs.statSync(top).isDirectory() && !fs.existsSync(path.join(root, p)) && !ignored(root, p)) return `\`${p}\` no longer exists`;
  }
  if (ctx.deps?.size && !FORBIDS.test(line)) {
    for (const group of ALTERNATIVES) {
      const named = group.find((t) => new RegExp(`\\b${t}\\b`, 'i').test(line));
      const used = group.filter((t) => ctx.deps.has(t));
      if (named && !ctx.deps.has(named) && used.length && !used.some((t) => new RegExp(`\\b${t}\\b`, 'i').test(line))) return `package.json has ${used.join(', ')}, not ${named}`;
    }
  }
  return null;
}
function nodePin(root) {
  const read = (f) => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } };
  const v = read('.nvmrc').trim() || read('.node-version').trim() || (read('.tool-versions').match(/^nodejs\s+(\S+)/m) || [])[1] || '';
  return v.replace(/^v/, '').match(/^(\d+)/)?.[1] || null;
}

// Check one backticked token; return a reason it is stale, or null.
export function staleReason(root, token, fileDir, ctx) {
  const run = token.match(/^(npm run|npm|pnpm run|pnpm|yarn run|yarn|bun run|bun)\s+([\w:.-]+)/);
  if (run) {
    const pm = run[1].split(' ')[0];
    const script = run[2];
    if (script.startsWith('-')) return null; // `pnpm --filter web dev`, `npm --prefix x run y`: not a script name
    // "Never run `npm install`" in a pnpm repo is right, not stale.
    if (ctx.pm && pm !== ctx.pm && pm !== 'bun' && !ctx.lineMentions(ctx.pm) && !FORBIDS.test(ctx.line || '')) return `the repo uses ${ctx.pm} (lockfile), not ${pm}`;
    const viaRun = run[1].endsWith('run');
    if (pm === 'bun' && !viaRun) return null; // `bun test` is bun's own runner
    if (!viaRun && PM_BUILTINS.has(script) && !['test', 't', 'start'].includes(script)) return null;
    // `pnpm vitest run`, `yarn tsc`: a bare pnpm/yarn word can be a package's binary, not a script.
    if (!viaRun && pm !== 'npm' && (ctx.deps?.has(script) || TOOL_WORDS.has(script) || fs.existsSync(path.join(root, 'node_modules', '.bin', script)))) return null;
    const name = script === 't' ? 'test' : script;
    // The script may live in a package the line names ("run `pnpm dev` in `apps/web`").
    const has = (dir) => { const scripts = nearestPackageScripts(root, dir); return !scripts || name in scripts; };
    if (!has(fileDir) && !(ctx.dirs || []).some((d) => has(path.join(root, d)))) return `there is no \`${name}\` script in package.json`;
    return null;
  }
  const make = token.match(/^make\s+([\w.-]+)/);
  if (make && ctx.targets && !ctx.targets.has(make[1])) return `there is no \`${make[1]}\` target in the Makefile`;
  const words = token.split(/\s+/);
  // `cargo xtask ci` in a repo with no Cargo.toml: the tool has nothing to work on.
  const manifest = MANIFEST_OF[words[0]];
  if (manifest && words.length > 1 && ctx.files && !ctx.files.some((f) => manifest.test(path.basename(f)))) return `there is no ${manifest.source.replace(/\\|\^|\$/g, '').split('|')[0]} in the repo for \`${words[0]}\``;
  // `docker compose up api` when the compose file has no `api` service.
  const compose = token.match(/^docker[ -]compose\s+(?:up|run|start|restart|logs|exec|build)\s+(?:-\S+\s+)*([\w.-]+)/);
  const services = compose && composeServices(root);
  if (services && !services.includes(compose[1])) return `the compose file has no \`${compose[1]}\` service (it has ${services.map((x) => `\`${x}\``).join(', ')})`;
  // A path given to a command (`pytest tests/integration`) that is gone.
  if (words.length > 1 && !/^(git|cd|echo|grep|rg|find|ls|curl|wget|ssh|scp|docker|kubectl)$/.test(words[0])) {
    for (const arg of words.slice(1).filter((w) => !w.startsWith('-') && w.includes('/') && !/\.\.\.|[*?{}$<>]/.test(w))) {
      const clean = arg.replace(/^\.\//, '').replace(/\/$/, '').replace(/:\d+$/, '');
      if (looksLikePath(clean, root) && fs.existsSync(path.join(root, clean.split('/')[0])) && !fs.existsSync(path.join(root, clean)) && !fs.existsSync(path.join(fileDir, clean)) && !ignored(root, clean)) {
        return `\`${clean}\` (in \`${token}\`) no longer exists`;
      }
    }
  }
  // "Open PRs against the `develop` branch" when there is no such branch.
  if (/^[\w./-]+$/.test(token) && !token.includes('.') && /\bbranch\b|\bPRs?\s+(against|into|to|off)\b|\bmerge (in)?to\b|\brebase on(to)?\b/i.test(ctx.line || '')) {
    const branches = branchList(root);
    // `origin/main` is a remote's copy: checked only where that remote has been fetched.
    const remote = token.match(/^(origin|upstream)\//);
    if (branches && !(remote && !git(['remote'], root)) && !branches.has(token.replace(/^(origin|upstream)\//, '')) && !looksLikePath(token, root)) return `there is no \`${token}\` branch (the branches are ${[...branches].slice(0, 5).map((b) => `\`${b}\``).join(', ')})`;
  }
  // `formatMoney()` that no code defines or calls any more.
  const fn = token.match(/^([A-Za-z_$][\w$]*)\(\)$/);
  if (fn && fn[1].length >= 4 && ctx.files?.some((f) => CODE_FILE.test(f)) && git(['grep', '-q', '-w', '-F', fn[1], '--', '.', ':!*.md', ':!*.mdc', ':!.claude'], root) === null) {
    return `\`${fn[1]}\` isn't in the code any more`;
  }
  if (looksLikePath(token, root)) {
    // `migrations/NNNN_name.sql` is a pattern to follow, and "reports are written to `report.json`" names an output.
    if (/(^|[\/_.-])(N{3,}|X{3,}|YYYY|<[^>]*>|\{[^}]*\})(?=[\/_.-]|$)|(^|[\/_-])(name|example|your[\w-]*)\.\w+$/.test(token)) return null;
    if (/\b(writ(es|ten|ing)|generat\w*|outputs?|creat(e|es|ed)|produc\w*|emit\w*|saved?|will be|placeholder|e\.g\.|for example|such as)\b/i.test(ctx.line || '')) return null;
    const clean = token.replace(/^\.\//, '').replace(/\/$/, '').replace(/:\d+$/, '');
    if (fs.existsSync(path.join(fileDir, clean)) || fs.existsSync(path.join(root, clean))) return null;
    if (ignored(root, clean)) return null; // `dist/`, `.env`: made by a build or kept out of git, not gone
    const base = path.basename(clean);
    const moved = ctx.files.filter((f) => path.basename(f) === base).slice(0, 3);
    if (!clean.includes('/') && moved.length) return null; // a bare `tsconfig.json` means the one in its folder
    return `\`${clean}\` no longer exists${moved.length ? ` (moved to ${moved.map((m) => `\`${m}\``).join(' or ')}?)` : ''}`;
  }
  return null;
}

// The one folder all these paths sit in, if it is specific enough to own a rule.
// `src/` or `lib/` alone is the whole app; `web/` or `src/billing/` is a part of it.
const WHOLE_APP_DIRS = new Set(['src', 'lib', 'app', 'apps', 'packages', 'test', 'tests', 'docs', 'scripts', 'source']);
function sharedFolder(paths) {
  const dirs = paths.map((p) => p.replace(/^\.\//, '').replace(/\/$/, '/x')).filter((p) => p.includes('/')).map((p) => p.split('/').slice(0, -1));
  if (!dirs.length || dirs.length !== paths.length) return null;
  const common = [];
  for (let i = 0; dirs.every((d) => d[i] !== undefined && d[i] === dirs[0][i]); i++) common.push(dirs[0][i]);
  if (!common.length || (common.length === 1 && WHOLE_APP_DIRS.has(common[0]))) return null;
  return common.join('/');
}

const ROOT_FILES = new Set(['CLAUDE.md', 'AGENTS.md', '.claude/CLAUDE.md']);
const SAYS_GONE = /\b(removed|deleted|no longer|dropped|gone|deprecated|retired|formerly|previously|used to)\b/i;
const MAX_INSTRUCTION_LINES = 200; // Claude Code's memory docs suggest staying under about 200 lines

// Hand-written instruction lines that point at things the code no longer has.
export function scanInstructions(root) {
  const findings = [];
  const ctx = { pm: packageManager(root), targets: makeTargets(root), files: trackedFiles(root), deps: projectWords(root) };
  const seen = [];
  for (const file of instructionFiles(root).filter((f) => !isManagedFile(f))) {
    const lines = fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n').split('\n');
    const fileDir = path.dirname(path.join(root, file));
    const onlyPaths = frontPaths(lines.join('\n').match(/^---\n([\s\S]*?)\n---/)?.[1]);
    let inBlock = false;
    let inFence = false;
    lines.forEach((line, i) => {
      if (line.includes(MARK_START)) inBlock = true;
      if (line.includes(MARK_END)) { inBlock = false; return; }
      if (/^\s*```/.test(line)) inFence = !inFence;
      if (inBlock || inFence || !line.trim()) return;
      const where = `${file}:${i + 1}`;
      // Package folders the line names, backticked or not (`apps/web`): their scripts count too.
      const lineCtx = { ...ctx, line, dirs: packageDirsNamed(root, line), lineMentions: (pm) => new RegExp(`\\b${pm}\\b`).test(line) };
      // "`e2e/` was removed in phase 9": the line already says the path is gone.
      const saysGone = SAYS_GONE.test(line);
      for (const token of saysGone ? [] : backticked(line).filter((t) => !rejected(line, t))) {
        const reason = staleReason(root, token, fileDir, lineCtx);
        if (reason) { findings.push({ kind: 'stale', where, text: line.trim(), detail: reason }); break; }
      }
      // A plain-text package manager mention that contradicts the lockfile.
      if (ctx.pm && !findings.some((f) => f.where === where)) {
        const other = line.match(/\b(npm (?:install|ci|run|test)|yarn (?:install|add|run)|pnpm (?:install|add|run))\b/);
        if (other && !other[1].startsWith(ctx.pm) && !lineCtx.lineMentions(ctx.pm) && !/\b(not|never|don'?t|instead)\b/i.test(line)) {
          findings.push({ kind: 'stale', where, text: line.trim(), detail: `the repo uses ${ctx.pm} (lockfile), not ${other[1].split(' ')[0]}` });
        }
      }
      if (!saysGone && !findings.some((f) => f.where === where)) {
        const claim = lineStale(root, line, ctx);
        if (claim) findings.push({ kind: 'stale', where, text: line.trim(), detail: claim });
      }
      if (findings.some((f) => f.where === where)) return; // one finding per line is enough
      // A root rule about one folder only: it belongs next to that folder. Not a table row or heading:
      // a map of the folders is about the whole project.
      if (ROOT_FILES.has(file) && !/^\s*[|#]/.test(line)) {
        const dir = sharedFolder(backticked(line).filter((t) => looksLikePath(t, root)));
        if (dir) {
          if (fs.existsSync(path.join(root, dir)) && fs.statSync(path.join(root, dir)).isDirectory()) {
            findings.push({ kind: 'misplaced', where, text: line.trim(), detail: `it is only about \`${dir}/\`: scope it to \`${dir}/**\` instead of the whole project` });
          }
        }
      }
      // The same instruction twice, or two that disagree ("Use pnpm" and "Use npm for installs").
      const words = line.trim();
      if (/^\s*[|#]/.test(line)) return;
      // Only lines that govern the same place: `packages/web/CLAUDE.md` and `packages/api/CLAUDE.md` may say the same thing,
      // each for its own package; the root file and a package file both apply in that package.
      // A `.claude/rules` file with `paths:` governs that folder only (`packages/api/**` -> packages/api).
      const folder = ruleDir(file) || (file.startsWith('.claude/rules/') ? (onlyPaths[0] || '').split(/[*?{[]/)[0].replace(/\/+$/, '') : '');
      const overlaps = (s) => !s.folder || !folder || s.folder === folder || folder.startsWith(`${s.folder}/`) || s.folder.startsWith(`${folder}/`);
      const near = seen.filter(overlaps);
      // "…must commit…" and "…must not commit…" are worded alike but disagree: a contradiction, not a duplicate.
      const negated = (t) => /\b(not|never|don'?t|do not|no)\b/i.test(t);
      const alike = words.split(/\s+/).length >= 4 && near.find((s) => s.text === words || similarity(s.text, words) >= 0.85);
      const dup = alike && negated(alike.text) === negated(words) && alike;
      const rel = !dup && (alike ? { s: alike, r: { kind: 'contradicts', token: 'not' } } : near.map((s) => ({ s, r: relation(words, s.text, ctx.deps) })).find((x) => x.r));
      if (dup) findings.push({ kind: 'duplicate', where, text: words, detail: `says the same as ${dup.where}` });
      else if (rel?.r.kind === 'contradicts') findings.push({ kind: 'contradiction', where, text: words, detail: `disagrees with ${rel.s.where} ("${rel.s.text}") on ${rel.r.token}: ask the person which holds and keep only that one` });
      else if (rel?.r.kind === 'duplicates') findings.push({ kind: 'duplicate', where, text: words, detail: `says the same as ${rel.s.where} ("${rel.s.text}"): keep one` });
      seen.push({ text: words, where, folder });
    });
    // Claude Code reads these files whole every session: long ones bury the rules that matter.
    const written = lines.filter((l) => l.trim()).length;
    if (written > MAX_INSTRUCTION_LINES) {
      findings.unshift({ kind: 'long', where: file, text: `${written} lines`, detail: `over ${MAX_INSTRUCTION_LINES}: move folder-only rules into \`.claude/rules/\` with paths, and drop lines Claude would follow anyway` });
    }
  }
  return findings;
}

function projectFiles(root) {
  const out = git(['ls-files', '--cached', '--others', '--exclude-standard'], root);
  if (!out) return null;
  // A file renamed or deleted but not staged yet is still in the index: it is gone all the same.
  const deleted = new Set((git(['ls-files', '--deleted'], root) || '').split('\n').filter(Boolean));
  return out.split('\n').filter((f) => f && !deleted.has(f));
}

// A rule's paths (scope, enforce, check) that match no file any more: the folder moved
// (`git mv src/pages/checkout src/features/checkout`). Says where a folder of that name is now.
function scopeGone(root, rule, files) {
  if (!files) return null;
  const globs = rule.seenPaths || [...rule.scope.paths, ...(rule.enforce?.paths || []), ...(rule.check?.paths || [])];
  for (const g of new Set(globs)) {
    // The folder still being there only counts for a glob that names a folder (`src/x/**`), not files in it (`src/**/*.js`).
    const namesFolder = !/[*?]/.test(g) || /\/\*\*$|\/$/.test(g);
    if (files.some((f) => pathMatches(f, [g])) || (namesFolder && fs.existsSync(path.join(root, g.replace(/[*?].*$/, '') || '.')))) continue;
    if (ignored(root, g.replace(/[*?].*$/, '').replace(/\/$/, '') || g)) continue;
    const literal = g.split('/').filter((p) => p && !/[*?]/.test(p));
    const name = literal[literal.length - 1];
    const dirs = name ? [...new Set(files.map((f) => f.split('/')).flatMap((parts) => parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'))).filter((d) => d.endsWith(`/${name}`) || d === name))].slice(0, 2) : [];
    return `\`${g}\` matches no file${dirs.length ? ` (moved to ${dirs.map((d) => `\`${d}/\``).join(' or ')}?)` : ''}`;
  }
  return null;
}

// Rules in the store whose anchors (backticked paths, scripts, the paths they apply to) no longer exist.
export function staleRules(root, store) {
  const ctx = { pm: packageManager(root), targets: makeTargets(root), files: trackedFiles(root), allFiles: projectFiles(root), deps: projectWords(root), lineMentions: () => true };
  const out = [];
  for (const r of active(store)) {
    let reason = null;
    for (const token of backticked(r.text).filter((t) => !rejected(r.text, t))) {
      // A folder rule's scripts are its package's (`packages/web/**` -> packages/web/package.json).
      const dir = path.join(root, (r.scope.paths[0] || '').split(/[*?{[]/)[0]);
      reason = staleReason(root, token, dir, { ...ctx, line: r.text, dirs: packageDirsNamed(root, r.text), lineMentions: (pm) => r.text.includes(pm) });
      if (reason) break;
    }
    reason ||= lineStale(root, r.text, ctx) || scopeGone(root, r, ctx.allFiles);
    if (reason !== (r.stale || null)) out.push({ rule: r, reason });
  }
  return out;
}

// ---------- matching commands and paths ----------

export { globToRegExp, pathMatches } from './store.mjs';
import { pathMatches } from './store.mjs';

const ALIASES = [
  [/^npm i(\s|$)/, 'npm install$1'],
  [/^npm (add|isntall)(\s|$)/, 'npm install$2'],
  [/^npm t(\s|$)/, 'npm test$1'],
  [/^git (?:-[Cc] \S+ )+/, 'git '], // `git -C . push` and `git -c x=y push` are `git push`
  [/^(npm|pnpm|yarn) (?:--prefix|--dir|-C|--cwd)(?: |=)\S+ /, '$1 '], // `npm --prefix web install` (or `--prefix=web`) is `npm install`
];

// Programs that run the command after them: `env npm install`, `timeout 60 npm install`, `nohup npm i &`.
const WRAPPERS = [
  /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, // env prefixes
  /^(?:sudo|command|exec|time|nohup|builtin|corepack)\s+(?:-\S+\s+)*/,
  /^env\s+(?:-\S+\s+|[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*/,
  /^nice\s+(?:-n\s*-?\d+\s+|-\d+\s+)?/,
  /^timeout\s+(?:-\S+\s+)*\d+[smhd]?\s+/,
  /^xargs\s+(?:-[0IJLnPs]\s*\S+\s+|-\S+\s+)*/,
  /^(?:if|then|else|elif|do|while|until|!)\s+/, // `if true; then npm install; fi`
  /^\\(?=\w)/, // `\npm` skips aliases, not the program
];

export function normalizeCommand(cmd) {
  let c = cmd.trim().replace(/\s+/g, ' ');
  for (let before = ''; before !== c;) { before = c; for (const re of WRAPPERS) c = c.replace(re, ''); }
  c = c.replace(/^(?:npx|bunx|pnpm (?:exec|dlx)|yarn dlx)\s+(?:--?\S+\s+)*/, ''); // runners: `npx prisma` -> `prisma`
  c = c.replace(/^\S*\/(?=[\w.-]+(\s|$))/, ''); // /usr/bin/npm -> npm
  c = c.replace(/^python[\d.]*\s+-m\s+(?=pip\d*(\s|$))/, ''); // `python3 -m pip` is pip
  c = c.replace(/^(pip|python)[\d.]+(?=\s|$)/, '$1'); // pip3 is pip
  for (const [re, to] of ALIASES) c = c.replace(re, to);
  return c;
}

const stripHeredocs = (command) => String(command).replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2[ \t]*(?=\n|$)/g, ' ');

// Heredoc bodies and quoted strings are data, not commands: `git commit -m "npm install"` runs git.
// A quoted flag value is still the value: `--env="prod"` is `--env=prod`.
// `bash -c "npm install"` and `eval "npm install"` run what is quoted: it is a command, not data.
const unwrapShells = (command) => command.replace(/(?:^|[\s;&|(])(?:(?:ba|z|da|k)?sh\s+(?:-\w+\s+)*-c|eval)\s+(["'])((?:(?!\1)[^\\]|\\.)*)\1/g, ' ; $2 ; ');
// A quoted program is still that program: `"npm" install`.
const unquoteProgram = (command) => command.replace(/(^|[;&|(]\s*|\n\s*)(["'])([\w.\/-]+)\2(?=\s)/g, '$1$3');

function stripData(command) {
  return unquoteProgram(unwrapShells(stripHeredocs(command)))
    .replace(/(\s--?[\w-]+=)(["'])([^"'\s;&|`$]*)\2/g, '$1$3')
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

// Split a shell line into the simple commands it runs.
export function commandSegments(command) {
  return stripData(command)
    .split(/\n|&&|\|\||;|\||\$\(|`|(?<![>&])&(?![>&])/)
    .map((s) => s.replace(/^[\s({]+|[\s)}]+$/g, ''))
    .filter(Boolean)
    .map(normalizeCommand);
}

// `pnpm db:seed`, `npm run db:seed` and `yarn db:seed` all run the script `db:seed`.
const PM_RUN = /^(?:npm run|pnpm run|pnpm|yarn run|yarn|bun run)\s+/;

// Words in order, flags anywhere: `git push --force` matches `git push origin main -f`.
function parts(segment) {
  const pos = [];
  const flags = new Set();
  const words = segment.split(' ').filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    // `2>&1`, `> out.txt`, `>>log`: where output goes, not part of the command.
    if (/^(\d?>{1,2}|&>|<)/.test(w)) { if (/^(\d?>{1,2}|&>|<)$/.test(w)) i++; continue; }
    if (w === '--') {
      if (/^(npm|pnpm|yarn|bun)$/.test(pos[0])) continue; // `npm run e2e -- --grep x` passes the flags on to the script
      pos.push(...words.slice(i + 1).filter((x) => !/^(\d?>{1,2}|&>|<)/.test(x))); // `rg -- --no-verify`: operands, not flags
      break;
    }
    if (!w.startsWith('-')) { pos.push(w); continue; }
    const flag = w.split('=')[0];
    if (/^-[A-Za-z]{2,}$/.test(flag)) for (const c of flag.slice(1)) flags.add(`-${c}`); // -rf = -r -f
    else flags.add(flag);
    if (w !== flag) flags.add(w); // `--env=prod` matches only that value; a rule naming `--env` matches any
  }
  // `git push -f` and `--force-with-lease` are force pushes to a rule about `git push --force`; a rule naming the flag
  // alone ("use `--force-with-lease`, never `--force`") sees only the flags as written.
  if (pos[0] === 'git' && pos[1] === 'push' && (flags.has('-f') || pos.some((w) => w.startsWith('+')))) flags.add('--force'); // `-f`, or `+main`
  const rawFlags = new Set(flags);
  if (pos[0] === 'git' && pos[1] === 'push' && flags.has('--force-with-lease')) flags.add('--force');
  return { pos, flags, rawFlags };
}

// A pattern is words in order with flags anywhere (`git push --force`), a flag alone (`--no-verify`:
// any command with it), or ends in `$` for exactly that command with nothing after it (`flutter test$`).
export function commandMatches(command, patterns) {
  const segs = commandSegments(command).flatMap((s) => (PM_RUN.test(s) ? [s, s.replace(PM_RUN, '')] : [s])).map(parts);
  return patterns.find((p) => {
    const exact = /\$\s*$/.test(p);
    const want = parts(normalizeCommand(p.replace(/\$\s*$/, '')));
    if (!want.pos.length && !want.flags.size) return false;
    return segs.some((s) => want.pos.every((w, i) => s.pos[i] === w) && [...want.flags].every((f) => (want.pos.length ? s.flags : s.rawFlags).has(f)) &&
      (!exact || (s.pos.length === want.pos.length && s.flags.size === want.flags.size)));
  }) || null;
}

// Files a shell command writes, moves or deletes: `rm -rf dist`, `sed -i '' x src/a.js`, `echo > out.txt`,
// `mv a b`, `cp a b`, `tee f`. So a path rule can't be got round with Bash instead of Edit.
const WRITES_ALL = /^(rm|rmdir|unlink|truncate|touch|chmod|chown|mv|tee|mkdir|shred)$/;
const WRITES_LAST = /^(cp|ln|install|rsync)$/; // `cp src/generated/a.ts /tmp/` only reads src/generated
// A quoted argument is still a path (`rm "src/generated/a b.ts"`): each one becomes a placeholder, so it
// stays one word and its text can't start a command, and is put back once the paths are found.
function markQuoted(command) {
  const quoted = [];
  const marked = stripHeredocs(command).replace(/''|""|'([^'\n]+)'|"((?:[^"\\\n]|\\.)+)"/g, (m, a, b) => (a ?? b) === undefined ? m : `\u0001${quoted.push(a ?? b) - 1}\u0001`);
  return { marked, unquote: (t) => t.replace(/\u0001(\d+)\u0001/g, (_, i) => quoted[i]) };
}

// An inline script that writes (`python3 -c "open('f','w')…"`, `node -e "fs.writeFileSync('f')"`): the paths it names.
const INLINE_WRITES = /\bopen\([^)]*['"][wax]\+?['"]|write(?:File|_text|_bytes)|unlink|rmSync|rmdir|rename|remove\(|shutil\.|truncate|appendFile|copyFile/;
const FORMATTER_WRITES = (pos, flags) => flags.has('--write') || flags.has('--fix') || (flags.has('-w') && /^(prettier|gofmt|goimports|shfmt)$/.test(pos[0])) ||
  /^(black|isort|autopep8)$/.test(pos[0]) || (pos[0] === 'ruff' && pos[1] === 'format') || (pos[0] === 'cargo' && pos[1] === 'fmt');

export function bashWriteTargets(command) {
  const out = [];
  const { marked, unquote } = markQuoted(unwrapShells(stripHeredocs(command)));
  for (const m of marked.replace(/'[^']*'|"[^"]*"/g, "''").matchAll(/(?:^|[^<>&\d-])(?:\d?>{1,2}|&>)\s*([^\s;&|()<>]+)/g)) out.push(m[1]);
  for (const seg of commandSegments(marked)) {
    const { pos, flags } = parts(seg);
    const args = pos.slice(1).filter((a) => a !== "''" && a !== '""' && !/^[<>]/.test(a));
    if (WRITES_ALL.test(pos[0] || '')) out.push(...args);
    else if (WRITES_LAST.test(pos[0] || '') && args.length > 1) out.push(args[args.length - 1]);
    // The first argument is the script (`sed -i 's/a/b/' f`, `sed -i '' 's/a/b/' f`, `perl -pi -e '…' f`), the rest are files.
    else if ((pos[0] === 'sed' || pos[0] === 'perl') && [...flags].some((f) => f.startsWith('-i') || f === '--in-place' || (pos[0] === 'perl' && /^-[a-z]*i/.test(f)))) out.push(...args.slice(1));
    else if (pos[0] === 'git' && ['rm', 'mv', 'checkout', 'restore'].includes(pos[1])) out.push(...args.slice(1));
    else if (pos[0] === 'awk' && pos[1] === 'inplace') out.push(...args.slice(2)); // gawk -i inplace '…' f
    else if (pos[0] === 'patch' && args[0]) out.push(args[0]);
    else if (pos[0] === 'find' && /\s-(?:delete|exec|execdir)(?:\s|$)/.test(seg)) out.push(...args.filter((a) => !a.startsWith('\u0001')).slice(0, 1));
    else if (pos[0] === 'dd') out.push(...args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3)));
    else if (FORMATTER_WRITES(pos, flags)) out.push(...args);
    else if (/^(python[\d.]*|node|perl|ruby|deno|bun)$/.test(pos[0] || '') && ['-c', '-e', '--eval', '-p'].some((f) => flags.has(f))) {
      for (const a of args) {
        const script = unquote(a);
        if (INLINE_WRITES.test(script)) out.push(...[...script.matchAll(/['"]([\w.\/-]+\/[\w.\/-]*|[\w-]+\.\w+)['"]/g)].map((m) => m[1]));
      }
    }
  }
  return [...new Set(out.map(unquote).filter((t) => t && !/^\/dev\//.test(t) && !/^[$&]/.test(t)))];
}

// What a shell command moves away or deletes, whole folders included: the sources of `mv` and `git mv`, the
// operands of `rm`, `rmdir` and `git rm`. Not a destination: `mv helpers.ts src/` doesn't move `src/`.
export function bashRemovedSources(command) {
  const out = [];
  const { marked, unquote } = markQuoted(command);
  for (const seg of commandSegments(marked)) {
    const { pos } = parts(seg);
    const git = pos[0] === 'git';
    const op = git ? pos[1] : pos[0];
    const args = pos.slice(git ? 2 : 1).filter((a) => a !== "''" && a !== '""').map(unquote);
    if (['rm', 'rmdir'].includes(op) && (!git || op === 'rm')) out.push(...args);
    else if (op === 'mv') out.push(...args.slice(0, -1));
  }
  return out;
}

// What `cp`, `mv`, `ln`, `install`, `rsync` and `git mv` copy or move, and where, one command at a time.
export function bashCopySources(command) {
  const out = [];
  const { marked, unquote } = markQuoted(command);
  for (const seg of commandSegments(marked)) {
    const { pos } = parts(seg);
    const args = pos.slice(pos[0] === 'git' ? 2 : 1).filter((a) => a !== "''" && a !== '""');
    if (args.length > 1 && (WRITES_LAST.test(pos[0] || '') || pos[0] === 'mv' || (pos[0] === 'git' && pos[1] === 'mv'))) {
      out.push({ dest: unquote(args[args.length - 1]), sources: args.slice(0, -1).map(unquote) });
    }
  }
  return out;
}

// "Never run `npm install`", "Use `pnpm`, not `npm`", "Don't edit `src/gen/`": written rules that forbid
// a command or path. The token must come right after the negation (and an optional verb), so
// "never merge a PR that fails `npm run lint`" or "do not skip `pnpm typecheck`" forbid nothing.
// Conditional rules ("without running the tests first") are only reminded, never blocked.
const NEG = String.raw`(?:never|not|don'?t|do not|must not|mustn'?t|avoid|no longer|stop|instead of)`;
const COMMAND_VERB = String.raw`(?:(?:run|use|call|execute|invoke|type|install with|using)\s+)?`;
const EDIT_VERB = String.raw`(?:edit|modify|touch|change|overwrite|rewrite|write to|delete|remove|hand-?edit|commit to)\s+(?:(?:any |the )?(?:files?|code|anything) (?:in|under)\s+|the\s+)?`;
const BACKTICKED = '`([^`\\n]+)`';
const FORBIDS_COMMAND = new RegExp(String.raw`\b${NEG}\s+${COMMAND_VERB}` + BACKTICKED, 'gi');
const FORBIDS_PATH = new RegExp(String.raw`\b${NEG}\s+${EDIT_VERB}` + BACKTICKED, 'gi');
export const CONDITIONAL = /\b(unless|without|except|only if|only when|before|after|first|until|forget|skip|ignore|fails?)\b/i;
// "Do not modify `README.md` badges", "never change the `config/default.json` port value": only part of the file is
// meant, so editing it is only reminded. "Don't edit `dist/` or `build/`", "`gen/` files", "`gen/` directly" mean all of it.
const PART_OF_PATH = /^\s*(?!(?:or|and|nor|files?|folders?|director(?:y|ies)|dirs?|directly|ever|again|anymore|yourself|either|itself|contents?|at all|manually|unless)\b)[a-z]/i;
const QUALIFIED = /^\s*(in|with|when|while|on|for|inside|during|against|outside|from|to|if|via|through|under|at|as|outside of)\b/i;

// `paths:` in a rule file's frontmatter: a block list, an inline list (`["a/**", "b/**"]`) or one value.
// A `paths:` that can't be read keeps the file scoped to nothing rather than to everything.
function frontPaths(front) {
  const m = front?.match(/^paths:[ \t]*(.*)((?:\n[ \t]*-.*)*)/m);
  if (!m) return [];
  const unquote = (s) => s.trim().replace(/^["']|["']$/g, '');
  const inline = m[1].trim();
  // Commas inside quotes belong to the glob (`"src/**/*.{ts,tsx}"`).
  const found = inline.startsWith('[') ? (inline.replace(/^\[|\]$/g, '').match(/"[^"]*"|'[^']*'|[^,]+/g) || []).map(unquote)
    : inline ? [unquote(inline)] : m[2].split('\n').map((l) => unquote(l.replace(/^\s*-\s*/, '')));
  const paths = found.filter(Boolean);
  return paths.length ? paths : ['\0 unreadable paths'];
}

// The folder a nested instruction file speaks for; null for the root files and .claude/rules.
function ruleDir(file) {
  if (file.startsWith('.claude/')) return null;
  const dir = path.posix.dirname(file);
  return dir === '.' ? null : dir;
}

export function writtenProhibitions(root) {
  const out = [];
  // Lessons the plugin keeps in the block ("Run `npm run dev`, not `npm start`") stop their command once, not every time.
  const lessons = new Set(active(load(root)).filter((r) => r.fix).map((r) => r.id));
  // The plugin's own folder-rule files are store rules: they enforce themselves, only where they apply.
  for (const file of instructionFiles(root).filter((f) => !isManagedFile(f))) {
    let text = '';
    try { text = fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n'); } catch { continue; }
    // A .claude/rules file with `paths:` is loaded only for those files: its rules apply only there.
    const front = text.match(/^---\n([\s\S]*?)\n---/);
    const onlyPaths = frontPaths(front?.[1]);
    let inFence = false;
    text.split('\n').forEach((line, i) => {
      if (/^\s*```/.test(line)) inFence = !inFence;
      if (inFence || !line.includes('`') || /\*Enforced:\*/.test(line)) return; // store rules enforce themselves
      if (lessons.has((line.match(/`(r\d+)`\s*$/) || [])[1])) return;
      // A rule kept by the plugin: only its rule text counts, not its why/from notes.
      const ruleText = /\*From:\*/.test(line) ? (line.match(/\*\*(.+?)\*\*/) || [, ''])[1] : line;
      // Clause boundaries: a negation only covers tokens in its own clause.
      for (const clause of clauses(ruleText)) {
        const found = [
          ...[...clause.matchAll(FORBIDS_PATH)].map((m) => ({ m, kind: 'path' })),
          ...[...clause.matchAll(FORBIDS_COMMAND)].map((m) => ({ m, kind: 'command' })),
        ];
        const seen = new Set();
        for (const { m, kind: said } of found) {
          const token = m[1].trim();
          if (seen.has(token)) continue;
          const kind = looksLikePath(token, root) ? 'path' : 'command';
          if (said === 'path' && kind !== 'path') continue;
          if (said === 'command' && kind === 'path') continue; // "don't use `src/x`" is not an edit ban
          // A command, or a long flag alone (`--no-verify`); a short flag alone (`-f`) means too many things.
          if (kind === 'command' && !/^([a-z][\w.-]*|--[a-z][\w-]*)(\s|=|$)/i.test(token)) continue;
          if (kind === 'command' && onlyPaths.length) continue; // a folder's rule can't tell which commands are about it
          const after = clause.slice(m.index + m[0].length);
          // "use `pnpm`, not `npm`" bans npm; "don't use `git` submodules" does not ban git.
          if (kind === 'command' && !token.includes(' ') && !token.startsWith('-') && after.replace(/[\s"'*_]/g, '')) continue;
          seen.add(token);
          // A rule in `packages/web/CLAUDE.md` is about that folder: its paths are relative to it,
          // and its commands apply to work there.
          const dir = ruleDir(file);
          out.push({
            // Opaque: the token can hold anything a line was written with, and the key is kept in state.json.
            key: crypto.createHash('sha1').update(`${file}:${token}`).digest('hex').slice(0, 12),
            where: `${file}:${i + 1}`,
            line: line.trim().replace(/^[-*]\s+/, ''),
            kind,
            pattern: kind === 'path' && dir && !token.replace(/^\.\//, '').startsWith(`${dir}/`) ? `${dir}/${token.replace(/^\.\//, '')}` : token,
            dir,
            onlyPaths,
            // "Don't run `pnpm test` in watch mode": only some uses are banned, so it is a reminder.
            // "In production, never run `npm install`": a condition before it counts too.
            conditional: CONDITIONAL.test(ruleText) || QUALIFIED.test(after) || (kind === 'path' && PART_OF_PATH.test(after)) ||
              QUALIFIED.test(`${ruleText.slice(0, Math.max(0, ruleText.indexOf(clause)))}${clause.slice(0, m.index)}`.replace(WHOLE_PROJECT, ' ').replace(/^[\s\-*+>#\d.,:;]+/, '')),
            // A rule kept by the plugin ends with its id: its end condition is checked before it blocks.
            ruleId: /\*From:\*/.test(line) ? (line.match(/`(r\d+)`\s*$/) || [])[1] : undefined,
          });
        }
      }
    });
  }
  return out;
}
