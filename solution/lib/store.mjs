// The rule store: .claude/nsit/rules.json is the source of truth.
// CLAUDE.md (managed block) and .claude/rules/nsit-*.md are generated from it, so Claude Code
// loads project rules at startup and folder rules only when a matching file is touched.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const STORE_DIR = path.join('.claude', 'nsit');
export const MARK_START = '<!-- never-say-it-twice:start -->';
export const MARK_END = '<!-- never-say-it-twice:end -->';
const RULE_FILE_PREFIX = 'nsit-';

export function git(args, cwd) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
  } catch {
    return null;
  }
}

// The branch work is merged into. The local one first: a `git merge` here counts before it is pushed.
export function defaultBranch(root) {
  const remote = git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], root);
  const local = remote && remote.replace(/^origin\//, '');
  for (const b of [local, 'main', 'master'].filter(Boolean)) if (git(['rev-parse', '--verify', '--quiet', `refs/heads/${b}`], root)) return b;
  return remote || 'HEAD';
}

export function projectRoot(cwd = process.cwd()) {
  return process.env.CLAUDE_PROJECT_DIR || git(['rev-parse', '--show-toplevel'], cwd) || cwd;
}

export const today = () => new Date().toISOString().slice(0, 10);

export function whoIsUser(root) {
  return git(['config', 'user.name'], root) || process.env.USER || 'the user';
}

// ---------- secrets: nothing kept between sessions may hold one ----------

const SECRET_PATTERNS = [
  /sk-(ant-)?[A-Za-z0-9_-]{20,}/g,
  /(ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{30,}/g,
  /github_pat_[A-Za-z0-9_]{30,}/g,
  /npm_[A-Za-z0-9]{30,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /[Bb]earer [A-Za-z0-9._~+/-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\b[rs]k_(live|test)_[A-Za-z0-9]{10,}/g,
  /\bAIza[\w-]{35}/g,
  /\bglpat-[\w-]{20,}/g,
  /hooks\.slack\.com\/services\/\S+/g,
  /\bBasic [A-Za-z0-9+/=]{12,}/g,
  /(?<=\s-u\s?)[^\s:]+:\S+/g, // curl -u user:pass
  /(?<=--(?:token|password|secret|api-key|apikey)[= ])\S+/gi,
  /(?<=\bmysql\b.*\s-p)\S{4,}/g,
];
// `API_TOKEN=abc123…`, `password: "hunter22"`: a value, not prose like "password: hashed with bcrypt".
const KEY_VALUE = /\b([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|PASS|PWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIALS?)[A-Za-z0-9_]*["']?)(\s*[=:]\s*)("[^"]+"|'[^']+'|(?=[^\s,;]*\d)[^\s,;]{6,})/gi;
const SECRET_NAME = /SECRET|TOKEN|PASSWORD|PASSWD|KEY|CREDENTIAL|AUTH|PRIVATE|DSN|DATABASE_URL|CONNECTION/i;
const URL_PASSWORD = /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+@/gi;

function envValues(root) {
  const values = [];
  let names = [];
  try {
    names = fs.readdirSync(root).filter((n) => /^\.env(\..+)?$/.test(n) && !/\.(example|sample|template)$/.test(n));
  } catch {
    return values;
  }
  for (const name of names) {
    let text = '';
    try { text = fs.readFileSync(path.join(root, name), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!m) continue;
      const value = m[2].trim().replace(/^(["'])(.*)\1$/, '$2');
      // Every value of a secret-named key; other values only if they look like one
      // (NODE_ENV=development or DB_HOST=localhost are not secrets and must not mangle rules).
      const looksSecret = value.length >= 16 && /\d/.test(value) && /[A-Za-z]/.test(value);
      if (value.length >= 4 && (SECRET_NAME.test(m[1]) || looksSecret)) values.push(value);
    }
  }
  return values;
}

export function redact(text, root) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (const value of envValues(root)) out = out.split(value).join('[redacted]');
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[redacted]');
  out = out.replace(URL_PASSWORD, '$1[redacted]@');
  out = out.replace(KEY_VALUE, (_, key, sep) => `${key}${sep}[redacted]`);
  return out;
}

// ---------- load / save ----------

const emptyStore = () => ({ version: 1, nextId: 1, rules: [] });

export function load(root) {
  const file = path.join(root, STORE_DIR, 'rules.json');
  if (!fs.existsSync(file)) return emptyStore();
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(data.rules)) throw new Error('no rules array');
    return { ...emptyStore(), ...data };
  } catch {
    // Never silently overwrite a store we cannot read: keep a copy, start fresh.
    fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    return emptyStore();
  }
}

export function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

export function save(root, store) {
  writeAtomic(path.join(root, STORE_DIR, 'rules.json'), `${JSON.stringify(store, null, 2)}\n`);
}

export function appendHistory(root, entry) {
  const file = path.join(root, STORE_DIR, 'history.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

// Small JSON state that outlives sessions: how often rules were broken, shown and blocked,
// a session counter, and commands that keep failing.
export function loadState(root) {
  const empty = { sessions: 0, violations: {}, usage: {}, failures: {} };
  try {
    return { ...empty, ...JSON.parse(fs.readFileSync(path.join(root, STORE_DIR, 'state.json'), 'utf8')) };
  } catch {
    return empty;
  }
}

export function saveState(root, state) {
  writeAtomic(path.join(root, STORE_DIR, 'state.json'), `${JSON.stringify(state, null, 2)}\n`);
}

// ---------- rule shape ----------

const UNTIL_TYPES = ['branch-merged', 'tag', 'version', 'date', 'file-exists', 'file-missing'];

export function parseUntil(until) {
  if (!until) return null;
  const m = typeof until === 'object' ? [null, until.type, until.value] : String(until).match(/^([a-z-]+):(.+)$/);
  if (!m || !UNTIL_TYPES.includes(m[1]) || !String(m[2] ?? '').trim()) {
    throw new Error(`until must be one of ${UNTIL_TYPES.map((t) => `${t}:<value>`).join(', ')}`);
  }
  const value = String(m[2]).trim();
  if (m[1] === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('until date must be YYYY-MM-DD');
  return { type: m[1], value };
}

const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String).map((s) => s.trim()).filter(Boolean);

// A check's forbidden texts. A list, or one string in rules kept before lists were allowed.
export const forbidden = (rule) => list(rule.check?.forbid);

export function normalizeScope(scope = {}) {
  return { paths: list(scope.paths), commands: list(scope.commands), keywords: list(scope.keywords) };
}

export const isProjectWide = (rule) =>
  !rule.scope.paths.length && !rule.scope.commands.length && !rule.scope.keywords.length;

// Backticked tokens in a rule's text: what the rule depends on still existing.
export function backticked(text) {
  return [...String(text).matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
}

const words = (s) => new Set(String(s).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2));

export function similarity(a, b) {
  const A = words(a);
  const B = words(b);
  if (!A.size || !B.size) return 0;
  let common = 0;
  for (const w of A) if (B.has(w)) common++;
  return common / (A.size + B.size - common);
}

export const active = (store) => store.rules.filter((r) => r.status === 'active');

function sameScope(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// Find the active rule a new one should replace rather than sit next to.
function findReplaced(store, input, scope) {
  if (input.replaces) return store.rules.find((r) => r.id === input.replaces && r.status === 'active') || null;
  return active(store).find((r) =>
    (input.topic && r.topic && r.topic === input.topic) ||
    (sameScope(r.scope, scope) && similarity(r.text, input.text) >= 0.7 &&
      JSON.stringify(backticked(r.text).sort()) === JSON.stringify(backticked(input.text).sort()))) || null;
}

// "enforce" as Claude may send it: "npm install", ["npm install"] or {commands, paths}. Empty means none.
function enforceOf(value, clean) {
  if (!value) return undefined;
  const shaped = typeof value === 'string' || Array.isArray(value) ? { commands: value } : value;
  const out = { commands: list(shaped.commands).map(clean), paths: list(shaped.paths).map(clean) };
  return out.commands.length || out.paths.length ? out : undefined;
}

export function addRule(root, store, input, { who, sessions = 0 } = {}) {
  if (!input || typeof input.text !== 'string' || !input.text.trim()) throw new Error('text is required');
  const clean = (v) => (typeof v === 'string' ? redact(v.trim(), root) : v);
  const scope = normalizeScope(input.scope);
  const until = parseUntil(input.until);
  if (until?.type === 'branch-merged') {
    // Where the default branch was when the rule was made: merged means "in it now, but not then".
    until.baseAtCreation = git(['rev-parse', '--verify', '--quiet', defaultBranch(root)], root);
  }
  const rule = {
    id: `r${store.nextId++}`,
    text: clean(input.text),
    why: clean(input.why) || 'not stated',
    who: clean(input.who) || (input.kind === 'lesson' ? 'Claude, learned from a failure' : who || 'the user'),
    when: today(),
    source: clean(input.source) || 'said in a Claude Code session',
    kind: input.kind === 'lesson' ? 'lesson' : 'rule',
    topic: clean(input.topic) || undefined,
    scope: { paths: scope.paths.map(clean), commands: scope.commands.map(clean), keywords: scope.keywords.map(clean) },
    until: until ? { ...until, value: clean(until.value) } : undefined,
    enforce: enforceOf(input.enforce, clean),
    check: list(input.check?.forbid).length ? { forbid: list(input.check.forbid).map(clean), paths: (list(input.check.paths).length ? list(input.check.paths) : scope.paths).map(clean) } : undefined,
    status: 'active',
    createdSession: sessions,
  };
  const notes = [];
  const replaced = findReplaced(store, input, scope);
  if (input.replaces && !replaced) notes.push(`no active rule ${input.replaces} to replace`);
  if (replaced) {
    replaced.status = 'superseded';
    replaced.supersededBy = rule.id;
    replaced.endedOn = today();
    rule.replaces = replaced.id;
    appendHistory(root, { action: 'superseded', id: replaced.id, by: rule.id, text: replaced.text });
    notes.push(`replaced ${replaced.id} ("${replaced.text}")`);
  }
  if (input.replaces_line) {
    const removed = removeInstructionLine(root, clean(input.replaces_line));
    if (removed) {
      removed.text = redact(removed.text, root);
      rule.replacedLine = { file: removed.file, text: removed.text };
      appendHistory(root, { action: 'line-replaced', id: rule.id, file: removed.file, text: removed.text });
      notes.push(`removed the outdated line from ${removed.file}`);
    } else {
      notes.push('replaces_line not found in any CLAUDE.md: check it and fix by hand');
    }
  }
  // Same command or path as another rule: maybe they now disagree. Say so; Claude decides.
  const tokens = new Set(backticked(rule.text));
  for (const other of active(store)) {
    const shared = backticked(other.text).filter((t) => tokens.has(t));
    if (shared.length) notes.push(`${other.id} also mentions ${shared.map((t) => `\`${t}\``).join(', ')} ("${other.text}"): if the new rule contradicts or updates it, retire ${other.id} or add again with "replaces":"${other.id}"`);
  }
  store.rules.push(rule);
  appendHistory(root, { action: 'added', id: rule.id, text: rule.text, who: rule.who, why: rule.why });
  return { rule, notes };
}

export function retireRule(root, store, id, reason, status = 'retired') {
  const rule = store.rules.find((r) => r.id === id && r.status === 'active');
  if (!rule) throw new Error(`no active rule ${id}`);
  rule.status = status;
  rule.endedOn = today();
  rule.endedBecause = redact(reason || 'no reason given', root);
  appendHistory(root, { action: status, id, text: rule.text, reason: rule.endedBecause });
  return rule;
}

// ---------- instruction files ----------

export function instructionFiles(root) {
  const listed = git(['ls-files', '--cached', '--others', '--exclude-standard', '--', '*CLAUDE.md', 'CLAUDE.local.md', '.claude/rules/*.md'], root);
  const files = new Set(listed ? listed.split('\n').filter(Boolean) : []);
  for (const f of ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md']) if (fs.existsSync(path.join(root, f))) files.add(f);
  try {
    for (const f of fs.readdirSync(path.join(root, '.claude', 'rules'))) if (f.endsWith('.md')) files.add(`.claude/rules/${f}`);
  } catch { /* no rules folder */ }
  return [...files].filter((f) => !f.includes('node_modules/') && fs.existsSync(path.join(root, f))).sort();
}

export const isManagedFile = (f) => path.basename(f).startsWith(RULE_FILE_PREFIX) && f.startsWith('.claude/rules/');

const stripBullet = (s) => s.trim().replace(/^[-*+]\s+(\[[ x]\]\s+)?/, '').trim();

function removeInstructionLine(root, wanted) {
  const target = stripBullet(wanted);
  if (!target) return null;
  const files = instructionFiles(root).filter((f) => !isManagedFile(f));
  // An exact match anywhere wins over a close match in an earlier file.
  for (const exact of [true, false]) {
    for (const file of files) {
      const full = path.join(root, file);
      const lines = fs.readFileSync(full, 'utf8').split('\n');
      const i = lines.findIndex((l) => (exact
        ? stripBullet(l) === target
        : stripBullet(l).length > 10 && !l.includes('*Why:*') && similarity(stripBullet(l), target) >= 0.8));
      if (i < 0) continue;
      const [text] = lines.splice(i, 1);
      writeAtomic(full, lines.join('\n'));
      return { file, text: text.trim() };
    }
  }
  return null;
}

// ---------- rendering ----------

export function describeUntil(until) {
  if (!until) return '';
  const v = `\`${until.value}\``;
  return {
    'branch-merged': `when branch ${v} is merged`,
    tag: `when tag ${v} exists`,
    version: `when the version reaches ${v}`,
    date: `on ${until.value}`,
    'file-exists': `when ${v} exists`,
    'file-missing': `when ${v} is gone`,
  }[until.type];
}

export function describeScope(rule) {
  const parts = [];
  if (rule.scope.paths.length) parts.push(`files matching ${rule.scope.paths.map((p) => `\`${p}\``).join(', ')}`);
  if (rule.scope.commands.length) parts.push(`when running ${rule.scope.commands.map((c) => `\`${c}\``).join(', ')}`);
  if (rule.scope.keywords.length) parts.push(`tasks about ${rule.scope.keywords.join(', ')}`);
  return parts.length ? parts.join('; ') : 'the whole project';
}

// One rule, said once, with why / where from / where it applies.
export function renderRule(rule) {
  const bits = [
    `*Why:* ${rule.why}.`,
    `*From:* ${rule.who}, ${rule.when}, ${rule.source}.`,
    `*Applies:* ${describeScope(rule)}.`,
  ];
  if (rule.until) bits.push(`*Ends:* ${describeUntil(rule.until)}.`);
  if (rule.enforce) bits.push('*Enforced:* breaking it is blocked.');
  if (rule.check) bits.push(`*Checked:* ${rule.check.paths.length ? rule.check.paths.map((p) => `\`${p}\``).join(', ') : 'files'} must not contain ${forbidden(rule).map((t) => `\`${t}\``).join(' or ')} (\`nsit verify\`).`);
  if (rule.stale) bits.push(`*Possibly stale:* ${rule.stale}.`);
  return `**${rule.text.replace(/\.$/, '')}.** ${bits.join(' ')} \`${rule.id}\``;
}

// Returns null when the markers are broken (one missing, out of order, repeated): someone edited
// the block by hand, and rewriting it could delete their text.
export function replaceBlock(text, block) {
  const start = text.indexOf(MARK_START);
  const end = text.indexOf(MARK_END);
  const once = (m) => text.split(m).length === 2;
  if (start >= 0 || end >= 0) {
    if (!once(MARK_START) || !once(MARK_END) || end < start) return null;
    const before = text.slice(0, start).replace(/\n*$/, '');
    const after = text.slice(end + MARK_END.length).replace(/^\n*/, '').replace(/\n*$/, '');
    return [before, block, after].filter(Boolean).join('\n\n') + (block || after ? '\n' : '');
  }
  if (!block) return text;
  return `${text.replace(/\n*$/, '')}${text.trim() ? '\n\n' : ''}${block}\n`;
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

export function renderViews(root, store) {
  const rules = active(store);
  // Project-wide rules: one managed block in the root CLAUDE.md.
  const project = rules.filter(isProjectWide);
  const block = project.length
    ? [
        MARK_START,
        '## Project memory',
        '',
        'Kept by the never-say-it-twice plugin from what was agreed and learned while working. Each rule says why, who said it and when, and where it applies.',
        '',
        ...project.map((r) => `- ${renderRule(r)}`),
        MARK_END,
      ].join('\n')
    : '';
  const claudeMd = path.join(root, 'CLAUDE.md');
  const current = fs.existsSync(claudeMd) ? fs.readFileSync(claudeMd, 'utf8') : '';
  const next = replaceBlock(current, block);
  if (next === null) process.stderr.write(`never-say-it-twice: the managed block in ${claudeMd} is broken; not rewriting it\n`);
  else if (next !== current && (next.trim() || current)) writeAtomic(claudeMd, next);

  // Folder rules: path-scoped rule files, loaded by Claude Code only for matching files.
  const rulesDir = path.join(root, '.claude', 'rules');
  const wanted = new Map();
  for (const r of rules.filter((x) => x.scope.paths.length)) {
    const name = `${RULE_FILE_PREFIX}${r.id}-${slug(r.text)}.md`;
    wanted.set(name, [
      '---',
      'paths:',
      ...r.scope.paths.map((p) => `  - "${p}"`),
      '---',
      '',
      `<!-- managed by the never-say-it-twice plugin: change it with nsit, not by hand -->`,
      `- ${renderRule(r)}`,
      '',
    ].join('\n'));
  }
  let existing = [];
  try { existing = fs.readdirSync(rulesDir).filter((f) => f.startsWith(RULE_FILE_PREFIX)); } catch { /* none */ }
  for (const f of existing) if (!wanted.has(f)) fs.rmSync(path.join(rulesDir, f));
  for (const [name, text] of wanted) {
    const file = path.join(rulesDir, name);
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) writeAtomic(file, text);
  }
}
