// Deterministic checks: does a rule's end condition hold, has an instruction gone stale,
// does a command or file path break a written rule.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WHOLE_PROJECT, TOOL_WORDS, today, git, defaultBranch, active, backticked, clauses, instructionFiles, isManagedFile, similarity, relation, projectWords, MARK_START, MARK_END, load } from './store.mjs';

// ---------- end conditions ----------

// x.y.z with an optional prerelease: 2.0.0-rc.1 comes before 2.0.0. Python's 2.0.0rc1, 2.0.0b1 and 2.0.0a1 are read the same way.
function semver(v) {
  const s = String(v).trim().replace(/^v/, '').split('+')[0].replace(/^(\d+(?:\.\d+)*)[.-]?(a|b|rc|c|alpha|beta|pre|preview)\.?(\d*)$/i, (_, c, tag, n) => `${c}-${tag.toLowerCase()}${n ? `.${n}` : ''}`);
  const [core, pre] = s.split(/-(.*)/s);
  return { nums: core.split('.').map((n) => parseInt(n, 10) || 0), pre: pre || null };
}
export function versionAtLeast(have, want) {
  const a = semver(have);
  const b = semver(want);
  for (let i = 0; i < 3; i++) if ((a.nums[i] || 0) !== (b.nums[i] || 0)) return (a.nums[i] || 0) > (b.nums[i] || 0);
  if (!a.pre || !b.pre) return !a.pre; // a release is at least any prerelease of it; a prerelease is not the release
  return a.pre.localeCompare(b.pre, undefined, { numeric: true }) >= 0;
}

// The project's version: package.json, the project's own table in pyproject.toml / Cargo.toml / setup.cfg (not a
// dependency's or a tool's `version`), Gradle, Maven, or a VERSION file.
const TABLE_VERSION = { 'pyproject.toml': ['project', 'tool.poetry'], 'Cargo.toml': ['package', 'workspace.package'], 'setup.cfg': ['metadata'] };
function tableValue(text, tables, key = 'version') {
  let table = '';
  for (const line of text.split('\n')) {
    const head = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (head) { table = head[1].trim(); continue; }
    const m = tables.includes(table) && line.match(new RegExp(`^\\s*${key}\\s*[=:]\\s*["']?(\\d+\\.\\d+[\\w.+-]*)`));
    if (m) return m[1];
  }
  return null;
}
function packageVersion(root) {
  const read = (f) => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } };
  for (const f of ['package.json', 'composer.json']) { try { const v = JSON.parse(read(f) || '{}').version; if (v) return v; } catch { /* not JSON */ } }
  for (const [f, tables] of Object.entries(TABLE_VERSION)) { const v = tableValue(read(f), tables); if (v) return v; }
  const gradle = read('gradle.properties').match(/^\s*version\s*=\s*(\d+\.\d+[\w.+-]*)/m)?.[1] ||
    (read('build.gradle') + read('build.gradle.kts')).match(/^\s*version\s*=\s*["'](\d+\.\d+[\w.+-]*)["']/m)?.[1];
  if (gradle) return gradle;
  // The project's own <version>: the first one outside <parent> and <dependencies>.
  const pom = read('pom.xml').replace(/<parent>[\s\S]*?<\/parent>|<dependencies>[\s\S]*?<\/dependencies>|<build>[\s\S]*?<\/build>/g, '');
  const mvn = pom.match(/<version>\s*(\d+\.\d+[\w.+-]*)\s*<\/version>/)?.[1];
  if (mvn) return mvn;
  // setup.py `version="1.2.0"`, mix.exs `version: "1.2.0"` or `@version "1.2.0"`, pubspec.yaml `version: 1.2.0+3`.
  const other = read('setup.py').match(/\bversion\s*=\s*["'](\d+\.\d+[\w.+-]*)["']/)?.[1] ||
    read('mix.exs').match(/^\s*(?:version:|@version)\s*"(\d+\.\d+[\w.+-]*)"/m)?.[1] ||
    read('pubspec.yaml').match(/^version:\s*["']?(\d+\.\d+[\w.-]*)/m)?.[1];
  if (other) return other;
  return read('VERSION').trim().match(/^v?(\d+\.\d+[\w.+-]*)$/)?.[1] || null;
}
// The version a release tag names: `v2.0.0`, `2.0.0`, `release-2.0`, `release/2.0`, `version-2.0`, `<project>@2.0.0`.
// Not `node-18.0`, `docs-2.0` or `api-gateway@1.0` of another package: those are not this project's release.
function tagVersion(t, project = null) {
  const m = String(t).match(/^(?:v|release[-/]v?|version[-/]v?|([@\w./-]+)@v?)?(\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?)$/);
  if (!m) return null;
  if (m[1] && project && m[1] !== project && m[1].replace(/^@[^/]+\//, '') !== project.replace(/^@[^/]+\//, '')) return null;
  if (m[1] && !project) return null;
  return m[2];
}
const projectName = (root) => { try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name || path.basename(root); } catch { return path.basename(root); } };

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
    // The branch's whole change upstream without a merge commit (squashed, rebased, cherry-picked): merged. A partial
    // pick (one hotfix commit of several) is not the whole change, so it doesn't count.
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

// A commit on the default branch since the rule that reverts the merge ("Revert \"Merge branch 'x'\"", "This reverts commit …"
// of that merge), and no later merge of it again.
function reverted(root, base, from, mergeSubject) {
  const log = (git(['log', from ? `${from}..${base}` : base, '--format=%H%x01%B%x00', '-n', '1000'], root) || '').split('\0').map((e) => e.trim()).filter(Boolean)
    .map((e) => { const [sha, body] = e.split('\x01'); return { sha, body: body || '' }; });
  const merges = log.filter((c) => !/^Revert\b/.test(c.body) && mergeSubject.test(c.body.split('\n')[0]));
  if (!merges.length) return false;
  const last = log.indexOf(merges[0]); // newest first
  return log.slice(0, last).some((c) => /^Revert\b/.test(c.body) && (mergeSubject.test(c.body) || merges.some((m) => c.body.includes(m.sha.slice(0, 7)))));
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
      const name = projectName(root);
      const tags = (git(['tag', '--list'], root) || '').split('\n').filter((t) => tagVersion(t, name));
      const have = packageVersion(root);
      if (have && versionAtLeast(have, v)) return `the version is now ${have}`;
      const tag = tags.find((t) => versionAtLeast(tagVersion(t, name), v));
      return tag ? `release tag \`${tag}\` exists` : null;
    }
    case 'branch-merged': {
      // Not seen yet: only a merge commit naming it counts (made, merged and deleted between two sessions).
      const base = until.base || defaultBranch(root);
      const named = () => (base && namedMerge(root, v, base, until.baseAtCreation)) ||
        (until.upstreamAtCreation && git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`], root) && namedMerge(root, v, `origin/${base}`, until.upstreamAtCreation));
      const merged = until.pending ? Boolean(named()) : branchMerged(root, v, until);
      // Merged, then the merge reverted (`git revert -m 1`): the work is not on the default branch.
      if (merged && reverted(root, base, until.baseAtCreation, new RegExp(`Merge (branch '?|pull request #\\d+ from [^\\s]*/)${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`))) return null;
      return merged ? `branch \`${v}\` was merged` : null;
    }
    case 'pr-merged': {
      // "Merge pull request #123", "Add login (#123)", "!123" (GitLab): a commit on the default branch since the rule.
      // Several ("PR 12 and PR 13"): every one.
      const base = defaultBranch(root);
      const ns = v.replace(/^#|^!/, '').split(',');
      const range = (ref, from) => (from ? `${from}..${ref}` : ref);
      const refs = [[base, until.baseAtCreation], ...(until.upstreamAtCreation ? [[`origin/${base}`, until.upstreamAtCreation]] : [])];
      // Only a merge: GitHub's "Merge pull request #12 from …", a squash subject ending "(#12)", GitLab's "See merge request !12".
      // A commit that only mentions it ("Revert …", "refs #12", "prep for #12") is not.
      const landed = (n) => {
        const merged = new RegExp(`^Merge pull request #${n}\\b|\\(#${n}\\)\\s*$|See merge request [\\w./-]*!${n}\\b`, 'm');
        const found = base && refs.some(([ref, from]) => (git(['log', range(ref, from), '--format=%B%x00', '-n', '1000'], root) || '')
          .split('\0').some((msg) => !/^\s*Revert\b/.test(msg) && merged.test(msg)));
        return found && !reverted(root, base, until.baseAtCreation, new RegExp(`Merge pull request #${n}\\b|\\(#${n}\\)`));
      };
      return ns.every(landed) ? `pull request${ns.length > 1 ? 's' : ''} ${ns.map((n) => `#${n}`).join(' and ')} ${ns.length > 1 ? 'were' : 'was'} merged` : null;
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
  if (new Set(found).size === 1) return found[0];
  if (found.length) return null;
  // No lockfile yet: package.json's "packageManager" ("pnpm@9.1.0"), or a pnpm workspace file.
  try { const pm = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).packageManager?.match(/^(npm|pnpm|yarn|bun)@/)?.[1]; if (pm) return pm; } catch { /* no package.json */ }
  return fs.existsSync(path.join(root, 'pnpm-workspace.yaml')) ? 'pnpm' : null;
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

// A justfile's recipes (`deploy:`, `test *args:`, `@build:`), or null without one.
function taskNames(root) {
  const file = ['Taskfile.yml', 'Taskfile.yaml', 'taskfile.yml'].find((f) => fs.existsSync(path.join(root, f)));
  if (!file) return null;
  try { return new Set([...(fs.readFileSync(path.join(root, file), 'utf8').split(/^tasks:\s*$/m)[1] || '').matchAll(/^ {2}([\w:-]+):/gm)].map((m) => m[1])); } catch { return null; }
}
function composerScripts(root) {
  try { return new Set(Object.keys(JSON.parse(fs.readFileSync(path.join(root, 'composer.json'), 'utf8')).scripts || {})); } catch { return null; }
}
const COMPOSER_BUILTINS = new Set(['install', 'update', 'require', 'remove', 'dump-autoload', 'dumpautoload', 'create-project', 'show', 'outdated', 'validate', 'audit', 'config', 'global', 'exec', 'init', 'search', 'why', 'depends', 'diagnose', 'self-update', 'clear-cache', 'run', 'run-script', 'list', 'help', 'status', 'licenses', 'fund', 'bump', 'reinstall']);

// Everything the project declares or installs, lowercased: manifests, lockfiles, the compose file, Dockerfiles,
// CI workflows and the tracked file names. "Tests use X" is stale when X is in none of it.
const CORPUS_FILES = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'Gemfile', 'Gemfile.lock', 'composer.json', 'composer.lock',
  'mix.exs', 'mix.lock', 'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'pyproject.toml', 'poetry.lock', 'uv.lock', 'Pipfile', 'Pipfile.lock', 'requirements.txt',
  'requirements-dev.txt', 'setup.py', 'setup.cfg', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'pubspec.yaml', 'Dockerfile', 'docker-compose.yml', 'docker-compose.yaml',
  'compose.yml', 'compose.yaml', 'libs.versions.toml', 'Package.swift', 'Package.resolved', 'Podfile', 'Podfile.lock', '.tool-versions', '.pre-commit-config.yaml', 'Taskfile.yml', 'justfile', 'Makefile'];
function projectCorpus(root, files = []) {
  const read = (f) => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } };
  // Manifests in subfolders too: Maven and Gradle modules, .NET projects (`src/Api/Api.csproj`).
  const nested = files.filter((f) => f.includes('/') && !/(^|\/)(node_modules|vendor|\.venv|dist|build)\//.test(f) &&
    (/\.(cs|fs|vb)proj$|(^|\/)(Directory\.Packages\.props|packages\.config|requirements[\w.-]*\.txt)$/.test(f) || CORPUS_FILES.includes(path.basename(f))));
  // Any other build or config file at the top (`deno.json`, `build.sbt`, `deps.edn`, `stack.yaml`, `*.cabal`): read as text.
  // Extensionless ones too (`dune-project`, `Makefile`), when small: not a licence or a readme.
  const small = (f) => { try { return fs.statSync(path.join(root, f)).size < 65536; } catch { return false; } };
  const topConfig = files.filter((f) => !f.includes('/') && (/\.(jsonc?|toml|ya?ml|sbt|sc|gradle|kts|xml|lock|edn|cabal|nimble|opam|zon|properties|conf|config|clj)$/.test(f) || (/^[\w-]+$/.test(f) && !/^(LICEN[CS]E|COPYING|README|CHANGELOG|AUTHORS|NOTICE|CONTRIBUTING)/i.test(f) && small(f))) && !CORPUS_FILES.includes(f) && !/^(CLAUDE|AGENTS)\b/.test(f));
  const manifests = [...CORPUS_FILES, ...nested, ...topConfig, ...files.filter((f) => /^project\/[\w.-]+\.(sbt|scala|properties)$/.test(f))].map(read).join('\n');
  if (!manifests.trim()) return null;
  return [manifests, ...files.filter((f) => f.startsWith('.github/workflows/')).map(read), '\u0000', files.join('\n')].join('\n').toLowerCase();
}
// "Tailwind" for `tailwindcss`, "Turborepo" for `turbo`: a product name and its package name share their start.
const corpusTokens = new Map();
function nearInCorpus(corpus, name) {
  if (inCorpus(corpus, name) || new RegExp(`(^|[^a-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[a-z0-9]`).test(corpus)) return true;
  // Package names only, not file names (`Orders.scala` is not a ScalaTest dependency).
  if (!corpusTokens.has(corpus)) corpusTokens.set(corpus, new Set(corpus.split('\u0000')[0].split(/[^a-z0-9]+/).filter((t) => t.length >= 4)));
  return [...corpusTokens.get(corpus)].some((t) => name.startsWith(t) && name.length - t.length <= 5);
}
const inCorpus = (corpus, name) => new RegExp(`(^|[^a-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(corpus);
// Lines about a part of the code a library usually does. Deploys, hosting and monitoring are often not in a manifest.
const TOOL_JOB = /\b(tests?|specs?|testing|assertions?|mocks?|mocking|stubs?|fixtures?|factor(y|ies)|jobs?|queues?|workers?|background|logging|logs?|logger|style|lint\w*|format\w*|assets|js|css|bundl\w*|compil\w*|http|handlers?|rout\w*|orm|sql|quer(y|ies)|migrations?|auth\w*|state|validat\w*|serializ\w*|templat\w*|emails?|mail\w*|cach\w*|i18n|translations?|e2e|benchmarks?|schema|ci|build tool|data access|navigation|storage|state management|dependency injection|injection|network|images?|persistence|monorepo|task runner|styl\w*|local database|database access|effect system|served|codecs?|framework|validation|runtime|the build|plots?|plotting|charts?|charting|web server|concurrency|json|tables|driver|database client|db client|data ?frames?|accessed (?:through|via|with)|argument pars\w*|component librar\w*|ui (?:kit|library)|(?:app |web |http )?server)\b/i;
const NOT_A_TOOL = new Set(['the', 'a', 'an', 'our', 'your', 'their', 'its', 'this', 'that', 'these', 'those', 'it', 'them', 'each', 'every', 'all', 'any', 'some', 'care', 'caution', 'hand', 'in', 'on', 'at', 'to', 'for', 'of', 'and', 'or', 'not', 'no', 'one', 'two', 'real', 'plain', 'strict', 'default', 'named', 'proper', 'short', 'clear', 'full', 'tabs', 'spaces', 'us', 'we', 'you', 'single', 'double', 'quotes', 'only', 'just', 'mocks', 'fakes', 'stubs', 'fixtures', 'factories', 'tests', 'unit', 'integration', 'snapshot', 'snapshots', 'docker', 'php', 'go', 'golang', 'ruby', 'rails', 'node', 'nodejs', 'python', 'rust', 'elixir', 'erlang', 'java', 'kotlin', 'swift', 'kubernetes', 'k8s', 'github', 'gitlab', 'actions', 'ci', 'sql', 'json', 'yaml', 'toml', 'html', 'css', 'js', 'ts', 'typescript', 'javascript', 'api', 'apis', 'http', 'https', 'rest', 'linux', 'macos', 'windows', 'bash', 'sh', 'make', 'utc', 'iso', 'aws', 'gcp', 'azure', 'local', 'main', 'master', 'production', 'staging', 'dev', 'hooks', 'env', 'environment', 'variables', 'config', 'cron', 'git', 'name', 'names', 'code', 'files', 'file', 'folder', 'scripts', 'script', 'commands', 'command', 'helpers', 'helper', 'shared', 'common', 'custom', 'our own', 'own', 'existing', 'standard', 'stdlib', 'builtin', 'built-in', 'native', 'raw', 'pure', 'vanilla', 'whatever', 'several', 'many', 'both', 'either', 'neither', 'more', 'less', 'other', 'others', 'same', 'new', 'old', 'legacy', 'latest', 'stable', 'beta', 'alpha']);
// "Tests are written with PHPUnit", "Logging uses logrus", "JS is bundled by webpacker", "Jobs run on Resque": the tool it names.
const TOOL_CLAIM = /\b(?:uses?|using|used|with|via|through|by|from|runs? on|lives? in|written (?:in|with)|is(?!\s+written)|are(?!\s+written))\s+((?:[A-Z][\w.+-]*|[a-z][\w.+/-]*)(?:\s+[A-Z][\w.+-]*)?)/g;
// Tools that do the same job. CI first (seen by its files: `.buildkite/`, `Jenkinsfile`), then queues, the rest by packages.
// ponytail: a hand-kept list; it lets "Linting is flake8" be read and keeps CI and queue lines quiet when nothing replaced them.
const HOSTED_JOB = /\b(deploy\w*|identity|sso|e-?mails?|mail(ing|er)?|sms|cach\w*|search|monitor\w*|analytics|metrics|tracing|error (tracking|reporting)|(?<!local )storage|hosting|hosted|cdn|payments?|billing|feature flags?|secrets?)\b/i;
const JOB_GROUPS = [
  '.github/workflows buildkite circleci jenkins jenkinsfile gitlab gitlab-ci travis drone azure-pipelines bitbucket-pipelines',
  'sidekiq resque delayed_job good_job solid_queue celery rq dramatiq huey bull bullmq bee-queue agenda sqs kafka rabbitmq oban asynq',
  'gomega testify tasty hspec jest vitest mocha jasmine ava pytest unittest nose nose2 rspec minitest junit testng kotest spock phpunit pest ounit alcotest xunit nunit mstest scalatest munit specs2 catch2 gtest googletest',
  'eslint biome tslint oxlint flake8 ruff pylint rubocop standardrb golangci golint staticcheck ktlint detekt checkstyle phpstan psalm phpcs credo swiftlint',
  'ormolu fourmolu prettier black yapf autopep8 ktfmt swiftformat',
  'spring-boot express fastify koa hono hapi nestjs oak flask django fastapi starlette sanic tornado bottle rails sinatra hanami gin echo fiber actix-web axum rocket warp ktor micronaut quarkus laravel symfony phoenix opium dream dart_frog shelf cowboy elli',
  'prisma typeorm sequelize drizzle knex mongoose sqlalchemy peewee tortoise gorm diesel sqlx hibernate exposed jooq doctrine ecto',
  'axios got ky node-fetch superagent requests httpx aiohttp urllib3 faraday httparty reqwest okhttp retrofit',
  'webpack vite rollup esbuild parcel turbopack rspack webpacker snowpack',
  'winston pino bunyan logrus zap zerolog loguru structlog serilog nlog log4j logback',
  'pg postgres mysql1 mysql mysql2 sqlite3 better-sqlite3 psycopg psycopg2 asyncpg pymysql',
  'lwt async eio', 'uvicorn gunicorn hypercorn waitress daphne puma unicorn passenger netty jetty tomcat undertow', 'primeng angular-material @angular/material ng-zorro-antd mui @mui/material chakra-ui antd vuetify quasar', 'clap yazap argparse click typer commander yargs', 'dune ocamlbuild oasis', 'nlohmann-json rapidjson simdjson jsoncpp jiffy jsx jsone thoas', 'nock msw', 'dataframes juliadb data.table dplyr tidyverse polars pandas',
].map((g) => g.split(' '));
// "Secrets come from Vault at runtime", "tokens are issued by Keycloak via the gateway": not this repo's dependency.
const OUTSIDE_REPO = /\b(at runtime|by the (gateway|platform|proxy|cluster|infra\w*|ops|host)|in the (infra|platform|ops|other|\w+-infra) repo\w*|(on|in) the (cluster|server|host|platform)|outside (this|the) repo\w*)\b/i;
function toolClaim(line, corpus) {
  if (OUTSIDE_REPO.test(line)) return null;
  if (!corpus || !TOOL_JOB.test(line) || FORBIDS.test(line) || HYPOTHETICAL.test(line)) return null;
  // "HTTP calls go through the `http` package": the package named in backticks.
  const pkg = line.match(/\bthe `([\w.@/-]+)` (?:package|library|gem|crate|module)\b/i);
  if (pkg && !inCorpus(corpus, pkg[1].toLowerCase())) return `no manifest, lockfile or config names ${pkg[1]}`;
  const plain = line.replace(/`[^`]*`/g, ' , ').replace(/\([^)]*\)/g, ' ');
  const wellKnown = plain.match(/\b(Makefile|Justfile|Taskfile|Rakefile|Jenkinsfile|Procfile)\b/);
  if (wellKnown && !inCorpus(corpus.split('\u0000')[1] || '', wellKnown[1].toLowerCase())) return `there is no ${wellKnown[1]}`;
  // Once the line's tool is found ("JSON is aeson"), a later plain word is not another tool ("with generic deriving").
  let settled = false;
  for (const m of plain.matchAll(TOOL_CLAIM)) {
    const name = m[1].replace(/[.,;:]+$/, '');
    const low = name.toLowerCase();
    if (/^[a-z]/.test(name) && !JOB_GROUPS.some((g) => g.includes(low))) {
      if (settled) continue;
      if (low.length >= 3 && !NOT_A_TOOL.has(low) && inCorpus(corpus.split('\u0000')[0], low)) { settled = true; continue; }
    }
    const first = low.split(/\s+/)[0];
    if (NOT_A_TOOL.has(low) || NOT_A_TOOL.has(first) || (low.length < 3 && !/^[A-Z][a-z]$/.test(name)) || (/^\d|ed$|ing$|ly$/.test(first) && !JOB_GROUPS.some((g) => g.includes(low.replace(/\s+/g, '-')))) || (/^(is|are)$/.test(m[0].split(/\s/)[0]) && !/^[A-Z]/.test(name) && !JOB_GROUPS.some((g) => g.includes(low)) && !/^[a-z]+[_\d]\w*$/.test(name))) continue;
    // "Laravel Mix": laravel-mix, laravel_mix or laravelmix. "golangci-lint": golangci too.
    // "TanStack Query": a package in the `@tanstack/` scope.
    if (low.includes(' ') && corpus.includes(`@${first}/`)) continue;
    const forms = low.includes(' ') ? [low.replace(/\s+/g, '-'), low.replace(/\s+/g, '_'), low.replace(/\s+/g, '')] : [low, low.replace(/-(lint|cli|js)$/, ''), low.replace(/\.(js|jl)$/, '')];
    // A known name is matched as itself: `ocamlbuild` is not the `ocaml` package.
    const known = JOB_GROUPS.some((g) => forms.some((f) => g.includes(f)));
    if (forms.some((f) => (f.length >= 4 && !low.includes(' ') && !known ? nearInCorpus(corpus, f) : inCorpus(corpus, f)))) { settled = true; continue; }
    // CI and queues often live outside the repo: "CI is Buildkite" or "the queue is SQS" is stale only when the
    // project has another one (`.github/workflows/`, celery).
    // Python's own `unittest` too: no manifest names it, so only pytest or nose listed makes it stale.
    const elsewhere = JOB_GROUPS.slice(0, 2).find((g) => forms.some((f) => g.includes(f))) || (low === 'unittest' ? JOB_GROUPS[2] : null);
    // A job a hosted service often does ("Identity is Auth0", "the cache is Redis"): a library from the table only.
    // "The server is Ubuntu": a line about the server names a tool only when it is a known one.
    // "The dev server is Vite when you run Storybook": not the app's server, and only under a condition.
    const aboutServer = !TOOL_JOB.test(line.replace(/\b(?:app |web |http )?server\b/gi, ''));
    if (aboutServer && (!known || /\b(dev|mail|db|database|proxy|build|storybook) server\b|\bwhen\b/i.test(line))) continue;
    if (!elsewhere && (known || !HOSTED_JOB.test(line))) return `no manifest, lockfile or config names ${name}`;
    if (!elsewhere) continue;
    const other = elsewhere.find((t) => !forms.includes(t) && inCorpus(corpus.split('\u0000')[elsewhere === JOB_GROUPS[0] ? 1 : 0] || '', t));
    if (other) return `the project uses ${other}, and no manifest, lockfile or config names ${name}`;
  }
  return null;
}
// "We do not use Devise" while the Gemfile has devise.
// "No type checking; plain JavaScript" with typescript listed, "no code generation" with build_runner.
const NO_JOB = [
  [/\bno (type[ -]?check\w*|typescript|static typ\w*)\b|\bplain javascript\b/i, ['typescript', 'mypy', 'pyright', 'flow-bin', 'sorbet']],
  [/\bno code[ -]?gen\w*/i, ['build_runner', '@graphql-codegen/cli', 'graphql-codegen', 'openapi-generator', 'sqlc', 'protoc']],
  [/\bno (linter|linting)\b/i, ['eslint', 'biome', 'ruff', 'rubocop', 'golangci-lint', 'flake8', 'pylint']],
];
function deniedJob(line, corpus) {
  if (!corpus || HYPOTHETICAL.test(line)) return null;
  // "No static typing in the scripts/ folder, only in src": a claim about one folder, not the project.
  if (/\b(?:in|under|for) (?:the )?[\w.-]+\/|\bfolder\b|\bonly in\b/i.test(line)) return null;
  const pkgs = corpus.split('\u0000')[0];
  for (const [said, tools] of NO_JOB) {
    const have = said.test(line) && tools.find((t) => inCorpus(pkgs, t));
    if (have) return `the project still lists ${have}`;
  }
  return null;
}
function deniedTool(line, corpus) {
  const m = corpus && (line.match(/\bwe (?:do not|don'?t|no longer) use\s+([A-Za-z][\w.+-]*)/i) || line.match(/\bproject,\s*no\s+([A-Z][\w.+-]*)\s*\.?\s*$/));
  const name = m?.[1].replace(/[.+-]+$/, '');
  return m && !NOT_A_TOOL.has(name.toLowerCase()) && inCorpus(corpus, name.toLowerCase()) && !HYPOTHETICAL.test(line) ? `the project still lists ${name}` : null;
}

function justRecipes(root) {
  const file = ['justfile', 'Justfile', '.justfile'].find((f) => fs.existsSync(path.join(root, f)));
  if (!file) return null;
  try { return new Set([...fs.readFileSync(path.join(root, file), 'utf8').matchAll(/^@?([A-Za-z0-9_-]+)(?:\s+[^:=\n]*)?:(?!=)/gm)].map((m) => m[1])); } catch { return null; }
}

const FILE_NAME = /^[\w.-]+\.(md|json|jsonc|ya?ml|toml|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|kts|gradle|scala|sc|sbt|swift|dart|php|cs|ex|exs|edn|clj|css|scss|html|sh|sql|lock|env|txt|cfg|ini)$/;

// A backticked token that names a file or folder in this repo. Not `@scope/pkg`, `origin/main`,
// `owner/repo`, `~/x` or `/abs/x`: a slash alone doesn't make a path.
export function looksLikePath(t, root) {
  if (/\s/.test(t) || /^[a-z]+:\/\//i.test(t) || /^[-@~/]/.test(t) || /[*?{}<>$|]/.test(t)) return false;
  const clean = t.replace(/:\d+$/, '');
  if (FILE_NAME.test(path.basename(clean)) || /^(Jenkins|Docker|Make|Proc|Gem|Rake|Vagrant|Brew|Just|Pod)file$/.test(path.basename(clean))) return true;
  // A tool's dotfile config: `.swiftformat`, `.nvmrc`, `.prettierrc`, `.rubocop.yml`.
  if (/^\.[a-z][\w-]*(rc|format|lint|tidy|ignore|config|version)$/.test(clean)) return true;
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

const MANIFEST_OF = { make: /^(GNUmakefile|[Mm]akefile)$/, just: /^\.?[jJ]ustfile$/, tox: /^tox\.(ini|toml)$/, cargo: /^Cargo\.toml$/, go: /^go\.mod$/, poetry: /^pyproject\.toml$/, bundle: /^Gemfile$/, composer: /^composer\.json$/, mvn: /^pom\.xml$/, gradle: /^build\.gradle(\.kts)?$/ };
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
const ALTERNATIVES = [['diesel', 'sqlx', 'sea-orm'], ['insta', 'expect-test'], ['actix-web', 'axum', 'rocket', 'warp'], ['black', 'ruff', 'yapf', 'autopep8'],
  ['rq', 'celery', 'dramatiq', 'huey'], ['flask', 'django', 'fastapi'], ['rspec', 'minitest'], ['gin', 'echo', 'fiber', 'chi'], ['redux', 'zustand', 'mobx', 'jotai', 'recoil', 'pinia', 'vuex'], ['axios', 'ky', 'got', 'superagent', 'undici'], ['jest', 'vitest', 'mocha', 'ava', 'jasmine'], ['webpack', 'vite', 'rollup', 'parcel', 'esbuild', 'rspack'], ['eslint', 'biome', 'oxlint'], ['prettier', 'biome', 'dprint'], ['moment', 'dayjs', 'date-fns', 'luxon'], ['express', 'fastify', 'koa', 'hono']];
// The version a line names against the project's pin: Python (`.python-version`, `requires-python`), Go (`go.mod`).
const NOT_A_PIN = /\b(at least|or (newer|later|above|higher)|>=?|below|under|older|newer|before|after|above|prior|than|from|upgrad\w*|downgrad\w*|migrat\w*|deprecat\w*|unsupported|no longer|drop(ped)?)\b/i;
const DATABASES = { postgres: /postgres|postgis|timescale/, mysql: /mysql/, mariadb: /mariadb/, mongodb: /mongo/, redis: /redis/, oracle: /oracle/ };
// package.json dependencies with a plain version, root and packages: [name, major].
function dependencyMajors(files, read) {
  const out = new Map();
  for (const f of ['package.json', ...files.filter((x) => x.endsWith('/package.json') && !x.includes('node_modules/'))]) {
    try {
      const pkg = JSON.parse(read(f) || '{}');
      for (const [d, v] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
        const major = String(v).match(/^[\^~=v]*(\d+)\./)?.[1];
        if (major && /^[a-z][\w.-]*$/.test(d)) out.set(d, major);
      }
    } catch { /* not JSON */ }
  }
  return out;
}

export function lineStale(root, line, ctx) {
  const read = (f) => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } };
  const py = line.match(/\bpython\s*(3\.\d+)(?!\.?\d)/i);
  const pyPin = py && (read('.python-version').trim().match(/^(3\.\d+)/)?.[1] || read('runtime.txt').match(/python-(3\.\d+)/)?.[1] || read('pyproject.toml').match(/requires-python\s*=\s*["'][^"'\d]*(3\.\d+)/)?.[1] || dockerPin(read, 'python', true));
  if (pyPin && pyPin !== py[1] && !NOT_A_PIN.test(line)) return `the project pins Python ${pyPin}, not ${py[1]}`;
  // Java (pom.xml, Gradle), .NET (a project's TargetFramework, global.json) and PHP (composer.json): the pinned major.
  const projectFiles = (re) => (ctx.files || []).filter((f) => re.test(f)).map(read).join('\n');
  const majors = [
    ['Java', /\b(?:java|jdk)\s*(\d{1,2})(?!\d|\.\d)/i, () => (projectFiles(/(^|\/)(pom\.xml|build\.gradle(\.kts)?)$/) + read('pom.xml') + read('build.gradle') + read('build.gradle.kts')).match(/<(?:java\.version|maven\.compiler\.(?:release|source|target))>(\d+)|JavaLanguageVersion\.of\((\d+)\)|JavaVersion\.VERSION_(\d+)|sourceCompatibility\s*=\s*['"]?(\d+)|jvmToolchain\((\d+)\)/)?.slice(1).find(Boolean)],
    ['Angular', /\bangular\s*(\d{1,2})(?!\d|\.\d)/i, () => read('package.json').match(/"@angular\/core"\s*:\s*"[^"\d]*(\d+)\./)?.[1]],
    ['.NET', /\.net\s*(?:core\s*)?(\d{1,2})(?:\.\d+)?\b/i, () => projectFiles(/\.(cs|fs|vb)proj$|(^|\/)Directory\.Build\.props$/).match(/<TargetFrameworks?>net(\d+)\./)?.[1] || read('global.json').match(/"version"\s*:\s*"(\d+)\./)?.[1]],
    ['iOS', /\bios\s*(\d{2})(?!\d)/i, () => read('Package.swift').match(/\.iOS\(\.v(\d+)/)?.[1] || projectFiles(/project\.pbxproj$/).match(/IPHONEOS_DEPLOYMENT_TARGET = (\d+)/)?.[1]],
    ['minSdk', /\bminSdk(?:Version)?\b\D{0,10}(\d+)/i, () => projectFiles(/build\.gradle(\.kts)?$/).match(/minSdk(?:Version)?\s*=?\s*(\d+)/)?.[1]],
    ['Terraform', /\bterraform\s*(\d\.\d+)(?!\.?\d)/i, () => read('.terraform-version').trim().match(/^(\d\.\d+)/)?.[1] || projectFiles(/\.tf$/).match(/required_version\s*=\s*"[^"\d]*(\d\.\d+)/)?.[1]],
    ['Dart', /\bdart\s*(\d+)(?:\.\d+)?(?!\d|\.\d)/i, () => read('pubspec.yaml').match(/\bsdk:\s*["']?[>=^~\s]*(\d+)\./)?.[1]],
    ['OTP', /\b(?:erlang\/)?otp\s*(\d{2})(?!\d|\.\d)/i, () => read('rebar.config').match(/minimum_otp_vsn\s*,\s*"(\d+)/)?.[1] || read('.tool-versions').match(/^erlang\s+(\d+)/m)?.[1]],
    ['R', /\bR\s+(\d)\.\d+(?!\d|\.\d)/, () => read('DESCRIPTION').match(/\bR\s*\(\s*>=?\s*(\d)\./)?.[1]],
    ['Zig', /\bzig\s*(\d+\.\d+)(?!\.?\d)/i, () => read('build.zig.zon').match(/minimum_zig_version\s*=\s*"(\d+\.\d+)/)?.[1]],
    ['PHP', /\bphp\s*(\d\.\d+)(?!\.?\d)/i, () => { try { return JSON.parse(read('composer.json') || '{}').require?.php?.match(/(\d\.\d+)/)?.[1]; } catch { return undefined; } }],
  ];
  // "State lives in Terraform Cloud" while the backend is `s3`.
  const backend = /\bstate\b/i.test(line) && projectFiles(/\.tf$/).match(/\bbackend\s+"(\w+)"|\b(cloud)\s*\{/);
  const STATE_HOMES = { s3: /\bs3\b/i, gcs: /\bgcs\b|google cloud storage/i, azurerm: /\bazure\b/i, cloud: /terraform cloud|\bhcp\b/i, remote: /terraform cloud|\bremote\b/i, local: /\blocal\b/i, consul: /\bconsul\b/i, pg: /postgres/i };
  if (backend) {
    const have = backend[1] || backend[2];
    const says = Object.keys(STATE_HOMES).filter((k) => STATE_HOMES[k].test(line));
    if (says.length && !says.includes(have) && !FORBIDS.test(line) && !NOT_A_PIN.test(line)) return `the Terraform backend is \`${have}\``;
  }
  // "The AWS provider is pinned to 4.x" against `aws = { version = "~> 5.0" }`.
  const provider = line.match(/\b([a-z][\w-]*) provider\b\D{0,30}?(\d+)(?:\.(?:x|\d+))*/i);
  const providerPin = provider && projectFiles(/\.tf$/).match(new RegExp(`\\b${provider[1].toLowerCase()}\\s*=\\s*\\{[^}]*?version\\s*=\\s*"[^"\\d]*(\\d+)`))?.[1];
  if (providerPin && providerPin !== provider[2] && !NOT_A_PIN.test(line)) return `the ${provider[1]} provider is pinned to ${providerPin}.x, not ${provider[2]}`;
  // "The framework is Nuxt 2" while package.json has nuxt 3.12: a dependency's major version, said with its name.
  for (const [dep, major] of dependencyMajors(ctx.files || [], read)) {
    const m = dep.length >= 3 && line.match(new RegExp(`\\b${dep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+v?(\\d+)(?:\\.\\d+)*(?![\\d.]*\\w)`, 'i'));
    if (m && m[1] !== major && !NOT_A_PIN.test(line)) return `package.json has ${dep} ${major}, not ${m[1]}`;
  }
  // "We are on Scala 2.13" against build.sbt's scalaVersion 3.4.2 ("Scala 3" agrees).
  const scala = line.match(/\bscala\s*(\d+(?:\.\d+)?)(?![\d.]*\d)/i);
  const scalaPin = scala && (read('build.sbt') || read('build.sc')).match(/scalaVersion\s*:?=\s*"(\d+\.\d+)/)?.[1];
  if (scalaPin && scalaPin !== scala[1] && !scalaPin.startsWith(`${scala[1]}.`) && !NOT_A_PIN.test(line)) return `the project builds with Scala ${scalaPin}, not ${scala[1]}`;
  // "The runtime is Node 20" when the Dockerfile runs Deno or Bun and nothing pins Node.
  const nodeSaid = /\b(runtime|run(s)? on)\b/i.test(line) && line.match(/\bnode(?:\.js)?\s*v?(\d+)/i);
  const base = nodeSaid && read('Dockerfile').match(/^FROM\s+(?:--\S+\s+)*([\w./-]+)/m)?.[1];
  if (base && /deno|bun/.test(base) && !read('.nvmrc') && !(ctx.files || []).includes('package.json')) return `the Dockerfile runs ${base}, not Node`;
  for (const [name, said, pinned] of majors) {
    const m = line.match(said);
    const pin = m && pinned();
    if (pin && pin !== m[1] && !NOT_A_PIN.test(line)) return `the project pins ${name} ${pin}, not ${m[1]}`;
  }
  const ruby = line.match(/\bruby\s*(\d\.\d+)(?!\.?\d)/i);
  const rubyPin = ruby && (read('.ruby-version').trim().replace(/^ruby-/, '').match(/^(\d\.\d+)/)?.[1] || read('Gemfile').match(/^\s*ruby\s+["'][^"'\d]*(\d\.\d+)/m)?.[1] ||
    read('.tool-versions').match(/^ruby\s+(\d\.\d+)/m)?.[1] || dockerPin(read, 'ruby', true));
  if (rubyPin && rubyPin !== ruby[1] && !NOT_A_PIN.test(line)) return `the project pins Ruby ${rubyPin}, not ${ruby[1]}`;
  const go = line.match(/\bgo\s+(1\.\d+)(?!\.?\d)/i);
  const goPin = go && read('go.mod').match(/^go\s+(1\.\d+)/m)?.[1];
  if (goPin && goPin !== go[1] && !/\b(above|later|than|from|upgrad\w*|unsupported|no longer)\b/i.test(line)) return `go.mod says Go ${goPin}, not ${go[1]}`;
  // "The API listens on port 3000" when the code calls `listen(8080)`.
  const port = line.match(/\bport\s+(\d{2,5})\b/i);
  const listens = port && (git(['grep', '-h', '-o', '-E', 'listen\\(\\s*[0-9]{2,5}', '--', '.', ':!*.md', ':!*.mdc', ':!.claude'], root) || '').match(/\d{2,5}/g);
  // "port 3000 (see application.conf)": the port that file sets.
  const conf = port && line.match(/[\w./-]+\.(?:conf|ya?ml|properties|toml|ini|env)\b/)?.[0];
  const confFile = conf && (fs.existsSync(path.join(root, conf)) ? conf : (git(['ls-files', '--', `*/${path.basename(conf)}`], root) || '').split('\n')[0]);
  const set = confFile && fs.readFileSync(path.join(root, confFile), 'utf8').match(/\bport\s*[=:]\s*(\d{2,5})\b/i)?.[1];
  if (set && set !== port[1] && !/\b(not|never|instead)\b/i.test(line)) return `${conf} sets port ${set}, not ${port[1]}`;
  if (listens?.length && !listens.includes(port[1]) && !/\b(not|never|instead|default)\b/i.test(line)) return `the code listens on ${[...new Set(listens)].join(', ')}, not ${port[1]}`;
  // "We build with Rust 1.70" against rust-toolchain.toml or Cargo's rust-version.
  const rust = line.match(/\brust\s+(1\.\d+)(?!\.?\d)/i);
  const rustPin = rust && (read('rust-toolchain.toml').match(/channel\s*=\s*["'](1\.\d+)/)?.[1] || read('rust-toolchain').trim().match(/^(1\.\d+)/)?.[1] || read('Cargo.toml').match(/rust-version\s*=\s*["'](1\.\d+)/)?.[1]);
  if (rustPin && rustPin !== rust[1] && !NOT_A_PIN.test(line)) return `the project pins Rust ${rustPin}, not ${rust[1]}`;
  // "The database is Postgres 14" when the compose file runs mysql, or postgres:16.
  const db = Object.keys(DATABASES).find((d) => new RegExp(`\\b${d === 'postgres' ? 'postgres(ql)?' : d}\\b`, 'i').test(line));
  const images = db && [...read(['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'].find((f) => read(f)) || '').matchAll(/^\s*image:\s*["']?([\w./:-]+)/gm)].map((m) => m[1]);
  // No compose file: the driver in the manifest (`gem 'pg'`, `mysql2`, `psycopg`) says which database.
  if (db && !images?.length && ctx.deps?.size) {
    const DRIVERS = { postgres: /^(pg|pgx|psycopg2?(-binary)?|asyncpg|postgres|postgresql|postgrex|node-postgres|npgsql(\..*)?)$/, mysql: /^(mysql2?|mysqlclient|pymysql|myxql|mysql-connector-j(ava)?)$/, oracle: /^(ojdbc\d*|oracledb|cx_oracle|oracle\.manageddataaccess(\.core)?)$/ };
    const have = Object.keys(DRIVERS).filter((d) => [...ctx.deps].some((x) => DRIVERS[d].test(x)));
    if (have.length === 1 && have[0] !== db && DRIVERS[db] && !FORBIDS.test(line)) return `the project's database driver is for ${have[0]}, not ${db}`;
  }
  if (db && db !== 'redis' && images?.length && !images.some((i) => DATABASES[db].test(i)) && !FORBIDS.test(line)) {
    const other = Object.keys(DATABASES).find((d) => d !== 'redis' && images.some((i) => DATABASES[d].test(i)));
    if (other) return `the compose file runs ${other}, not ${db}`;
  }
  const dbVersion = db && line.match(new RegExp(`\\b${db === 'postgres' ? 'postgres(?:ql)?' : db}\\b\\D{0,15}?(\\d{1,2})(?:\\.\\d+)?\\b`, 'i'));
  const tag = dbVersion && images?.map((i) => i.match(/^[\w./-]*?([a-z]+):(\d{1,2})/)).find((m) => m && DATABASES[db].test(m[1]));
  if (tag && tag[2] !== dbVersion[1] && !NOT_A_PIN.test(line)) return `the compose file runs ${db} ${tag[2]}, not ${dbVersion[1]}`;
  // "We run Elixir 1.14", "Erlang/OTP 24 is required" against .tool-versions or mix.exs.
  const pins = [...read('.tool-versions').matchAll(/^([\w-]+)\s+v?(\d+(?:\.\d+)?)/gm)].map((m) => [m[1] === 'nodejs' ? 'node' : m[1] === 'golang' ? 'go' : m[1], m[2]]);
  const exVersion = read('mix.exs').match(/elixir:\s*"[~>=\s]*(\d+\.\d+)/)?.[1];
  if (exVersion && !pins.some(([t]) => t === 'elixir')) pins.push(['elixir', exVersion]);
  for (const [tool, have] of pins) {
    const said = line.match(new RegExp(`\\b${tool}\\b\\D{0,8}?(\\d+(?:\\.\\d+)?)(?!\\.?\\d)`, 'i'));
    if (!said || NOT_A_PIN.test(line)) continue;
    const want = said[1].includes('.') ? have.split('.').slice(0, 2).join('.') : have.split('.')[0];
    if (want !== said[1]) return `.tool-versions pins ${tool} ${have}, not ${said[1]}`;
  }
  // "The base image is golang:1.20" when the Dockerfile says FROM golang:1.22.
  for (const m of line.matchAll(/\b([a-z][\w.-]*):(\d+(?:\.\d+)*)/g)) {
    const from = read('Dockerfile').match(new RegExp(`^\\s*FROM\\s+(?:[\\w.-]+/)*${m[1]}:(\\d+(?:\\.\\d+)*)`, 'im'))?.[1];
    if (from && !from.startsWith(m[2]) && !NOT_A_PIN.test(line)) return `the Dockerfile uses ${m[1]}:${from}, not ${m[1]}:${m[2]}`;
  }
  // "See CONTRIBUTING.md": a top-level doc named without backticks that the repo doesn't have.
  for (const m of line.replace(/`[^`]*`/g, ' ').matchAll(/\b([A-Z][A-Z_]{3,}\.md)\b/g)) {
    if (ctx.files?.length && !ctx.files.some((f) => path.basename(f) === m[1]) && !/\b(writ\w*|creat\w*|add|will|new)\b/i.test(line)) return `there is no ${m[1]} in the repo`;
  }
  const node = line.match(/\bnode(?:\.js)?\s*(?:v|version\s*)?(\d{1,2})(?:\.\d+)*(?!\d|\.\d|\s*\+)/i);
  const pinned = node && (nodePin(root) || dockerPin(read, 'node')?.split('.')[0]);
  // "Requires Node 16" against a pin of 22. Not a line about other versions ("below Node 20 is unsupported", "upgrade from Node 16").
  if (pinned && pinned !== node[1] && !NOT_A_PIN.test(line)) return `the project pins Node ${pinned}, not ${node[1]}`;
  // "Tests live in src/tests/unit": a path written without backticks, in a folder that exists, that is gone.
  // Two slashes at least: "client/server" or "and/or" is a phrase, not a path.
  for (const m of line.replace(/`[^`]*`/g, ' ').matchAll(/(?:^|[\s(])((?:[\w-]+\/){2,}[\w.-]+)\/?(?=[\s).,;:]|$)/g)) {
    const p = m[1];
    if (/^https?$|\.\.|[*?{}<>]/.test(p) || /\b(writ(es|ten)|generat\w*|outputs?|creat(e|es|ed)|will|planned|new|add|e\.g\.|for example|such as|like)\b/i.test(line)) continue;
    const top = path.join(root, p.split('/')[0]);
    if (fs.existsSync(top) && fs.statSync(top).isDirectory() && !fs.existsSync(path.join(root, p)) && !ignored(root, p)) return `\`${p}\` no longer exists`;
  }
  if (ctx.deps?.size && !FORBIDS.test(line)) {
    for (const group of ALTERNATIVES) {
      const named = group.find((t) => new RegExp(`\\b${t}\\b`, 'i').test(line));
      const used = group.filter((t) => ctx.deps.has(t));
      if (named && !ctx.deps.has(named) && used.length && !used.some((t) => new RegExp(`\\b${t}\\b`, 'i').test(line))) return `the project's manifests have ${used.join(', ')}, not ${named}`;
    }
  }
  return toolClaim(line, ctx.corpus) || deniedTool(line, ctx.corpus) || deniedJob(line, ctx.corpus);
}
// The version a Dockerfile's base image pins: `FROM ruby:3.2-slim`, `FROM python:3.12`, `FROM node:20-alpine`.
// `minor`: only a pin with a minor version counts (`python:3` says nothing against "Python 3.11").
function dockerPin(read, image, minor = false) {
  return read('Dockerfile').match(new RegExp(`^\\s*FROM\\s+(?:[\\w.-]+/)*${image}:(\\d+${minor ? '\\.\\d+' : '(?:\\.\\d+)?'})`, 'im'))?.[1] || null;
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
    // A Deno or other project with no package.json at all: no npm script can run.
    if (ctx.files?.length && !ctx.files.some((f) => /(^|\/)package\.json$/.test(f)) && !FORBIDS.test(ctx.line || '')) return `there is no package.json in this project`;
    // The script may live in a package the line names ("run `pnpm dev` in `apps/web`").
    const has = (dir) => { const scripts = nearestPackageScripts(root, dir); return !scripts || name in scripts; };
    if (!has(fileDir) && !(ctx.dirs || []).some((d) => has(path.join(root, d)))) return `there is no \`${name}\` script in package.json`;
    return null;
  }
  const make = token.match(/^make\s+([\w.-]+)/);
  if (make && ctx.targets && !ctx.targets.has(make[1])) return `there is no \`${make[1]}\` target in the Makefile`;
  const just = token.match(/^just\s+([\w-]+)/);
  if (just && ctx.recipes && !ctx.recipes.has(just[1])) return `there is no \`${just[1]}\` recipe in the justfile`;
  // `deno task test` against deno.json's tasks.
  const denoTask = token.match(/^deno\s+task\s+([\w:-]+)/);
  if (denoTask) {
    const tasks = (() => { try { return Object.keys(JSON.parse(fs.readFileSync(path.join(root, fs.existsSync(path.join(root, 'deno.json')) ? 'deno.json' : 'deno.jsonc'), 'utf8')).tasks || {}); } catch { return null; } })();
    if (tasks && !tasks.includes(denoTask[1])) return `there is no \`${denoTask[1]}\` task in deno.json`;
  }
  const task = token.match(/^task\s+([\w:-]+)/);
  if (task && ctx.tasks && !ctx.tasks.has(task[1])) return `there is no \`${task[1]}\` task in the Taskfile`;
  const comp = token.match(/^composer\s+(?:run(?:-script)?\s+)?([\w:-]+)/);
  if (comp && ctx.composerScripts && !COMPOSER_BUILTINS.has(comp[1]) && !ctx.composerScripts.has(comp[1])) return `there is no \`${comp[1]}\` script in composer.json`;
  const words = token.split(/\s+/);
  // `cargo xtask ci` in a repo with no Cargo.toml: the tool has nothing to work on.
  const manifest = MANIFEST_OF[words[0]];
  // `poetry install` in a project locked with uv: the other tool's lockfile is the one kept.
  const PY_LOCKS = { uv: 'uv.lock', poetry: 'poetry.lock', pipenv: 'Pipfile.lock', pdm: 'pdm.lock' };
  const lockedWith = ctx.files && Object.keys(PY_LOCKS).filter((t) => ctx.files.includes(PY_LOCKS[t]));
  if (PY_LOCKS[words[0]] && lockedWith?.length === 1 && lockedWith[0] !== words[0] && !FORBIDS.test(ctx.line || '')) return `the project is locked with ${lockedWith[0]} (${PY_LOCKS[lockedWith[0]]}), not ${words[0]}`;
  if (manifest && words.length > 1 && ctx.files && !ctx.files.some((f) => manifest.test(path.basename(f)))) return `there is no ${({ make: 'Makefile', just: 'justfile', tox: 'tox.ini' })[words[0]] || manifest.source.replace(/\\|\^|\$/g, '').split('|')[0]} in the repo for \`${words[0]}\``;
  // `docker compose up api` when the compose file has no `api` service.
  const compose = token.match(/^docker[ -]compose\s+(?:up|run|start|restart|logs|exec|build)\s+(?:-\S+\s+)*([\w.-]+)/);
  const services = compose && composeServices(root);
  if (services && !services.includes(compose[1])) return `the compose file has no \`${compose[1]}\` service (it has ${services.map((x) => `\`${x}\``).join(', ')})`;
  // A path given to a command (`pytest tests/integration`) that is gone.
  // `go test ./internal/legacy/...` is the folder `internal/legacy`.
  if (words.length > 1 && !/^(git|cd|echo|grep|rg|find|ls|curl|wget|ssh|scp|docker)$/.test(words[0])) {
    for (const arg of words.slice(1).map((w) => w.replace(/\/\.\.\.$/, '')).filter((w) => !w.startsWith('-') && w.includes('/') && !/\.\.\.|[*?{}$<>]/.test(w))) {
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
  // `python manage.py test billing`: a Django app (a folder) that isn't there.
  const app = token.match(/\bmanage\.py\s+test\s+([a-z_]\w*)/);
  if (app && ctx.files?.length && !ctx.files.some((f) => f.startsWith(`${app[1]}/`) || f.includes(`/${app[1]}/`))) return `there is no \`${app[1]}\` app to test`;
  // `@/lib/types`: the import alias for `src/` (or the root), with the usual extensions.
  const alias = token.match(/^@\/([\w./-]+)$/);
  if (alias && ctx.files?.some((f) => CODE_FILE.test(f))) {
    const exists = ['src/', ''].some((d) => ['', '.ts', '.tsx', '.js', '.jsx', '.d.ts', '/index.ts', '/index.tsx', '/index.js'].some((e) => fs.existsSync(path.join(root, `${d}${alias[1]}${e}`))));
    if (!exists) return `\`${token}\` (\`src/${alias[1]}\`) no longer exists`;
  }
  // `UserService`, `LEGACY_API_URL`: an app class or a setting the line says the code has, that no code names.
  const named = token.match(/^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)*(?:Service|Controller|Repository|Repo|Manager|Handler|Store|Factory|Helper)$|^[A-Z][A-Z0-9]+(?:_[A-Z0-9]+){2,}$/);
  if (named && ctx.files?.some((f) => CODE_FILE.test(f)) && git(['grep', '-q', '-w', '-F', token, '--', '.', ':!*.md', ':!*.mdc', ':!.claude'], root) === null &&
    !/\b(add|create|introduc\w*|will|new|planned|e\.g\.|for example|such as|like)\b/i.test(ctx.line || '')) return `\`${token}\` isn't in the code`;
  // `formatMoney()` that no code defines or calls any more.
  const fn = token.match(/^([A-Za-z_$][\w$]*[?!]?)\(\)$/) || token.match(/^([a-z_]\w*[?!])$/) || token.match(/^([a-z_][\w?!]*)\/\d$/) || token.match(/^[a-z_]\w*:([a-z_]\w*)\/\d$/) || token.match(/^[A-Z]\w*[#.]([a-z_]\w*[?!]?)(?:\(\))?$/) || token.match(/^([a-z]+(?:_[a-z0-9]+)+|[a-z]+(?:[A-Z][a-z0-9]*)+)$/);
  // "… by `send_invoice()` in `shop/orders/tasks.py`": the file the line names, which doesn't have it.
  // `OrderService#submit` with no file named: the class's own file (`OrderService.java`, `order_service.rb`).
  const cls = token.match(/^([A-Z]\w*)[#.]/)?.[1];
  const snake = cls?.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  // Angular and Nest name the file `cart.service.ts` or `cart-service.ts`.
  const homeNames = cls ? [cls, snake, snake.replace(/_(service|component|controller|module|pipe|guard|directive|store|repository|resolver)$/, '.$1'), snake.replace(/_/g, '-')] : [];
  const home = fn && (backticked(ctx.line || '').find((t) => t !== token && /\.\w+$/.test(t) && fs.existsSync(path.join(root, t))) ||
    (cls && (ctx.files || []).filter((f) => CODE_FILE.test(f) && homeNames.includes(path.basename(f).replace(/\.\w+$/, ''))).length === 1 && ctx.files.find((f) => CODE_FILE.test(f) && homeNames.includes(path.basename(f).replace(/\.\w+$/, '')))));
  if (home && !fs.readFileSync(path.join(root, home), 'utf8').includes(fn[1])) return `\`${home}\` has no \`${fn[1]}\``;
  // Only a name the code once had (git history): "use `render()` from Testing Library" names a library call, not one removed.
  if (fn && token.endsWith('()') && fn[1].length >= 4 && ctx.files?.some((f) => CODE_FILE.test(f)) && git(['grep', '-q', '-w', '-F', fn[1], '--', '.', ':!*.md', ':!*.mdc', ':!.claude'], root) === null &&
    git(['log', '-S', fn[1], '--format=%h', '-n', '1', '--', '.', ':!*.md', ':!*.mdc', ':!.claude'], root)) {
    return `\`${fn[1]}\` isn't in the code any more`;
  }
  if (looksLikePath(token, root)) {
    // `migrations/NNNN_name.sql` is a pattern to follow, and "reports are written to `report.json`" names an output.
    if (/(^|[\/_.-])(N{3,}|X{3,}|YYYY|<[^>]*>|\{[^}]*\})(?=[\/_.-]|$)|(^|[\/_-])(name|example|your[\w-]*)\.\w+$/.test(token)) return null;
    if (/\b(writ(es|ten|ing)|generat\w*|outputs?|creat(e|es|ed)|produc\w*|emit\w*|saved?|will be|placeholder|e\.g\.|for example|such as)\b/i.test(ctx.line || '')) return null;
    // "Never add a `build.rs`": a file the line forbids making, not one it points at.
    if (FORBIDS.test(ctx.line || '') && /\b(add|create|introduce|make|commit)\b/i.test(ctx.line || '')) return null;
    // "Copy `x.dist` to `x`": the copy is made by following the line.
    if (new RegExp(`\\b(copy|cp|rename|move|mv)\\b.*\\bto\\s+\x60${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\x60`, 'i').test(ctx.line || '')) return null;
    const clean = token.replace(/^\.\//, '').replace(/\/$/, '').replace(/:\d+$/, '');
    if (fs.existsSync(path.join(fileDir, clean)) || fs.existsSync(path.join(root, clean))) return null;
    if (ignored(root, clean)) return null; // `dist/`, `.env`: made by a build or kept out of git, not gone
    const base = path.basename(clean);
    const moved = ctx.files.filter((f) => path.basename(f) === base).slice(0, 3);
    if (!clean.includes('/') && moved.length && !/\b(at|in) the (repo(sitory)?|project)? ?root\b/i.test(ctx.line || '')) return null; // a bare `tsconfig.json` means the one in its folder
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
// "If we ever add `src/workers/`…": a line about what might come, not what is there.
const HYPOTHETICAL = /\b(if|when|once|in case|should)\s+(we|you|someone)\s+(ever|later|eventually|one day)\b|\bif\s+(we|you)\s+ever\b|\b(should|could|might)\s+(we|you)\b|\bsomeday\b|\b(were|had) (we|you) to\b|\bif (we|you) (were|had) to\b|\b(provided|assuming|supposing)( that)? (we|you|a|an|the)\b|\b(in the event|if|when|once|in case|unless)( that)? (we|you) (add|introduce|create|need|move|switch|adopt|get|go|ever)\b|\bshould [\w.-]+ (ever|come back|return)\b/i;
const SAYS_GONE = /\b(removed|deleted|no longer|dropped|gone|deprecated|retired|formerly|previously|used to)\b/i;
const MAX_INSTRUCTION_LINES = 200; // Claude Code's memory docs suggest staying under about 200 lines

// Hand-written instruction lines that point at things the code no longer has.
export function scanInstructions(root) {
  const findings = [];
  const files = trackedFiles(root);
  const ctx = { pm: packageManager(root), targets: makeTargets(root), recipes: justRecipes(root), tasks: taskNames(root), composerScripts: composerScripts(root), files, deps: projectWords(root), corpus: projectCorpus(root, files) };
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
      const saysGone = SAYS_GONE.test(line) || HYPOTHETICAL.test(line);
      for (const token of saysGone ? [] : backticked(line).filter((t) => !rejected(line, t))) {
        const reason = staleReason(root, token, fileDir, lineCtx);
        if (reason) { findings.push({ kind: 'stale', where, text: line.trim(), detail: reason }); break; }
      }
      // A plain-text package manager mention that contradicts the lockfile.
      if (ctx.pm && !findings.some((f) => f.where === where)) {
        // "Dependencies are installed with bun" against a yarn.lock, too.
        const other = line.match(/\b(npm (?:install|ci|run|test)|yarn (?:install|add|run)|pnpm (?:install|add|run)|bun (?:install|add))\b/) ||
          line.match(/\b(?:install(?:ed|s)?|managed|added)\s+(?:with|using|via|through)\s+(npm|yarn|pnpm|bun)\b/i);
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
      // Only a line that tells Claude what to do ("Run…", "Never…"), not one that describes ("Copy lives in `web/copy`").
      // A setup step that names files in one folder ("Copy `config/x.dist` to `config/x`") is for everyone.
      if (ROOT_FILES.has(file) && !/^\s*[|#]/.test(line) && !/^\s*[-*]?\s*(copy|cp|duplicate|rename|create|symlink|link)\b|\b(on first run|after cloning|first time)\b/i.test(line) && /\b(always|never|don'?t|do not|must|should|use|run|prefer|avoid|keep|make sure|before|after)\b/i.test(line)) {
        const pointsAtCode = backticked(line).some((t) => /^[\w$#.]+(\(\)|\/\d)$/.test(t));
        const dir = !pointsAtCode && !HYPOTHETICAL.test(line) && sharedFolder(backticked(line).filter((t) => looksLikePath(t, root)));
        if (dir && !/^(config|conf|etc|bin|scripts?|tools|\.github|\.circleci|docs?)$/.test(dir)) {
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
      const versions = (t) => (t.match(/\d+(?:\.\d+)*/g) || []).join(' ');
      const dup = alike && negated(alike.text) === negated(words) && versions(alike.text) === versions(words) && alike;
      const rel = !dup && (alike ? { s: alike, r: { kind: 'contradicts', token: versions(alike.text) !== versions(words) ? `the version (${versions(alike.text)} vs ${versions(words)})` : 'not' } } : near.map((s) => ({ s, r: relation(words, s.text, ctx.deps) })).find((x) => x.r));
      if (dup) findings.push({ kind: 'duplicate', where, text: words, detail: `says the same as ${dup.where}` });
      // "Java 17" against "Java 21" when the project pins 21: the stale one is already reported, so no contradiction.
      else if (rel?.r.kind === 'contradicts' && findings.some((f) => f.kind === 'stale' && [where, rel.s.where].includes(f.where))) { /* reported as stale */ }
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
  const ctx = { pm: packageManager(root), targets: makeTargets(root), recipes: justRecipes(root), files: trackedFiles(root), allFiles: projectFiles(root), deps: projectWords(root), lineMentions: () => true };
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

import { shellUnits, normalizeCommand } from './shell.mjs';
export { shellUnits, normalizeCommand };

// The simple commands a shell line runs, each as one normalized string.
export function commandSegments(command) {
  return shellUnits(command).map((u) => u.text);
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
    if (w === '--') {
      if (/^(npm|pnpm|yarn|bun)$/.test(pos[0])) continue; // `npm run e2e -- --grep x` passes the flags on to the script
      pos.push(...words.slice(i + 1)); // `rg -- --no-verify`: operands, not flags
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

// ---------- files a shell line writes ----------

// A runner in front (`npx prettier`, `pnpm exec eslint`, `uv run black`, `python -m black`) runs the tool itself.
const RUNNER_WORDS = /^(npx|bunx|pnpx)$/;
function stripRunner(words) {
  let w = words;
  for (let guard = 0; guard < 3; guard++) {
    if (RUNNER_WORDS.test(w[0])) { w = w.slice(1); while (w[0]?.startsWith('-')) w = w.slice(1); continue; }
    if ((/^(pnpm|yarn|npm|bun)$/.test(w[0]) && /^(exec|dlx|x)$/.test(w[1])) || (/^(uv|poetry|pipenv|pdm|hatch|rye)$/.test(w[0]) && w[1] === 'run') || (w[0] === 'bundle' && w[1] === 'exec')) { w = w.slice(2); if (w[0] === '--') w = w.slice(1); continue; }
    if (/^python[\d.]*$/.test(w[0]) && w[1] === '-m') { w = w.slice(2); continue; }
    break;
  }
  return w;
}
// Options and operands of one command, from its words (a quoted path with spaces stays one word).
function wordParts(rawWords) {
  const words = stripRunner(rawWords);
  const pos = [];
  const flags = new Set();
  let options = true;
  for (const w of words) {
    if (options && w === '--') { options = false; continue; }
    if (options && w.length > 1 && w.startsWith('-') && !/\s/.test(w)) {
      const f = w.split('=')[0];
      // `-rf` is `-r -f`; the whole word is kept too, for single-dash long flags (`terraform fmt -check`).
      if (/^-[A-Za-z]{2,}$/.test(f)) for (const c of f.slice(1)) flags.add(`-${c}`);
      flags.add(f);
      if (w !== f) flags.add(w);
    } else pos.push(w);
  }
  return { pos, flags };
}
const valueOf = (words, names) => {
  for (let i = 0; i < words.length; i++) {
    for (const n of names) {
      if (words[i] === n) return words[i + 1];
      if (n.startsWith('--') && words[i].startsWith(`${n}=`)) return words[i].slice(n.length + 1);
      if (!n.startsWith('--') && words[i].startsWith(n) && words[i].length > n.length && /^-[a-zA-Z]$/.test(n)) return words[i].slice(n.length);
    }
  }
  return undefined;
};
// A path a command names, from the folder that command runs in.
const from = (u, t) => (t.startsWith('/') || !u.cwd ? t : path.posix.join(u.cwd, t));

const WRITES_ALL = /^(rm|rmdir|unlink|truncate|touch|chmod|chown|mv|tee|mkdir|shred)$/;
const WRITES_LAST = /^(cp|ln|install|rsync)$/; // `cp src/generated/a.ts /tmp/` only reads src/generated
const WRITE_REDIRECT = /^(>|>>|>\||&>|&>>|<>)$/;
// An inline script that writes (`python3 -c "open('f','w')…"`, `node -e "fs.writeFileSync('f')"`, a heredoc script):
// the paths it names.
const INLINE_WRITES = /\bopen\([^)]*['"][wax]\+?b?['"]|write(?:File|FileSync|TextFile|TextFileSync|_text|_bytes)|File\.(write|delete|open\([^)]*['"]w)|file_put_contents|unlink|rmSync|rmdir|rename|remove\(|shutil\.|truncate|appendFile|copyFile|fopen\([^)]*['"][wa]/;
const INTERPRETER = /^(python[\d.]*|node|perl|ruby|deno|bun|php|tsx|ts-node)$/;
const FORMATTER_WRITES = (pos, flags) => !flags.has('--check') && !flags.has('--diff') && !flags.has('--dry-run') && !flags.has('-l') && (flags.has('--write') || flags.has('--fix') || (flags.has('-w') && /^(prettier|gofmt|goimports|shfmt)$/.test(pos[0])) ||
  /^(black|isort|autopep8)$/.test(pos[0]) || (pos[0] === 'ruff' && pos[1] === 'format') || (pos[0] === 'cargo' && pos[1] === 'fmt'));
// The files a patch changes (`+++ b/src/a.ts`, and `--- a/src/a.ts` for one it deletes).
const patchTargets = (text) => [...String(text || '').matchAll(/^(?:\+\+\+|---) (?:[ab]\/)?(\S+)/gm)].map((m) => m[1]).filter((f) => f !== '/dev/null');

// Files a shell line writes, moves or deletes, from where the line starts. `read(file)` gives a patch file's text.
// `npm run format` writes what its script writes (see withScripts), run from that package's folder (`cd web && prettier -w src`).
const BUILTIN = /^(install|i|ci|add|remove|rm|uninstall|update|up|upgrade|init|create|exec|dlx|x|link|publish|pack|outdated|audit|why|info|view|list|ls|config|cache|login|logout|whoami|version|help)$/;
// A Makefile target's or justfile recipe's lines (the first target when none is named), without `@`/`-` prefixes.
function recipeLines(text, name) {
  const lines = String(text || '').split('\n');
  let at = name ? lines.findIndex((l) => new RegExp(`^@?${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s+[^:=\\n]*)?\\s*:(?!=)`).test(l))
    : lines.findIndex((l) => /^[A-Za-z0-9_-][\w.-]*\s*:(?!=)/.test(l));
  if (at < 0) return null;
  const out = [];
  for (at++; at < lines.length && /^(\t| {2,})|^\s*$/.test(lines[at]); at++) if (lines[at].trim()) out.push(lines[at].trim().replace(/^[@-]+/, ''));
  return out.join('\n');
}

// What a command runs through the project's own scripts, `depth` levels down: package scripts (`npm run format`,
// `pnpm format`), Make targets, just recipes and shell script files (`sh scripts/setup.sh`, `./setup.sh`).
export function withScripts(command, read, depth = 2) {
  const bodies = [];
  for (const u of shellUnits(command)) {
    if (u.cwd === null) continue;
    const at = (f) => path.join(u.cwd || '.', f);
    const [tool, a, b] = u.words;
    const target = u.words.slice(1).find((w) => !w.startsWith('-') && !w.includes('='));
    let body = null;
    try {
      if (/^(npm|pnpm|yarn|bun)$/.test(tool)) {
        const name = a === 'run' || a === 'run-script' ? b : tool === 'npm' ? (/^(test|start|stop|restart)$/.test(a) ? a : null) : a && !a.startsWith('-') && !BUILTIN.test(a) ? a : null;
        body = name ? JSON.parse(read(at('package.json')) || '{}').scripts?.[name] : null;
      } else if (tool === 'turbo' && a === 'run' && b) body = JSON.parse(read(at('package.json')) || '{}').scripts?.[b];
      else if (tool === 'make' && !u.words.some((w) => /^-[Cf]$|^--(directory|file)|^-[a-zA-Z]*n[a-zA-Z]*$|^--(dry-run|just-print|recon)$/.test(w))) body = recipeLines(read(at('Makefile')) || read(at('makefile')), target);
      else if (tool === 'just') body = recipeLines(['justfile', 'Justfile', '.justfile'].map((f) => read(at(f))).find(Boolean), target);
      else if (/^(sh|bash|zsh|source|\.)$/.test(tool) && target && !/[<$]/.test(target) && !u.words.some((w) => /^-[a-z]*c$/.test(w))) body = read(at(target));
      else if (/^\.\/[\w./-]+\.sh$/.test(tool)) body = read(at(tool));
    } catch { /* not JSON */ }
    if (typeof body === 'string' && body && body.length < 20000) bodies.push(u.cwd ? `cd ${JSON.stringify(u.cwd)} && ${body}` : body);
  }
  if (!bodies.length) return command;
  const inner = bodies.join('\n');
  return `${command}\n${depth > 1 ? withScripts(inner, read, depth - 1) : inner}`;
}

// `ln -s src/generated g && rm -rf g/`: a link made earlier in the line stands for what it points at.
function noteLink(links, prog, flags, args) {
  if (prog === 'ln' && [...flags].some((f) => /^-[a-zA-Z]*s/.test(f) || f === '--symbolic') && args.length >= 2) links[args.at(-1).replace(/\/+$/, '')] = args[0].replace(/\/+$/, '');
}
function followLink(links, t) {
  const c = String(t).replace(/\/+$/, '');
  const link = Object.keys(links).find((l) => c === l || c.startsWith(`${l}/`));
  return link ? links[link] + c.slice(link.length) : t;
}
export function bashWriteTargets(command, { read = () => '' } = {}) {
  command = withScripts(command, read);
  const out = [];
  const links = {};
  for (const u of shellUnits(command)) {
    for (const r of u.redirs) if (WRITE_REDIRECT.test(r.op) && !/^&?\d+$/.test(r.target)) out.push(from(u, r.target));
    const { pos, flags } = wordParts(u.words);
    const prog = (pos[0] || '').replace(/^.*\//, '');
    const args = pos.slice(1).filter(Boolean);
    noteLink(links, prog, flags, args);
    const add = (...ts) => out.push(...ts.filter(Boolean).map((t) => from(u, followLink(links, t))));
    if (rsyncDryRun(prog, flags)) continue;
    if (WRITES_ALL.test(prog)) add(...args);
    // `ln -sf ../app.ts src/generated/a.ts` writes the link itself: judged as written, not followed to its source.
    else if (prog === 'ln' && args.length > 1) out.push(from(u, args.at(-1)));
    else if (WRITES_LAST.test(prog) && args.length > 1) add(args[args.length - 1]);
    // The first argument is the script (`sed -i 's/a/b/' f`, `perl -pi -e '…' f`), the rest are files.
    else if ((prog === 'sed' || prog === 'perl') && [...flags].some((f) => f.startsWith('-i') || f === '--in-place' || (prog === 'perl' && /^-[a-z]*i/.test(f)))) add(...args.slice(1));
    else if (prog === 'git' && ['rm', 'mv', 'checkout', 'restore'].includes(args[0]) && !indexOnly(args[0], flags)) add(...args.slice(1));
    // `git apply x.patch`, `git am < x.patch`, `cat x.patch | git apply`: the files the patch changes. Not `--check`/`--stat`, which only read.
    else if (prog === 'git' && /^(apply|am)$/.test(args[0]) && ![...flags].some((f) => /^--(check|stat|numstat|summary)$/.test(f))) {
      for (const f of [...args.slice(1), ...(u.fedBy || []), ...u.redirs.filter((r) => r.op === '<').map((r) => r.target)]) add(...patchTargets(read(from(u, f))));
      add(...patchTargets(u.heredoc), ...(u.diffPaths || []));
    }
    else if (prog === 'patch' && !flags.has('--dry-run')) {
      const input = valueOf(u.words, ['-i', '--input']) || u.redirs.find((r) => r.op === '<')?.target;
      add(...(input ? patchTargets(read(from(u, input))) : []), ...(args[0] && args[0] !== input ? [args[0]] : []), ...patchTargets(u.heredoc), ...(u.fedBy || []).flatMap((f) => patchTargets(read(from(u, f)))), ...(u.diffPaths || []));
    }
    else if (prog === 'awk' && args[0] === 'inplace') add(...args.slice(2)); // gawk -i inplace '…' f
    // `find … -delete`: bashRecursiveTargets (only what it matches).
    else if (prog === 'sponge') add(...args); // `sed … f | sponge f`
    else if (prog === 'clang-format' && flags.has('-i')) add(...args);
    else if (prog === 'dd') add(...args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3)));
    // `vim -c "%s/a/b/g|wq" f`, `ex +wq f`: an editor run with a write command writes its files.
    else if (/^(vim?|nvim|ex)$/.test(prog) && u.words.some((w, i) => (/^-[a-z]*c$|^--cmd$/.test(u.words[i - 1]) || w.startsWith('+')) && /(^|[|:+])\s*(w|wq|x|wa|wqa|xa|write|update|sav\w*)!?(\s|$|\|)/.test(w))) {
      add(...u.words.slice(1).filter((w, i) => !w.startsWith('-') && !w.startsWith('+') && !/^-[a-z]*c$|^--cmd$/.test(u.words[i])));
    }
    else if (prog === 'curl') add(valueOf(u.words, ['-o', '--output']));
    else if (prog === 'wget') add(valueOf(u.words, ['-O', '--output-document']), valueOf(u.words, ['-P', '--directory-prefix']));
    else if (prog === 'tar' && (flags.has('-x') || /^[a-z]*x/.test(args[0] || ''))) add(valueOf(u.words, ['-C', '--directory']) || '.');
    else if (prog === 'unzip') add(valueOf(u.words, ['-d']) || '.');
    else if (FORMATTER_WRITES([prog, ...args], flags)) add(...args);
    else if (INTERPRETER.test(prog)) {
      // `python3 -c "…"`, `node -e "…"`, `ruby -e`, `php -r`, `deno eval "…"`, or a script on stdin (`python3 - <<'EOF'`).
      const inline = valueOf(u.words, ['-c', '-e', '--eval', '-p', '-r']) ?? (prog === 'deno' && args[0] === 'eval' ? args[1] : undefined);
      const stdin = (!args.length || args[0] === '-') ? u.heredoc ?? u.herestring : null;
      for (const script of [inline, stdin].filter(Boolean)) {
        if (INLINE_WRITES.test(script)) add(...[...script.matchAll(/['"]([\w.\/-]+\/[\w.\/-]*|[\w-]+\.\w+)['"]/g)].map((m) => m[1]));
      }
    }
  }
  return [...new Set(out.filter((t) => t && !/^\/dev\//.test(t) && !/^[$&]/.test(t) && !t.includes('$(')))];
}

// What a shell line moves away or deletes, whole folders included: the sources of `mv` and `git mv`, the
// operands of `rm`, `rmdir` and `git rm`. Not a destination: `mv helpers.ts src/` doesn't move `src/`.
// `git restore --staged f` and `git rm --cached f` unstage or untrack: the file on disk stays as it is.
const indexOnly = (op, flags) => (op === 'restore' && (flags.has('--staged') || flags.has('-S')) && !flags.has('--worktree') && !flags.has('-W')) || (op === 'rm' && flags.has('--cached'));
export function bashRemovedSources(command) {
  const out = [];
  for (const u of shellUnits(command)) {
    const { pos, flags } = wordParts(u.words);
    const git = pos[0] === 'git';
    const op = git ? pos[1] : pos[0];
    if (git && indexOnly(op, flags)) continue;
    const args = pos.slice(git ? 2 : 1).filter(Boolean);
    if (['rm', 'rmdir'].includes(op) && (!git || op === 'rm')) out.push(...args.map((a) => from(u, a)));
    else if (op === 'mv') out.push(...args.slice(0, -1).map((a) => from(u, a)));
  }
  return out;
}

// `rsync -n …`, `rsync --dry-run …`: shows what it would write, writes nothing.
const rsyncDryRun = (prog, flags) => prog === 'rsync' && (flags.has('--dry-run') || [...flags].some((f) => /^-[a-zA-Z]*n/.test(f) && !f.startsWith('--')));

// What `cp`, `mv`, `ln`, `install`, `rsync` and `git mv` copy or move, and where, one command at a time.
export function bashCopySources(command) {
  const out = [];
  for (const u of shellUnits(command)) {
    const { pos, flags } = wordParts(u.words);
    if (rsyncDryRun(pos[0], flags)) continue;
    const args = pos.slice(pos[0] === 'git' ? 2 : 1).filter(Boolean);
    if (args.length > 1 && (WRITES_LAST.test(pos[0] || '') || pos[0] === 'mv' || (pos[0] === 'git' && pos[1] === 'mv'))) {
      out.push({ dest: from(u, args[args.length - 1]), sources: args.slice(0, -1).map((a) => from(u, a)) });
    }
  }
  return out;
}

// Folders a line works through recursively, so every file under them counts as touched: `rm -r`, `find … -delete`,
// `git clean`, `git checkout|restore -- dir`, a formatter or fixer on a folder (`prettier -w src`, `black .`,
// `eslint --fix .`), `chmod -R`, an archive unpacked into one.
export function bashRecursiveTargets(command, { read = () => '' } = {}) {
  command = withScripts(command, read);
  const out = [];
  const links = {};
  for (const u of shellUnits(command)) {
    const { pos, flags } = wordParts(u.words);
    const prog = (pos[0] || '').replace(/^.*\//, '');
    const args = pos.slice(1).filter(Boolean);
    noteLink(links, prog, flags, args);
    const add = (...ts) => out.push(...ts.filter(Boolean).map((t) => from(u, followLink(links, t))));
    const recursive = flags.has('-r') || flags.has('-R') || flags.has('--recursive');
    if ((prog === 'rm' && recursive) || prog === 'rmdir' || ((prog === 'chmod' || prog === 'chown' || prog === 'chgrp') && recursive)) add(...args.slice(prog === 'rm' || prog === 'rmdir' ? 0 : 1));
    else if (prog === 'find' && u.words.some((w) => /^-delete$/.test(w))) {
      // `find . -name .DS_Store -delete` touches only what it matches: those files, not the whole tree.
      const start = args[0] && !args[0].startsWith('-') ? args[0] : '.';
      const name = valueOf(u.words, ['-name', '-iname']);
      const where = valueOf(u.words, ['-path', '-wholename', '-ipath']);
      if (name || where) out.push(from(u, where ? where.replace(/^\.\//, '') : `${start === '.' ? '' : `${start.replace(/\/$/, '')}/`}**/${name}`));
      else add(start);
    }
    else if (prog === 'git' && ['checkout', 'restore', 'rm'].includes(args[0]) && (args[0] !== 'rm' || recursive) && !indexOnly(args[0], flags)) add(...args.slice(1).filter((a) => !/^[\w.-]*[~^]\d*$|^HEAD/.test(a)));
    else if (prog === 'git' && args[0] === 'clean' && !flags.has('-n') && !flags.has('--dry-run')) add(...(args.length > 1 ? args.slice(1) : ['.']));
    // `git reset --hard`: every tracked file goes back to the commit.
    else if (prog === 'git' && args[0] === 'reset' && ['--hard', '--merge', '--keep'].some((f) => flags.has(f))) add('.');
    // `go fmt ./...`: the packages under it.
    else if (prog === 'go' && (args[0] === 'fmt' || (args[0] === 'mod' && args[1] === 'tidy'))) add(...(args[0] === 'fmt' && args.length > 1 ? args.slice(1).map((a) => a.replace(/\/?\.\.\.$/, '') || '.') : ['.']));
    // Codemods rewrite every file under their paths: `jscodeshift -t t.js src`, `fastmod a b src`, `sd a b f`,
    // `codemod -d src a b`, `comby a b -i -d src`. Not their dry runs.
    else if (prog === 'jscodeshift' && !flags.has('-d') && !flags.has('--dry')) add(...args.filter((a) => a !== valueOf(u.words, ['-t', '--transform'])));
    else if (prog === 'fastmod' || prog === 'sd') add(...(args.length > 2 ? args.slice(2) : prog === 'fastmod' ? ['.'] : []));
    else if (prog === 'codemod' || (prog === 'comby' && flags.has('-i'))) add(valueOf(u.words, ['-d', '--directory']) || '.');
    // Formatters that rewrite the whole project unless given paths: `cargo fmt`, `dprint fmt`, `mix format`,
    // `terraform fmt -recursive`, `rubocop -A`, `standard --fix`. Not their checks.
    // Formatters with their own write flag: `stylua .`, `ktlint -F src`, `swift-format -i -r src`; `pre-commit run --all-files`.
    else if (prog === 'stylua' && !flags.has('--check')) add(...(args.length ? args : ['.']));
    else if (prog === 'ktlint' && (flags.has('-F') || flags.has('--format'))) add(...(args.length ? args.filter((a) => !a.startsWith('*')) : ['.']));
    else if (prog === 'swift-format' && (flags.has('-i') || flags.has('--in-place'))) add(...args.filter((a) => a !== 'format'));
    else if (prog === 'pre-commit' && args[0] === 'run' && flags.has('--all-files')) add('.');
    // `git stash pop`: whatever the stash changed, anywhere.
    else if (prog === 'git' && args[0] === 'stash' && ['pop', 'apply'].includes(args[1])) add('.');
    else if (!['--check', '-check', '--diff', '--dry-run', '--list-different', '--check-formatted', '--verify-no-changes'].some((f) => flags.has(f)) && ((['cargo', 'dprint', 'terraform'].includes(prog) && args[0] === 'fmt') || (prog === 'mix' && args[0] === 'format') || (prog === 'dotnet' && args[0] === 'format')
      || (prog === 'rubocop' && ['-A', '-a', '--autocorrect', '--autocorrect-all', '--auto-correct'].some((f) => flags.has(f))) || (prog === 'standard' && flags.has('--fix')))) add(...(prog === 'rubocop' || prog === 'standard' ? args : args.slice(1)).concat(args.length > (prog === 'rubocop' || prog === 'standard' ? 0 : 1) ? [] : ['.']));
    else if (FORMATTER_WRITES([prog, ...args], flags) || (prog === 'gofmt' && flags.has('-w')) || (prog === 'eslint' && flags.has('--fix'))) add(...args.filter((a) => !/^(format|fmt|check)$/.test(a)));
  }
  return [...new Set(out)];
}

// Folders whose untracked files a line throws away: `git clean` (its paths, or all of it) and `git stash -u`.
export function bashCleans(command) {
  const out = [];
  for (const u of shellUnits(command)) {
    // `-e .claude/nsit` / `--exclude=…` keeps a path: its value is not a folder to clean.
    const ws = u.words.filter((w, i) => !/^(-e|--exclude)$/.test(u.words[i - 1]) && !/^(-e|--exclude)$/.test(w) && !w.startsWith('--exclude='));
    const excluded = u.words.filter((w, i) => /^(-e|--exclude)$/.test(u.words[i - 1]) || w.startsWith('--exclude=')).map((w) => w.replace(/^--exclude=/, ''));
    if (excluded.some((e) => /^\.?\/?\.claude(\/nsit)?\/?$/.test(e))) continue;
    const { pos, flags } = wordParts(ws);
    if (pos[0] !== 'git') continue;
    if (pos[1] === 'clean' && !flags.has('-n') && !flags.has('--dry-run')) out.push(...(pos.length > 2 ? pos.slice(2) : ['.']).map((a) => from(u, a)));
    if (pos[1] === 'stash' && ['-u', '--include-untracked', '-a', '--all'].some((f) => flags.has(f))) out.push(from(u, '.'));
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
// "Don't edit `README.md` badges": a part of the file, which an edit elsewhere in it doesn't touch, so only a reminder.
// Anything else after the path ("by hand", "since it is generated", "ever") leaves the whole file banned.
const PART_OF_PATH = /^\s*(?:'s\s+)?(?:\w+\s+){0,2}?(badges?|sections?|headings?|headers?|values?|keys?|fields?|lines?|entr(?:y|ies)|settings?|ports?|versions?|titles?|comments?|links?|tables?|blocks?|columns?|rows?|exports?|imports?|functions?|types?|schemas?|config(?:uration)?|parts?|copy|text|wording|examples?|snippets?|defaults?|constants?|variables?|env vars?|tests?|cases?|steps?|jobs?|targets?|scripts?|deps|dependencies|flags?|options?|rules?)\b(?!\s+(?:file|folder))/i;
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
