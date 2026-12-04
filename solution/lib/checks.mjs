// Deterministic checks: does a rule's end condition hold, has an instruction gone stale,
// does a command or file path break a written rule.
import fs from 'node:fs';
import path from 'node:path';
import { git, defaultBranch, active, backticked, instructionFiles, isManagedFile, similarity, MARK_START, MARK_END } from './store.mjs';

// ---------- end conditions ----------

const semver = (v) => String(v).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
export function versionAtLeast(have, want) {
  const a = semver(have);
  const b = semver(want);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return true;
}

function packageVersion(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || null; } catch { return null; }
}

function branchMerged(root, branch, baseAtCreation) {
  const base = defaultBranch(root);
  const escaped = branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A merge commit on the default branch that names the branch, made after the rule (not an old merge of a reused name).
  const range = baseAtCreation ? `${baseAtCreation}..${base}` : base;
  const merges = git(['log', range, '--merges', '--format=%s', '-n', '500'], root) || '';
  if (merges.split('\n').some((s) => new RegExp(`(branch '|from [^ ]*/|from )${escaped}(?=['\\s]|$)`).test(s))) return true;
  for (const ref of [branch, `origin/${branch}`]) {
    const tip = git(['rev-parse', '--verify', '--quiet', ref], root);
    if (!tip) continue;
    if (ref === base || git(['merge-base', '--is-ancestor', ref, base], root) === null) continue;
    // Contained now. A branch that was already contained when the rule was made (fresh, no commits) is not "merged".
    if (!baseAtCreation || git(['merge-base', '--is-ancestor', ref, baseAtCreation], root) === null) return true;
  }
  return false;
}

export function untilMet(root, until) {
  if (!until) return null;
  const v = until.value;
  switch (until.type) {
    case 'date': return new Date().toISOString().slice(0, 10) >= v ? `the date ${v} has come` : null;
    case 'file-exists': return fs.existsSync(path.join(root, v)) ? `\`${v}\` now exists` : null;
    case 'file-missing': return fs.existsSync(path.join(root, v)) ? null : `\`${v}\` is gone`;
    case 'tag': {
      const tags = (git(['tag', '--list'], root) || '').split('\n');
      return tags.includes(v) || tags.includes(`v${v.replace(/^v/, '')}`) ? `tag \`${v}\` was created` : null;
    }
    case 'version': {
      const tags = (git(['tag', '--list'], root) || '').split('\n').filter((t) => /^v?\d+\.\d+/.test(t));
      const have = packageVersion(root);
      if (have && versionAtLeast(have, v)) return `the version is now ${have}`;
      const tag = tags.find((t) => versionAtLeast(t, v));
      return tag ? `release tag \`${tag}\` exists` : null;
    }
    case 'branch-merged': return branchMerged(root, v, until.baseAtCreation) ? `branch \`${v}\` was merged` : null;
    default: return null;
  }
}

// ---------- staleness of instructions ----------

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
  return out ? out.split('\n') : [];
}

// Check one backticked token; return a reason it is stale, or null.
export function staleReason(root, token, fileDir, ctx) {
  const run = token.match(/^(npm run|npm|pnpm run|pnpm|yarn run|yarn|bun run|bun)\s+([\w:.-]+)/);
  if (run) {
    const pm = run[1].split(' ')[0];
    const script = run[2];
    if (script.startsWith('-')) return null; // `pnpm --filter web dev`, `npm --prefix x run y`: not a script name
    if (ctx.pm && pm !== ctx.pm && pm !== 'bun' && !ctx.lineMentions(ctx.pm)) return `the repo uses ${ctx.pm} (lockfile), not ${pm}`;
    const viaRun = run[1].endsWith('run');
    if (pm === 'bun' && !viaRun) return null; // `bun test` is bun's own runner
    if (!viaRun && PM_BUILTINS.has(script) && !['test', 't', 'start'].includes(script)) return null;
    const scripts = nearestPackageScripts(root, fileDir);
    const name = script === 't' ? 'test' : script;
    if (scripts && !(name in scripts)) return `there is no \`${name}\` script in package.json`;
    return null;
  }
  const make = token.match(/^make\s+([\w.-]+)/);
  if (make && ctx.targets && !ctx.targets.has(make[1])) return `there is no \`${make[1]}\` target in the Makefile`;
  if (looksLikePath(token, root)) {
    const clean = token.replace(/^\.\//, '').replace(/\/$/, '').replace(/:\d+$/, '');
    if (fs.existsSync(path.join(fileDir, clean)) || fs.existsSync(path.join(root, clean))) return null;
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

const MAX_INSTRUCTION_LINES = 200; // Claude Code's memory docs suggest staying under about 200 lines

// Hand-written instruction lines that point at things the code no longer has.
export function scanInstructions(root) {
  const findings = [];
  const ctx = { pm: packageManager(root), targets: makeTargets(root), files: trackedFiles(root) };
  const seen = [];
  for (const file of instructionFiles(root).filter((f) => !isManagedFile(f))) {
    const lines = fs.readFileSync(path.join(root, file), 'utf8').split('\n');
    const fileDir = path.dirname(path.join(root, file));
    let inBlock = false;
    let inFence = false;
    lines.forEach((line, i) => {
      if (line.includes(MARK_START)) inBlock = true;
      if (line.includes(MARK_END)) { inBlock = false; return; }
      if (/^\s*```/.test(line)) inFence = !inFence;
      if (inBlock || inFence || !line.trim()) return;
      const where = `${file}:${i + 1}`;
      const lineCtx = { ...ctx, lineMentions: (pm) => new RegExp(`\\b${pm}\\b`).test(line) };
      for (const token of backticked(line)) {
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
      if (findings.some((f) => f.where === where)) return; // one finding per line is enough
      // A root rule about one folder only: it belongs next to that folder.
      if (file === 'CLAUDE.md') {
        const dir = sharedFolder(backticked(line).filter((t) => looksLikePath(t, root)));
        if (dir) {
          if (fs.existsSync(path.join(root, dir)) && fs.statSync(path.join(root, dir)).isDirectory()) {
            findings.push({ kind: 'misplaced', where, text: line.trim(), detail: `it is only about \`${dir}/\`: scope it to \`${dir}/**\` instead of the whole project` });
          }
        }
      }
      // The same instruction twice.
      const words = line.trim();
      if (words.split(/\s+/).length >= 4) {
        const dup = seen.find((s) => s.text === words || similarity(s.text, words) >= 0.85);
        if (dup) findings.push({ kind: 'duplicate', where, text: words, detail: `says the same as ${dup.where}` });
        else seen.push({ text: words, where });
      }
    });
    // Claude Code reads these files whole every session: long ones bury the rules that matter.
    const written = lines.filter((l) => l.trim()).length;
    if (written > MAX_INSTRUCTION_LINES) {
      findings.unshift({ kind: 'long', where: file, text: `${written} lines`, detail: `over ${MAX_INSTRUCTION_LINES}: move folder-only rules into \`.claude/rules/\` with paths, and drop lines Claude would follow anyway` });
    }
  }
  return findings;
}

// Rules in the store whose anchors (backticked paths, scripts) no longer exist.
export function staleRules(root, store) {
  const ctx = { pm: packageManager(root), targets: makeTargets(root), files: trackedFiles(root), lineMentions: () => true };
  const out = [];
  for (const r of active(store)) {
    let reason = null;
    for (const token of backticked(r.text)) {
      reason = staleReason(root, token, root, { ...ctx, lineMentions: (pm) => r.text.includes(pm) });
      if (reason) break;
    }
    if (reason !== (r.stale || null)) out.push({ rule: r, reason });
  }
  return out;
}

// ---------- matching commands and paths ----------

export function globToRegExp(glob) {
  let re = '';
  const g = glob.replace(/^\.\//, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  if (g.endsWith('/')) re += '.*';
  return new RegExp(`^${re}$`);
}

export function pathMatches(relPath, patterns) {
  return patterns.some((p) => {
    const clean = p.replace(/^\.\//, '');
    if (!/[*?]/.test(clean)) return relPath === clean.replace(/\/$/, '') || relPath.startsWith(`${clean.replace(/\/$/, '')}/`);
    return globToRegExp(clean).test(relPath);
  });
}

const ALIASES = [
  [/^npm i(\s|$)/, 'npm install$1'],
  [/^npm (add|isntall)(\s|$)/, 'npm install$2'],
  [/^npm t(\s|$)/, 'npm test$1'],
  [/^git -C \S+ /, 'git '], // `git -C . push` is `git push`
  [/^(npm|pnpm|yarn) (?:--prefix|--dir|-C|--cwd) \S+ /, '$1 '], // `npm --prefix web install` is `npm install`
];

export function normalizeCommand(cmd) {
  let c = cmd.trim().replace(/\s+/g, ' ');
  c = c.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, ''); // env prefixes
  c = c.replace(/^(?:sudo|command|exec|time)\s+/, '');
  c = c.replace(/^(?:npx|bunx|pnpm (?:exec|dlx)|yarn dlx)\s+(?:--?\S+\s+)*/, ''); // runners: `npx prisma` -> `prisma`
  c = c.replace(/^\S*\/(?=[\w.-]+(\s|$))/, ''); // /usr/bin/npm -> npm
  for (const [re, to] of ALIASES) c = c.replace(re, to);
  return c;
}

// Heredoc bodies and quoted strings are data, not commands: `git commit -m "npm install"` runs git.
function stripData(command) {
  return String(command)
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2[ \t]*(?=\n|$)/g, ' ')
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

// Split a shell line into the simple commands it runs.
export function commandSegments(command) {
  return stripData(command)
    .split(/\n|&&|\|\||;|\||\$\(|`/)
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
  for (const w of segment.split(' ').filter(Boolean)) {
    if (!w.startsWith('-')) { pos.push(w); continue; }
    const flag = w.split('=')[0];
    if (/^-[A-Za-z]{2,}$/.test(flag)) for (const c of flag.slice(1)) flags.add(`-${c}`); // -rf = -r -f
    else flags.add(flag);
  }
  if (pos[0] === 'git' && pos[1] === 'push' && (flags.has('-f') || flags.has('--force-with-lease'))) flags.add('--force');
  return { pos, flags };
}

export function commandMatches(command, patterns) {
  const segs = commandSegments(command).flatMap((s) => (PM_RUN.test(s) ? [s, s.replace(PM_RUN, '')] : [s])).map(parts);
  return patterns.find((p) => {
    const want = parts(normalizeCommand(p));
    if (!want.pos.length) return false;
    return segs.some((s) => want.pos.every((w, i) => s.pos[i] === w) && [...want.flags].every((f) => s.flags.has(f)));
  }) || null;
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
const CONDITIONAL = /\b(unless|without|except|only if|only when|before|after|first|until|forget|skip|ignore|fails?)\b/i;

export function writtenProhibitions(root) {
  const out = [];
  for (const file of instructionFiles(root)) {
    let text = '';
    try { text = fs.readFileSync(path.join(root, file), 'utf8'); } catch { continue; }
    let inFence = false;
    text.split('\n').forEach((line, i) => {
      if (/^\s*```/.test(line)) inFence = !inFence;
      if (inFence || !line.includes('`') || /\*Enforced:\*/.test(line)) return; // store rules enforce themselves
      // A rule kept by the plugin: only its rule text counts, not its why/from notes.
      const ruleText = /\*Why:\*/.test(line) ? (line.match(/\*\*(.+?)\*\*/) || [, ''])[1] : line;
      // Clause boundaries: a negation only covers tokens in its own clause.
      for (const clause of ruleText.split(/[,;:.!?()—–]|\s-\s/)) {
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
          if (kind === 'command' && !/^[a-z][\w.-]*(\s|$)/i.test(token)) continue;
          // "use `pnpm`, not `npm`" bans npm; "don't use `git` submodules" does not ban git.
          if (kind === 'command' && !token.includes(' ') && clause.slice(m.index + m[0].length).replace(/[\s"'*_]/g, '')) continue;
          seen.add(token);
          out.push({
            key: `${file}:${token}`,
            where: `${file}:${i + 1}`,
            line: line.trim().replace(/^[-*]\s+/, ''),
            kind,
            pattern: token,
            conditional: CONDITIONAL.test(ruleText),
          });
        }
      }
    });
  }
  return out;
}
