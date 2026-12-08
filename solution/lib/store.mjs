// The rule store: .claude/nsit/rules.json is the source of truth.
// CLAUDE.md (managed block) and .claude/rules/nsit-*.md are generated from it, so Claude Code
// loads project rules at startup and folder rules only when a matching file is touched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const STORE_DIR = path.join('.claude', 'nsit');
export const MARK_START = '<!-- never-say-it-twice:start -->';
export const MARK_END = '<!-- never-say-it-twice:end -->';
const RULE_FILE_PREFIX = 'nsit-';
const DEFAULT_SOURCE = 'said in a Claude Code session';

export function git(args, cwd) {
  try {
    return execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, maxBuffer: 256 * 1024 * 1024 }).trim();
  } catch {
    return null;
  }
}

// The branch work is merged into. The local one first: a `git merge` here counts before it is pushed.
export function defaultBranch(root) {
  const remote = git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], root);
  const local = remote && remote.replace(/^origin\//, '');
  const configured = git(['config', 'init.defaultBranch'], root);
  for (const b of [local, 'main', 'master', configured].filter(Boolean)) if (git(['rev-parse', '--verify', '--quiet', `refs/heads/${b}`], root)) return b;
  return remote || null; // none: the caller decides (a branch rule then uses the branch it was made on)
}

// Outside git, walk up to the folder that already holds the store (or a .claude folder / CLAUDE.md),
// so `cd sub && nsit add` doesn't start a second store in sub/.
export function projectRoot(cwd = process.cwd()) {
  // An existing store wins, from here up to the repo's top: the hooks (given the project folder) and `nsit add`
  // (run wherever Claude's shell is) then use the same store, even when Claude was started in a subfolder.
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, STORE_DIR, 'rules.json'))) return d;
    if (fs.existsSync(path.join(d, '.git')) || d === os.homedir() || path.dirname(d) === d) break;
  }
  if (process.env.CLAUDE_PROJECT_DIR) return process.env.CLAUDE_PROJECT_DIR;
  const top = git(['rev-parse', '--show-toplevel'], cwd);
  if (top) return top;
  for (const marker of [STORE_DIR, '.claude', 'CLAUDE.md']) {
    for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
      if (d !== os.homedir() && fs.existsSync(path.join(d, marker))) return d;
      if (path.dirname(d) === d) break;
    }
  }
  return cwd;
}

// The local date (`sv` formats as YYYY-MM-DD): a rule made after midnight here is dated today, not yesterday in UTC.
export const today = () => new Date().toLocaleDateString('sv');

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
  /(?<=https?:\/\/[^\s/]+\/(?:[\w.-]+\/)*(?:hooks?|webhooks?|services)\/)[^\s"'`)]+/gi, // a webhook URL's token path, any host
  /\bBasic [A-Za-z0-9+/=]{12,}/g,
  /(?<=\s-u\s?)[^\s:]*:\S+/g, // curl -u user:pass (or `-u :token`)
  /(?<=--user[= ]["']?)[^\s"':]*:[^\s"']+/g, // curl --user user:pass
  /(?<=--(?:[\w-]*-)?(?:token|password|passwd|pass|pwd|pw|secret|api-key|apikey|key|auth|credentials?)[= ])\S+/gi,
  /(?<=\bmysql\b.*\s-p)\S{4,}/g,
  /(?<=\blog(?:\s?in)?\b[^.\n]{0,40}?\bas\s+[\w.@-]+\s*[/:]\s*)\S+/gi, // "log in to staging as admin / Tr0ub…"
  /(?<=\b(?:credentials?|login|user(?:name)?\/password)\s*(?:are|is|:)?\s*[\w.@-]+\s*\/\s*)\S{4,}/gi, // "credentials: admin / …"
];
// A secret-sounding key name: one whole part of a snake, kebab or camel name (`DB_PASS`, `x-api-key`, `apiKey`),
// so `keyboard` or `passport` are not taken for one.
const SECRET_WORD = String.raw`(?:SECRET|TOKEN|PASSWORD|PASSWD|PASS|PWD|PW|API[_-]?KEY|KEY|SALT|AUTH|CREDENTIALS?|DSN|SIGNATURE|SIG|PIN|OTP)`;
const SECRET_KEY_NAME = String.raw`(?:[A-Za-z0-9]+[_-])*[A-Za-z0-9]*?${SECRET_WORD}(?:[_-][A-Za-z0-9]+)*`;
// `API_TOKEN=abc123…`, `password: "hunter22"`, `api_key=abcdefghijklmno`: a value, not prose like "password: hashed with bcrypt".
const KEY_VALUE = new RegExp(String.raw`\b(${SECRET_KEY_NAME}["']?)(\s*[=:]\s*)("[^"]+"|'[^']+'|\x60[^\x60]+\x60|(?=[^\s,;&]*\d)[^\s,;&]{6,}|[^\s,;&]{8,})`, 'gi');
const SECRET_NAME = new RegExp(String.raw`(^|[_-])${SECRET_WORD}([_-]|$)|PRIVATE|DATABASE_URL|CONNECTION|CERT`, 'i');
// An Authorization or Cookie header's credential, any scheme (`ApiKey x`), quoted JSON header names too. Only a
// credential-looking value (a known scheme, a digit, or 16+ characters): "Authorization: require a second reviewer" is a rule.
const AUTH_HEADER = /(["']?(?:proxy-)?authorization["']?\s*[:=]\s*["']?)(?:([A-Za-z][\w-]*)\s+)?([^\s"'`,;]+)/gi;
const authHeader = (m, head, scheme, cred) => {
  const known = /^(bearer|basic|token|digest)$/i.test(scheme || '');
  if (!known && !/\d/.test(cred) && cred.length < 16) return m;
  return `${head}${scheme ? `${scheme} ` : ''}[redacted]`;
};
// Every value in a Cookie header (`theme=dark; sessionid=…`): any of them can be the session.
const COOKIE_HEADER = /(["']?(?:set-)?cookie["']?\s*[:=]\s*["']?)([^\n"'`]+)/gi;
// "The staging password is `orchard-river-7`": a value said in words. Redacted when quoted, or with a digit, or long.
const PROSE_SECRET = /(\b(?:password|passwd|passphrase|secret|token|api[ _-]?key|pin|credentials?)(?:\s+(?:is|was|are)\s+|\s*[=:]\s*))(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s"'`,;]+?)(?=[\s,;]|\.(?:\s|$)|$))/gi;
// A secret word right before its value, no "is" needed: "the admin pw Winter…", "door PIN 884422", "OTP seed JBSW…",
// "use the key 4Kz9-…". Only a value that looks like one (a digit, or 12+ characters): "the key insight" stays.
const PROSE_SECRET_BARE = /\b(?:pw|pwd|password|passwd|passphrase|passcode|pin|otp(?:\s+seed)?|totp(?:\s+seed)?|seed|secret|token|api[ _-]?key|key|credentials?)\s+(?:is\s+|of\s+|=\s*|:\s*)?[`"']?([^\s`"',;()]{4,})/gi;
// "sign in as admin with Mango…", "log in as qa using …", "basic auth (qa / …)".
// "The door PIN for the test device lab is 493817": the secret word, a few words, then "is" and the value.
// "Passcode for the kiosk: 4417", "the alarm code is 2580", "TOTP seed for admin is JBSW…". Not "secret santa".
const PROSE_SECRET_FAR = /\b(?:pin|passcode|password|passwd|pw|pwd|passphrase|secret(?!\s+santa)|token|api[ _-]?key|t?otp(?:\s+seed)?|(?:door|alarm|gate|safe|kiosk|access|lock|entry|unlock|security)\s+code|combination|(?:security|secret)\s+answer|maiden\s+name)\b[^.\n]{0,40}?(?:\b(?:is|are)\s+|\s*[=:]\s*)[`"']?([^\s`"',;()]{4,})/gi;
// "Gate combination 31-07-19", "2FA backup codes: 482913 771204": numbers named as codes, with or without "is".
const PROSE_CODES = /\b(?:combination|combo|(?:backup|recovery|2fa|mfa)\s+codes?)\b\s*(?:(?:is|are)\s+|[=:]\s*)?(\d[\d-]{3,}(?:[\s,]+\d[\d-]{3,})*)/gi;
// "Recovery phrase: maple orbit tennis crater lunar vivid": the words of a seed phrase.
const PROSE_PHRASE = /\b(?:recovery|seed|mnemonic|backup|secret)\s+(?:phrase|words)\b[^.\n]{0,20}?(?:(?:is|are)\s+|[=:]\s*)[`"']?((?:[a-z]+\s+){5,23}[a-z]+)/gi;
const PROSE_LOGIN = /\b(?:(?:sign|log)\s?(?:in|on)\s+(?:to\s+\S+\s+)?as\s+[\w.@-]+\s+(?:with|using|and)\s+(?:password\s+)?|basic[ -]auth\W+[\w.@-]+\s*[/:]\s*)[`"']?([^\s`"',;()]{4,})/gi;
const URL_PASSWORD = /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:)[^/\s@]+@/gi; // `redis://:pw@host` has no user
const URL_SECRET_PARAM = /([?&][\w.-]*(?:key|token|secret|sig|signature|password|passwd|pass|auth|code|credential|session)[\w.-]*=)[^&\s#"']+/gi;
// Values that are never secrets: they would only mangle rules if redacted.
const FLAG_VALUE = /^(true|false|yes|no|on|off|null|none)$/i;
// Usually not secrets, but under a secret name (`DB_PASSWORD=development`) they are one: then redacted as a whole word.
const PLAIN_VALUE = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|development|production|test|testing|staging|debug|info|warn|warning|error)$/i;
// A short number (`PORT=3000`, `TIMEOUT=30`) is plain too, unless the key says it is a secret (`DB_PASS=84920175`).
const SHORT_NUMBER = /^\d{1,7}(\.\d+)*$/;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'vendor', '.venv', 'venv', '.next', '.turbo', 'coverage', 'target', '.cache']);

// Every .env file in the project (subfolders too: `apps/api/.env`): `.env*`, `*.env` (`secrets.env`) and `.envrc`, except examples.
function envFiles(root) {
  const found = [];
  // Any depth (`services/shop/deploy/overlays/local/api/.env`). ponytail: bounded by folder count; past it the scan
  // says so, and adding a rule tells Claude to check the text by hand.
  let budget = ENV_SCAN_FOLDERS;
  const walk = (dir) => {
    let entries = [];
    // A folder that can't be read may hold a .env: the scan is not complete (`nsit add` then saves nothing).
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { found.incomplete = true; return; }
    for (const e of entries) {
      if ((e.isFile() || e.isSymbolicLink()) && (isEnvFile(e.name) || configMode(e.name))) found.push(path.join(dir, e.name));
      else if (e.isDirectory() && !e.isSymbolicLink() && !SKIP_DIRS.has(e.name)) {
        if (--budget <= 0) { found.incomplete = true; return; }
        walk(path.join(dir, e.name));
      }
    }
  };
  walk(root);
  // A project inside a bigger repo (`packages/api` in a monorepo) also uses the .env files above it, up to the repo top.
  // Only inside a repo: a standalone folder has no business with its parents' files.
  const top = repoTop(root);
  for (let d = path.resolve(root); top && d !== top && path.dirname(d) !== d;) {
    d = path.dirname(d);
    try { for (const e of fs.readdirSync(d, { withFileTypes: true })) if ((e.isFile() || e.isSymbolicLink()) && isEnvFile(e.name)) found.push(path.join(d, e.name)); } catch { break; }
  }
  return found;
}
// The folder holding `.git` (a folder, or a worktree's file) at or above `dir`, or null outside git. No git process.
export function repoTop(dir) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return null;
  }
}
// Other files that hold credentials. 'all': every value is one (`secrets.yaml`, `terraform.tfvars`, `.npmrc`);
// 'keys': only values under a secret-sounding key (`POSTGRES_PASSWORD` in docker-compose.yml, `*.password` in a .properties).
const configMode = (name) => (isEnvFile(name) || /(example|sample|template)/i.test(name) ? null
  : /secret|credential|\.tfvars$|^\.npmrc$|^\.pypirc$|^\.netrc$|^\.pgpass$/i.test(name) ? 'all'
    : /^(docker-)?compose[\w.-]*\.ya?ml$|\.properties$|^application[\w.-]*\.ya?ml$|^appsettings[\w.-]*\.json$|^config\.(ya?ml|json|toml)$|^settings\.(ya?ml|json|toml)$|^values[\w.-]*\.ya?ml$/i.test(name) ? 'keys' : null);
const isEnvFile = (name) => /^\.env(\..+)?$|^\.envrc$|.\.env$/.test(name) && !/(example|sample|template|dist|defaults)(\.env)?$/.test(name);

const ENV_SCAN_FOLDERS = 20000;
const envCache = new Map();
const envIncomplete = new Set();
// True when the .env scan stopped early in this project (a very large tree): redaction may miss a value.
export const envScanIncomplete = (root) => { envValues(root); return envIncomplete.has(root); };
// { values: redacted wherever they appear, words: short or plain secrets, redacted only as a whole word }
function envValues(root) {
  if (envCache.has(root)) return envCache.get(root);
  const values = new Set();
  const words = new Set();
  const files = envFiles(root);
  if (files.incomplete) envIncomplete.add(root);
  for (const file of files) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { envIncomplete.add(root); continue; } // found but unreadable: the scan is not complete
    const mode = configMode(path.basename(file));
    // YAML list items (`- KEY=value`), JSON keys (`"password": "…"`), `.npmrc` keys (`//registry/:_authToken=…`).
    const lines = text.split(/\r?\n/).map((l) => (mode ? l.replace(/^\s*-\s+/, '').replace(/^\s*"([^"]+)"\s*:/, '$1:').replace(/^\s*\/\/[^:]*:/, '').replace(/,\s*$/, '') : l));
    for (const [i, line] of lines.entries()) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]\s*(.*)$/);
      if (!m) continue;
      // A quoted value ends at its closing quote (a # inside it is part of it); only an unquoted one has comments.
      const raw = m[2].trim();
      // A double-quoted value may hold escaped quotes (`"{\"password\":\"…\"}"`): read to the real closing quote, then unescape.
      const dq = raw.match(/^"((?:[^"\\]|\\.)*)"/);
      const quoted = dq ? [dq[0], '"', dq[1].replace(/\\(.)/g, '$1')] : raw.match(/^(['`])(.*?)\1/);
      // Unquoted: dotenv ends the value at any #, but a shell keeps `a#b` whole. Both are redacted.
      // A quote that doesn't close on this line opens a value over several lines: its first line is still a value.
      const bare = raw.replace(/^["'`]/, '');
      // Both readings of a double-quoted value: unescaped, and as written (a shell keeps `\l` in "maple\leaf").
      const candidates = quoted ? [...new Set([quoted[2], dq ? dq[1] : quoted[2]])] : [bare.replace(/\s+#.*$/, ''), bare.replace(/#.*$/, '').trim()];
      // The rest of a value over several lines (a quote not closed on its own line): every line of it.
      const open = !quoted && raw.match(/^(["'`])/)?.[1];
      for (let j = i + 1; open && j < lines.length; j++) {
        candidates.push(lines[j].split(open)[0].trim());
        if (lines[j].includes(open)) break;
      }
      // Quoted strings inside a value (`CFG={"key":"…"}`) can be said on their own.
      for (const v of [...candidates]) for (const q of v.matchAll(/"([^"]{6,})"|'([^']{6,})'/g)) candidates.push(q[1] ?? q[2]);
      const secretKey = SECRET_NAME.test(m[1].split('.').pop()) || SECRET_NAME.test(m[1]);
      if (mode === 'keys' && !secretKey) continue; // a compose file's image names and ports are not secrets
      // The password inside a connection string (user, colon, password, @ host) can be said on its own.
      const fromUrl = new Set();
      for (const url of candidates) {
        const pw = url.match(/^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:([^/\s@]+)@/i)?.[1];
        if (pw) { fromUrl.add(pw); try { fromUrl.add(decodeURIComponent(pw)); } catch { /* not encoded */ } }
      }
      candidates.push(...fromUrl);
      for (const value of new Set(candidates)) {
        if (FLAG_VALUE.test(value)) continue;
        // A secret-named key's value always goes (`ADMIN_PIN=007`, `DB_PASSWORD=dev`): a short or plain one
        // as a whole word only, so `dev` doesn't also cut "devops" apart.
        if (secretKey || fromUrl.has(value)) {
          if (value.length < 3) continue;
          (value.length < 8 || PLAIN_VALUE.test(value) ? words : values).add(value);
          continue;
        }
        // Any other value long enough to be one (`APP_NAME=shop`, `PORT=3000` stay readable); a shorter one that mixes
        // letters with digits or symbols (`hunter2`) as a whole word.
        if (PLAIN_VALUE.test(value) || SHORT_NUMBER.test(value)) continue;
        if (value.length >= 8) values.add(value);
        else if (value.length >= 4 && /[a-z]/i.test(value) && /[^a-z]/i.test(value)) words.add(value);
      }
    }
  }
  for (const v of secretKeyValues(root)) (v.length < 8 ? words : values).add(v);
  // Longest first, so a value that contains another is removed whole.
  const longestFirst = (set) => [...set].sort((a, b) => b.length - a.length);
  const found = { values: longestFirst(values), words: longestFirst(words) };
  envCache.set(root, found);
  return found;
}

// Secret-named keys in any text file of the project, whatever the syntax: `SECRET_KEY = '…'` (settings.py),
// `ENV API_TOKEN=…` (Dockerfile), `DEPLOY_TOKEN := …` (Makefile), `password: …` (YAML), `define('DB_PASSWORD', '…')`,
// `'key' => '…'` (PHP), `"token": "…"`. In code only a quoted literal counts (`password = request.form[…]` is code).
// References (`${X}`, `process.env.X`, `{{ secrets.X }}`) are not values.
// ponytail: bounded (5000 files of 256 KB); past it the scan is marked incomplete like the .env scan.
const CODE_EXT = /\.(m?[jt]sx?|cjs|py|rb|php|go|rs|java|kt|cs|swift|scala|ex|exs|lua|pl|sh|bash|zsh)$/i;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|jar|woff2?|ttf|otf|mp[34]|mov|lock|min\.js|map|wasm|so|dylib|exe|bin|sqlite|db)$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|go\.sum)$/i;
const REFERENCE = /^\$|\$\{|\{\{|process\.env|os\.environ|getenv|ENV\[|<%|%\(|^\*+$|^x+$|^(changeme|your[\w-]*|placeholder|example|redacted|secret|password|token|none|null|undefined|todo)$/i;
const ASSIGN = new RegExp(String.raw`(?:^|[\s{(,;])(?:export\s+|ENV\s+|ARG\s+|set\s+|const\s+|let\s+|var\s+|\$)?["']?(${SECRET_KEY_NAME})["']?\s*(?::=|\?=|=>|[=:])\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|\x60([^\x60]*)\x60|([^\s"'\x60,;#)}]+))`, 'gi');
const DOCKER_ENV = /^\s*ENV\s+([A-Za-z_]\w*)\s+([^\s=]\S*)\s*$/;
const PROSE_EXT = /\.(md|mdx|txt|rst|adoc|org)$|(^|\/)[^.\/]+$/i;
const TYPE_WORD = /^(string|number|boolean|bool|int|integer|str|text|required|optional|hidden|secret|sensitive|any|object|array|null|enabled|disabled)$/i;
const DEFINE = /\bdefine\(\s*['"]([\w-]+)['"]\s*,\s*['"]([^'"]+)['"]/gi;
function secretKeyValues(root) {
  const listed = git(['ls-files', '-co', '--exclude-standard', '-z'], root);
  const files = listed === null ? [] : listed.split('\0').filter((f) => f && !BINARY_EXT.test(f) && !f.split('/').some((d) => SKIP_DIRS.has(d)));
  if (files.length > 5000) envIncomplete.add(root);
  const out = new Set();
  for (const f of files.slice(0, 5000)) {
    let text;
    try { const st = fs.statSync(path.join(root, f)); if (!st.isFile() || st.size > 256 * 1024) continue; text = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
    if (text.includes('\0')) continue;
    const code = CODE_EXT.test(f);
    for (const m of text.matchAll(DEFINE)) if (SECRET_NAME.test(m[1])) out.add(m[2]);
    const prose = PROSE_EXT.test(f) && !/(^|\/)(Dockerfile|Makefile|Procfile|Justfile|Containerfile)$/.test(f);
    for (const line of text.split(/\r?\n/)) {
      if (line.length > 2000) continue;
      const env = line.match(DOCKER_ENV);
      if (env && SECRET_NAME.test(env[1]) && env[2].length >= 4 && !REFERENCE.test(env[2])) out.add(env[2]);
      for (const m of line.matchAll(ASSIGN)) {
        const quoted = m[2] ?? m[3] ?? m[4];
        if (code && quoted === undefined) continue;
        const v = (quoted ?? m[5] ?? '').trim();
        if (v.length < 4 || FLAG_VALUE.test(v) || REFERENCE.test(v) || TYPE_WORD.test(v) || PLAIN_VALUE.test(v)) continue;
        if (prose && quoted === undefined && !/\d/.test(v)) continue; // "password: hashed with bcrypt" in a doc is prose
        // A bare `key`, `pin`, `auth` is a common name in code (`key = 'version'`, React's `key`): only a value that looks like one.
        if (/^(key|pin|auth|sig|signature|salt|seed|pass|pw)$/i.test(m[1]) && !((/\d/.test(v) && v.length >= 8) || v.length >= 16)) continue;
        if (!quoted && /^[A-Za-z_][\w.]*(\(|\[|$)/.test(v) && !/\d/.test(v) && !/[-+!@#%^&*]/.test(v) && code) continue;
        out.add(v);
      }
    }
  }
  return out;
}

// Shannon entropy in bits per character: random keys are high, words and identifiers are low.
function entropy(s) {
  const counts = {};
  for (const c of s) counts[c] = (counts[c] || 0) + 1;
  return Object.values(counts).reduce((h, n) => h - (n / s.length) * Math.log2(n / s.length), 0);
}

// A long random-looking value in no known format: mixed case and digits, or a long hex string.
const RANDOMISH = /[A-Za-z0-9+/_=-]{20,}/g;
function looksRandom(token) {
  if (/^[a-f0-9]{32,}$/i.test(token)) return true; // hex keys (a full git SHA goes too: safe side)
  if (/^[a-f0-9]{20,}$/i.test(token) && /\d/.test(token) && /[a-f]/i.test(token)) return true; // shorter hex tokens
  const bare = token.replace(/^[-/]+|[-/=]+$/g, '');
  if (bare.length < 20 || /\/[a-z]+\//.test(bare)) return false; // `src/pages/checkout/...` is a path
  return /[a-z]/.test(bare) && /[A-Z]/.test(bare) && /\d/.test(bare) && entropy(bare) >= 3.5;
}

// Not a secret, though under a secret-sounding name: a plain word ("password: required", "auth: optional") or, under a
// bare `key`/`pin`/`auth`, a readable id ("flag key: checkout-redesign-2026").
function plainSetting(key, value) {
  const v = String(value).replace(/^(["'`])(.*)\1$/, '$2').replace(/[.,;:)]+$/, '');
  if (/^(required|optional|hashed|bcrypt|argon2i?d?|scrypt|hidden|masked|enabled|disabled|encrypted|rotated|rotating|reset|expired|empty|unset|changed|invalid|valid|sensitive|secret|string|text|none|null|redacted|configurable|mandatory|missing|set)$/i.test(v) && !/^["'`]/.test(value)) return true;
  return /^["'`]?(key|pin|auth|sig|seed|flag[ _-]?key)["'`]?$/i.test(key.trim()) && /^[a-z]+([-_][a-z0-9]+)+$/.test(v) && (v.match(/[a-z]{3,}/g) || []).length >= 2;
}

// Values a text names as a secret ("the password is `…`"): redacted wherever else they appear too.
// `user:{id}:profile`, `<token>`, `${API_KEY}`: a template or placeholder, not a value.
const TEMPLATE = /[{}<>]|\$\w/;
export function secretsSaid(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(PROSE_SECRET)) {
    const [, , dq, sq, bq, bare] = m;
    const v = dq ?? sq ?? bq ?? (bare && (/\d/.test(bare) || bare.length >= 12) ? bare : null);
    if (v && v.length >= 4) out.push(v);
  }
  for (const m of String(text ?? '').matchAll(PROSE_SECRET_BARE)) {
    const v = m[1].replace(/[.)]+$/, '');
    if (v.length >= 4 && (/\d/.test(v) || v.length >= 12) && !/^(the|this|that|from|with|for|and|file|value|rotation|redacted)$/i.test(v) && !v.includes('[redacted]') && !v.includes('/')) out.push(v);
  }
  for (const m of String(text ?? '').matchAll(PROSE_SECRET_FAR)) {
    const v = m[1].replace(/[.)]+$/, '');
    if (/\d/.test(v) && !/^v?\d+(\.\d+)+$/.test(v) && !v.includes('[redacted]') && !v.includes('/')) out.push(v); // not a version (`is 2.0.1`)
  }
  for (const m of String(text ?? '').matchAll(PROSE_CODES)) out.push(...m[1].split(/[\s,]+/).filter((v) => v.length >= 4));
  for (const m of String(text ?? '').matchAll(PROSE_PHRASE)) out.push(m[1]);
  for (const m of String(text ?? '').matchAll(PROSE_LOGIN)) { const v = m[1].replace(/[.)]+$/, ''); if (!v.includes('[redacted]')) out.push(v); }
  // `REDIS_PASSWORD=…`, `api_key: …`: the value of a secret-named key too.
  for (const m of String(text ?? '').matchAll(KEY_VALUE)) {
    if (plainSetting(m[1], m[3])) continue;
    const v = m[3].replace(/^(["'`])(.*)\1$/, '$2').replace(/[`'".,;:)\]]+$/, '').replace(/^[`'"(\[]+/, ''); // not the Markdown around it: `KEY=value`, KEY: `value`.
    if (v.length >= 4 && !v.includes('[redacted]')) out.push(v);
  }
  return out.filter((v) => !TEMPLATE.test(v));
}

export function redact(text, root, said = secretsSaid(text)) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (const v of [...said].sort((a, b) => b.length - a.length)) out = out.split(v).join('[redacted]');
  const env = envValues(root);
  for (const value of env.values) out = out.split(value).join('[redacted]');
  for (const word of env.words) out = out.replace(new RegExp(`(?<![\\w])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`, 'g'), '[redacted]');
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[redacted]');
  out = out.replace(PROSE_SECRET, (m, head, dq, sq, bq, bare) => {
    const q = dq != null ? '"' : sq != null ? "'" : bq != null ? '`' : '';
    return q ? `${head}${q}[redacted]${q}` : /\d/.test(bare) || bare.length >= 12 ? `${head}[redacted]` : m;
  });
  out = out.replace(AUTH_HEADER, authHeader);
  out = out.replace(COOKIE_HEADER, (_, head, pairs) => `${head}${pairs.replace(/=[^;\s]+/g, '=[redacted]')}`);
  out = out.replace(URL_PASSWORD, '$1[redacted]@');
  out = out.replace(URL_SECRET_PARAM, '$1[redacted]');
  out = out.replace(KEY_VALUE, (m, key, sep, value) => (plainSetting(key, value) ? m : `${key}${sep}[redacted]`));
  // A digest (`sha256:…`) or a commit SHA named as one ("commit 3f2a…", 40 hex) is an id, not a key.
  out = out.replace(RANDOMISH, (t, at, all) => (looksRandom(t) && !/(sha\d*[:@-]|commit|rev(ision)?|sha|digest)\s*$/i.test(all.slice(Math.max(0, at - 12), at)) && !/^[a-f0-9]{40}$/.test(t) ? '[redacted]' : t));
  return out;
}

// ---------- load / save ----------

const emptyStore = () => ({ version: 1, nextId: 1, rules: [] });

// rules.json after a git merge of two branches that both added rules: take both sides.
function fromConflict(text) {
  if (!/^<<<<<<< /m.test(text)) return null;
  const side = (keep) => {
    let state = 'both';
    return text.split('\n').filter((line) => {
      if (/^<<<<<<< /.test(line)) { state = 'ours'; return false; }
      if (/^\|\|\|\|\|\|\| /.test(line) && state === 'ours') { state = 'base'; return false; } // diff3 style: the common ancestor
      if (/^=======\s*$/.test(line) && (state === 'ours' || state === 'base')) { state = 'theirs'; return false; }
      if (/^>>>>>>> /.test(line)) { state = 'both'; return false; }
      return state === 'both' || state === keep;
    }).join('\n');
  };
  try {
    const ours = JSON.parse(side('ours'));
    const theirs = JSON.parse(side('theirs'));
    const rules = [...ours.rules];
    for (const r of theirs.rules) {
      const same = rules.find((x) => x.id === r.id);
      if (same && same.text === r.text && same.when === r.when) {
        if (same.status === 'active' && r.status !== 'active') Object.assign(same, r); // ended on the other branch
        continue;
      }
      rules.push(r);
    }
    return { ...emptyStore(), ...ours, rules };
  } catch {
    return null;
  }
}

// Two rules with one id (two branches each made an r5): renumber the later ones.
function uniqueIds(store) {
  const seen = new Set();
  let next = Math.max(store.nextId || 1, ...store.rules.map((r) => Number(String(r.id).slice(1)) + 1 || 1));
  for (const r of store.rules) {
    if (seen.has(r.id)) {
      const old = r.id;
      r.id = `r${next++}`;
      r.renumberedFrom = old;
    }
    seen.add(r.id);
  }
  store.nextId = next;
  return store;
}

// A store that cannot be read is never overwritten: `corrupt` is set, and save / renderViews refuse,
// so the rules already in CLAUDE.md are not wiped by an empty store.
export function load(root) {
  const file = path.join(root, STORE_DIR, 'rules.json');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return emptyStore();
    return { ...emptyStore(), corrupt: path.join(STORE_DIR, 'rules.json') }; // there but unreadable (permissions): never overwritten
  }
  try {
    const data = JSON.parse(text);
    if (!Array.isArray(data.rules)) throw new Error('no rules array');
    return uniqueIds({ ...emptyStore(), ...data });
  } catch {
    const merged = fromConflict(text);
    if (merged) {
      const store = uniqueIds(merged);
      store.mergedConflict = true;
      return store;
    }
    return { ...emptyStore(), corrupt: path.join(STORE_DIR, 'rules.json') };
  }
}

export function writeAtomic(file, text) {
  try { file = fs.realpathSync(file); } catch { /* new file */ } // write through a symlink, never replace it
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

export function save(root, store) {
  if (store.corrupt) throw new Error(`${store.corrupt} cannot be read (fix the JSON or the git conflict in it), so nothing was saved`);
  const { corrupt, mergedConflict, ...data } = store;
  writeAtomic(path.join(root, STORE_DIR, 'rules.json'), `${JSON.stringify(data, null, 2)}\n`);
  // Two branches that both add to the log merge without a conflict (git's built-in union merge).
  const attributes = path.join(root, STORE_DIR, '.gitattributes');
  if (!fs.existsSync(attributes)) fs.writeFileSync(attributes, 'history.jsonl merge=union\n');
  if (mergedConflict) {
    const log = path.join(root, STORE_DIR, 'history.jsonl');
    try { fs.writeFileSync(log, fs.readFileSync(log, 'utf8').split('\n').filter((l) => !/^(<<<<<<<|\|\|\|\|\|\|\||=======|>>>>>>>)/.test(l)).join('\n')); } catch { /* no log */ }
  }
}

export function appendHistory(root, entry) {
  const file = path.join(root, STORE_DIR, 'history.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

// The git folder all worktrees of this repo share, or null outside git. Read from the files
// (`.git` is a folder, or in a worktree a file naming one whose `commondir` points back): no git process,
// since every hook needs it.
const commonDirs = new Map();
function commonGitDir(root) {
  if (commonDirs.has(root)) return commonDirs.get(root);
  let found = null;
  for (let d = path.resolve(root); ; d = path.dirname(d)) {
    const dotGit = path.join(d, '.git');
    try {
      if (fs.statSync(dotGit).isDirectory()) { found = dotGit; break; }
      const gitdir = path.resolve(d, fs.readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/m)[1].trim());
      let common = gitdir;
      try { common = path.resolve(gitdir, fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim()); } catch { /* not a worktree */ }
      found = common;
      break;
    } catch { /* keep walking */ }
    if (path.dirname(d) === d) break;
  }
  commonDirs.set(root, found);
  return found;
}

// Counters live in the shared git folder, so every worktree of a repo adds to the same counts
// (a failure in two worktrees is two sessions) and they never show up as a change to commit.
// A second store in the same repo (`packages/api` with its own .claude/nsit) gets its own counters, under an opaque name.
export function stateFile(root) {
  const common = commonGitDir(root);
  if (!common) return path.join(root, STORE_DIR, 'state.json');
  const top = repoTop(root);
  const ns = top ? path.relative(top, path.resolve(root)).split(path.sep).join('/') : '';
  return path.join(common, 'nsit', ns ? `state-${crypto.createHash('sha1').update(ns).digest('hex').slice(0, 12)}.json` : 'state.json');
}

// Small JSON state that outlives sessions: how often rules were broken, shown and blocked,
// a session counter, and commands that keep failing (the command and the kind of failure only).
export function loadState(root) {
  const empty = { sessions: 0, violations: {}, usage: {}, failures: {} };
  const file = stateFile(root);
  const old = path.join(root, STORE_DIR, 'state.json');
  if (file !== old && !fs.existsSync(file) && fs.existsSync(old)) {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.renameSync(old, file); } catch { /* read it where it is */ }
  }
  for (const f of [file, old]) {
    try {
      const state = { ...empty, ...JSON.parse(fs.readFileSync(f, 'utf8')) };
      for (const x of Object.values(state.failures)) delete x.error; // older versions kept an error line: drop it
      // Older versions keyed written-rule counts by the line's text: keep only rule ids and opaque keys.
      for (const k of Object.keys(state.violations)) if (!/^(r\d+|[a-f0-9]{12})$/.test(k)) delete state.violations[k];
      return state;
    } catch { /* next */ }
  }
  return empty;
}

export function saveState(root, state) {
  writeAtomic(stateFile(root), `${JSON.stringify(state, null, 2)}\n`);
}

// An enforced rule is lifted by the person, never by Claude on its own. No word list decides what "lifts" means: to retire
// or loosen one, Claude quotes the person's words ("said"), and nsit checks they are in the person's latest message
// (kept, redacted, for 2 hours next to the counters in the git folder, which only the hooks write: Claude's edits and
// shell writes there are denied, so it can't put words in the person's mouth; never committed). The quote goes into the history and is shown
// to the person on screen, so a stretched reading ("add a health endpoint" as a lift) is seen and undone at once.
const promptFile = (root) => stateFile(root).replace(/\.json$/, '.prompt.json');
const squash = (t) => String(t || '').toLowerCase().replace(/[^\p{L}\p{N}#]+/gu, ' ').trim();
export function saveLatestPrompt(root, text) {
  const said = redact(String(text || ''), root);
  // Sentences too, with their end mark: words in a question or an if/when clause lift nothing.
  const sentences = (said.match(/[^.!?;\n]+[.!?;\n]*/g) || []).map((x) => ({ text: squash(x), question: /\?/.test(x) }));
  try { writeAtomic(promptFile(root), JSON.stringify({ text: squash(said), sentences, at: Date.now() })); } catch { /* fail open */ }
}
// Does the new rule keep everything the old one blocked? Same or more commands and paths, no new exceptions, no
// narrower scope, no end the old one didn't have. Anything less is a loosening.
export function loosens(old, input) {
  if (!(old.enforce || old.check)) return false;
  const norm = (xs) => list(xs).map((x) => x.trim().replace(/\s+/g, ' '));
  const covers = (a, b) => norm(b).every((x) => norm(a).includes(x));
  const e = input.enforce === true ? { commands: old.enforce?.commands, paths: old.enforce?.paths } : input.enforce;
  if (old.enforce && (!e || !covers(e.commands, old.enforce.commands) || !covers(e.paths, old.enforce.paths) || !covers(old.enforce.unless, e.unless))) return true;
  if (old.check && (!input.check || !covers(input.check.forbid, old.check.forbid))) return true;
  const scope = normalizeScope(input.scope || {});
  if (old.scope.paths.length ? !covers(scope.paths, old.scope.paths) && scope.paths.length : scope.paths.length) return true;
  if (input.until && JSON.stringify(parseUntil(input.until)) !== JSON.stringify(old.until ? { type: old.until.type, value: old.until.value } : null)) return true;
  return false;
}
// The words that tie a quote to this rule: its text, reason, end, paths, commands and id.
const ruleVocabulary = (rule) => new Set(squash([rule.id, rule.text, rule.why, rule.until?.value, ...rule.scope.paths, ...rule.scope.commands, ...rule.scope.keywords,
  ...(rule.enforce?.paths || []), ...(rule.enforce?.commands || [])].filter(Boolean).join(' ')).split(' ').filter((w) => w.length >= 3 && !LIFT_STOP.has(w)));
// Words that end or loosen something. Without one, a quote only shares words with the rule ("explain why checkout is frozen").
const LIFTS = /\b(lift(ed)?|drop(ped)?|remove[d]?|retire[d]?|unfreeze|unfrozen|unblock(ed)?|unlock(ed)?|off|over|done|finished|obsolete|no longer|not needed|anymore|any more|go ahead|fine|ok|okay|allowed|free to|can|may|ignore|expired?|ended|cancel(led)?|scrap|forget|back|merged|landed|shipped)\b/;
const POINTS = /\b(it|that|this|rule|ban|block|freeze|lock|restriction)\b/;
const LIFT_STOP = new Set('the and for with not are was you your our this that from have has can now all any its into out off but yes'.split(' '));
export function assertLiftable(root, rule, said, { byPerson = false, others = [] } = {}) {
  if (!rule || !(rule.enforce || rule.check)) return null;
  if (byPerson) return null; // `nsit retire <id> --by-person` in the person's own terminal (the CLI refuses it anywhere else)
  let latest = null;
  try { latest = JSON.parse(fs.readFileSync(promptFile(root), 'utf8')); } catch { /* none */ }
  const fresh = latest && Date.now() - latest.at < 2 * 3600 * 1000;
  // Recorded since the person's latest message, and not in place of an older rule: Claude is still setting down what they
  // just said (a NARROW or SCOPE note). A rule that replaced an enforced one is that rule, and needs the words like it.
  if (!rule.replaces && rule.createdAt && (fresh ? rule.createdAt >= latest.at : !latest && Date.now() - rule.createdAt < 10 * 60 * 1000)) return null;
  const quote = squash(said);
  const text = fresh ? ` ${latest.text} ` : '';
  const at = quote ? text.indexOf(` ${quote} `) : -1;
  // Their whole message ("yes", "go ahead, retire it"), or words of it about this rule ("the checkout freeze is off"), not
  // under a "not" ("do not lift the checkout freeze") and not any two words ("add a").
  const whole = quote && quote === latest?.text;
  // Its own words, or a pointer ("drop it", "the freeze is off") naming nothing of another rule ("the checkout freeze").
  const mine = ruleVocabulary(rule);
  const theirs = new Set(others.filter((o) => o.id !== rule.id).flatMap((o) => [...ruleVocabulary(o)]).filter((w) => !mine.has(w)));
  const aboutRule = quote.split(' ').some((w) => mine.has(w)) || (POINTS.test(quote) && !quote.split(' ').some((w) => theirs.has(w)));
  const negated = at > 0 && /\b(not|don ?t|didn ?t|never|no|dont|won ?t|wouldn ?t|shouldn ?t)\s+(\w+\s+){0,2}$/.test(text.slice(0, at + 1));
  // The sentence the words are in: a question ("is the freeze over?") or a condition ("if Sara is back…") lifts nothing.
  const sentence = (latest?.sentences || []).find((x) => ` ${x.text} `.includes(` ${quote} `));
  const before = sentence ? sentence.text.slice(0, sentence.text.indexOf(quote)) : '';
  const hedged = sentence && (sentence.question || /\b(if|when|once|after|until|unless|before|whether|would|could)\b/.test(before));
  // The rule's own end, said as having happened ("Sara is back from leave" for "until Sara is back from leave").
  const endWords = rule.until?.type === 'said' ? squash(rule.until.value).split(' ').filter((w) => w.length >= 3 && !LIFT_STOP.has(w)) : [];
  const endSaid = endWords.length > 0 && endWords.filter((w) => quote.split(' ').includes(w)).length * 2 >= endWords.length;
  // A bare reply ("yes", "go ahead") answers Claude's question about this rule; anything longer must end or loosen it.
  if (at >= 0 && !negated && !hedged && ((whole && quote.split(' ').length <= 3) || (quote.split(' ').length >= 2 && aboutRule && (LIFTS.test(quote) || endSaid)))) return String(said).trim();
  throw new Error(`${rule.id} "${rule.text}" is enforced: only the person lifts it. Add "said": their exact words from their latest message that end or loosen this rule (they are shown back to them). ${said ? (at < 0 ? 'Those words are not in their latest message. ' : negated ? 'In their message those words are under a "not". ' : hedged ? 'In their message those words are a question or a condition. ' : 'Those words do not end or loosen this rule. ') : ''}If they didn't say so, don't: tell them why the rule is in your way and ask. The person can also run \`nsit retire ${rule.id} --by-person\` in their own terminal. Nothing was changed`);
}

// One writer at a time per repo: sessions running side by side must not lose each other's rules.
// The lock is a file made with O_EXCL; a lock older than 30 s is from a process that died.
// Hooks fail open: after waiting, they go on without the lock rather than stop the session.
// `required` (nsit add, retire, replay) refuses instead, so a rule is never saved over another writer's.
export function withLock(root, fn, { waitMs = 5000, required = false } = {}) {
  // The real path: a symlink and the real folder name the same store, so they must share one lock.
  const where = commonGitDir(root) || path.resolve(root);
  let real = where;
  try { real = fs.realpathSync(where); } catch { /* keep the spelling */ }
  const key = crypto.createHash('sha1').update(real).digest('hex').slice(0, 16);
  const file = path.join(os.tmpdir(), 'nsit-locks', `${key}.lock`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  let held = false;
  for (const start = Date.now(); Date.now() - start < waitMs;) {
    try {
      fs.closeSync(fs.openSync(file, 'wx'));
      held = true;
      break;
    } catch {
      try { if (Date.now() - fs.statSync(file).mtimeMs > 30000) fs.rmSync(file, { force: true }); } catch { /* gone */ }
      Atomics.wait(sleeper, 0, 0, 10 + Math.floor(Math.random() * 20));
    }
  }
  if (!held && required) throw new Error('another session is saving rules right now: nothing was saved, run the same command again');
  try {
    return fn();
  } finally {
    if (held) fs.rmSync(file, { force: true });
  }
}

// ---------- rule shape ----------

const UNTIL_TYPES = ['branch-merged', 'pr-merged', 'tag', 'version', 'date', 'file-exists', 'file-missing'];

// An end git can't check ("when Sara is back from leave") is kept as said, and shown so someone can end it by hand.
// The ways people write an end condition, as one of UNTIL_TYPES: a bare date, `branch:x`, `PR #12`, "the auth branch is merged".
const UNTIL_ALIASES = { branch: 'branch-merged', merged: 'branch-merged', branch_merged: 'branch-merged', 'branch-merge': 'branch-merged', pr: 'pr-merged', pr_merged: 'pr-merged', release: 'tag', exists: 'file-exists', missing: 'file-missing', deleted: 'file-missing' };
const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
function untilFromText(text) {
  const t = text.trim();
  const pad = (n) => String(n).padStart(2, '0');
  const iso = t.match(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ][\d:.]+Z?)?\b/);
  if (iso) return { type: 'date', value: `${iso[1]}-${pad(iso[2])}-${pad(iso[3])}` };
  const dmy = t.match(/\b(\d{1,2})[./](\d{1,2})[./](\d{4})\b/); // 15.01.2027: day first (US 01/15 is caught by the 13+ check)
  if (dmy) { const [d, m] = Number(dmy[1]) > 12 || dmy[0].includes('.') ? [dmy[1], dmy[2]] : [dmy[2], dmy[1]]; return { type: 'date', value: `${dmy[3]}-${pad(m)}-${pad(d)}` }; }
  // "in 2 weeks", "tomorrow", "next Friday": a date from today.
  const rel = t.match(/\bin\s+(\d+|a|one|two|three)\s+(day|week|month)s?\b/i);
  const day = (offset) => { const d = new Date(); d.setDate(d.getDate() + offset); return d.toLocaleDateString('sv'); };
  if (rel) { const n = { a: 1, one: 1, two: 2, three: 3 }[rel[1].toLowerCase()] ?? Number(rel[1]); return { type: 'date', value: day(n * { day: 1, week: 7, month: 30 }[rel[2].toLowerCase()]) }; }
  if (/\btomorrow\b/i.test(t)) return { type: 'date', value: day(1) };
  const wd = t.match(/\b(?:next|on|this)\s+(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b/i);
  if (wd) { const target = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].indexOf(wd[1].toLowerCase()); const diff = ((target - new Date().getDay() + 7) % 7) || 7; return { type: 'date', value: day(diff) }; }
  // "Jan 15 2027", "15 January 2027"
  const named = t.match(/\b(?:(\d{1,2})\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(?:(\d{1,2})(?:st|nd|rd|th)?,?\s+)?(\d{4})\b/i);
  if (named && (named[1] || named[3])) {
    const pad = (n) => String(n).padStart(2, '0');
    return { type: 'date', value: `${named[4]}-${pad(MONTHS.indexOf(named[2].toLowerCase()) + 1)}-${pad(named[1] || named[3])}` };
  }
  // "legacy/api.js is deleted", "after `src/old` is removed": a path, then gone.
  const gone = t.match(/^(?:(?:when|after|until|once|till)\s+)?(?:the\s+)?\x60?([\w.@-]*[/.][\w./@-]+?)\x60?\s+(?:is|gets|has been|was)\s+(?:deleted|removed|gone)\b/i);
  if (gone) return { type: 'file-missing', value: gone[1] };
  const pr = t.match(/\b(?:pr|pull request|merge request|mr)\s*[#!]?\s*(\d+)\b|^[#!](\d+)$|\/(?:pull|merge_requests)\/(\d+)\b|^pull\/(\d+)$/i);
  // "after PR 12 and PR 13 merge", "PRs #12, #13": every one of them.
  if (pr) {
    const rest = []; let tail = t.slice(pr.index + pr[0].length);
    for (let m; (m = tail.match(/^\s*(?:,|&|\band\b)\s*(?:(?:pr|pull request|merge request|mr)\s*)?[#!]?\s*(\d+)\b/i)); tail = tail.slice(m[0].length)) rest.push(m[1]);
    return { type: 'pr-merged', value: [pr[1] || pr[2] || pr[3] || pr[4], ...rest].join(',') };
  }
  // "the redesign branch is merged / lands", "after redesign is merged", "branch feature/x".
  const VERB = '(?:is|gets|has been|lands|land|landed|merges|merged|ships|goes in)';
  // "the redesign merges into main", "once redesign lands in main".
  const into = t.match(/^(?:(?:when|after|until|once|till)\s+)?(?:the\s+)?\x60?([\w./-]+?)\x60?\s+(?:branch\s+)?(?:merges|is merged|gets merged|lands|is landed)\s+(?:into|in|to|on)\s+\x60?(main|master|develop|trunk)\x60?\b/i);
  if (into && !/^(the|a|this|that|it|my|our|its)$/i.test(into[1])) return { type: 'branch-merged', value: into[1], ...(/^(main|master)$/i.test(into[2]) ? {} : { base: into[2] }) };
  const branch = t.match(new RegExp(`(?:^|\\b(?:when|after|until|once|till)\\s+)(?:the\\s+)?\x60?([\\w./-]+?)\x60?\\s+branch\\b`, 'i')) ||
    t.match(new RegExp(`(?:^|\\b(?:when|after|until|once|till)\\s+)(?:the\\s+)?\x60?([\\w./-]+?)\x60?\\s+(?:${VERB}\\s+)?merged\\b`, 'i')) ||
    t.match(new RegExp(`\\bbranch\\s+\x60?(?!${VERB}\\b)([\\w./-]+)\x60?`, 'i'));
  if (branch && !/^(the|a|this|that|it|my|our|its)$/i.test(branch[1])) return { type: 'branch-merged', value: branch[1] };
  // `v2`, `v2.1`, "version 2.0 ships", "release 3": any release at or past it (a tag v2.0.0 or the manifest's version).
  const version = t.match(/^(?:version|release|v)\s*`?(\d+(?:\.\d+){0,2})`?(?:\s+(?:ships|is out|is released|lands))?$/i);
  if (version) return { type: 'version', value: version[1] };
  return null;
}

// The folders a rule says it applies in: "in docs", "under src/", "in docs and src", "touching lib/", "the src folder",
// "packages/api: raw SQL only". Only where the folder ends the phrase ("in test mode", "in app code" name no folder).
const FOLDER = String.raw`\x60?[\w][\w./-]*?\/?\x60?`;
const ENDS_PHRASE = String.raw`(?=\s*$|\s*[,.;:!?)]|\s+(?:folders?|director(?:y|ies)|dirs?|packages?|trees?)\b|\s+(?:never|always|use|uses|must|should|needs?|keep|don'?t|do|we|is|are|has|have|gets?|requires?|stays?|prefer)\b)`;
export function placedFolders(text) {
  const t = String(text || '');
  const strip = (f) => f.replace(/\x60/g, '').replace(/\/+$/, '').replace(/^\.\//, '');
  const out = [];
  // A path with a slash is a folder wherever it stands ("in services/api return …"); a bare name only where it ends the phrase.
  for (const m of t.matchAll(new RegExp(String.raw`\b(?:in|inside|under|within|for|touching|touches|changing|editing)\s+(?:the\s+)?(${FOLDER}(?:\s*(?:,|\band\b|\bor\b)\s*${FOLDER})*)(?![\w/.-])`, 'gi'))) {
    const names = m[1].split(/\s*(?:,|\band\b|\bor\b)\s*/i).map(strip);
    // "Shared components belong in libs/ui": where code goes, a rule for the code written everywhere else.
    if (/\b(belongs?|go(es)?|lives?|put|move[sd]?|kept)\s+(?:\w+\s+){0,2}$/i.test(t.slice(Math.max(0, m.index - 30), m.index + m[0].indexOf(m[1]) - (m[0].length - m[0].trimStart().length)).replace(/\b(?:in|inside|under|within|for)\s+(?:the\s+)?$/i, ''))) continue;
    if (names.some((n) => n.includes('/')) || new RegExp(`^${ENDS_PHRASE}`, 'i').test(t.slice(m.index + m[0].length))) out.push(...names);
  }
  for (const m of t.matchAll(/\b(?:the\s+)?\x60?([\w][\w./-]*?)\/?\x60?\s+(?:folder|directory|dir)\b/gi)) out.push(strip(m[1]));
  // "apps/admin: …", "libs/ui components need a story", "Admin screens (apps/admin) must …": a path that opens the
  // sentence or names its subject.
  const lead = t.match(/^\s*\x60?([\w][\w.-]*\/[\w./-]*?)\/?\x60?(?:\s*:|\s+(?!and\b|or\b)[a-z])/);
  if (lead) out.push(strip(lead[1]));
  // A bare folder name that opens the sentence as its subject: "e2e specs must…", "Client code may not…", "The api package
  // returns…", "On the server, …", "Scripts must be idempotent". Only a folder that exists counts (checked by the caller);
  // "Server costs", "API keys" or "Tests must pass" (the whole project's tests) stay project-wide.
  const bare = t.match(/^\s*(?:in\s+)?(?:the\s+)?([a-z][\w-]*)\s+(?:specs?|code|changes|screens?|packages?|pages?|components?|files?|modules?|handlers?|routes?|views?|templates?|controllers?|models?|services?|workers?|jobs?)\b(?!\s+(?:of|for)\b)/i) ||
    t.match(/^\s*on the ([a-z][\w-]*),/i) || t.match(/^\s*in\s+(?:the\s+)?([a-z][\w-]*)\s+logs\b/i) || t.match(/^\s*([a-z][\w-]*):\s/i) ||
    t.match(/^\s*(?!(?:tests?|specs?|docs?|src|lib|build|dist|code)\b)([a-z][\w-]*)\s+(?:must|are|need)\s+(?:be\s+)?(?:append-only|idempotent|immutable|executable|reversible|stateless)\b/i);
  if (bare) out.push(bare[1].toLowerCase());
  for (const m of t.matchAll(/\(\x60?([\w][\w.-]*\/[\w./-]*?)\/?\x60?\)/g)) out.push(strip(m[1]));
  return [...new Set(out.filter(Boolean))];
}

// A date that is on the calendar: `2027-13-45` is refused, not kept as an end that never comes.
export function parseUntil(until) {
  const u = readUntil(until);
  if (u?.type === 'date' && !(Date.parse(`${u.value}T00:00:00Z`) && new Date(`${u.value}T00:00:00Z`).toISOString().startsWith(u.value))) throw new Error(`until date ${u.value} is not a real date: use YYYY-MM-DD`);
  return u;
}
function readUntil(until) {
  if (!until) return null;
  let m = typeof until === 'object' ? [null, until.type, until.value] : String(until).match(/^([a-z_-]+):(.+)$/i);
  if (m && UNTIL_ALIASES[String(m[1]).toLowerCase()]) m = [null, UNTIL_ALIASES[String(m[1]).toLowerCase()], m[2]];
  if (m && m[1] === 'pr-merged') m = [null, m[1], String(m[2]).replace(/^\s*(?:pr\s*)?[#!]?/i, '')];
  if (m && m[1] === 'date') { const d = untilFromText(String(m[2] ?? '')); if (d?.type === 'date') m = [null, 'date', d.value]; }
  if (m && m[1] === 'version') m = [null, 'version', String(m[2]).replace(/^\s*(>=|=>|>|=|\^|~|v)\s*/i, '')]; // `>=2.0.0` means 2.0.0 or later
  if (!m || !UNTIL_TYPES.includes(m[1])) {
    const text = typeof until === 'object' ? [until.type, until.value].filter(Boolean).join(': ') : String(until);
    const known = untilFromText(m && m[1] === 'said' ? String(m[2]) : text);
    if (known) return known;
  }
  if (m && m[1] === 'said' && String(m[2] ?? '').trim()) return { type: 'said', value: String(m[2]).trim() };
  if (!m || !UNTIL_TYPES.includes(m[1]) || !String(m[2] ?? '').trim()) {
    const text = typeof until === 'object' ? [until.type, until.value].filter(Boolean).join(': ') : String(until);
    if (!text.trim()) throw new Error(`until must be one of ${UNTIL_TYPES.map((t) => `${t}:<value>`).join(', ')}`);
    return { type: 'said', value: text.trim() };
  }
  const value = String(m[2]).trim();
  if (m[1] === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('until date must be YYYY-MM-DD');
  return { type: m[1], value };
}

const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String).map((s) => s.trim()).filter(Boolean);

// A check's forbidden texts. A list, or one string in rules kept before lists were allowed.
export const forbidden = (rule) => list(rule.check?.forbid);

export function normalizeScope(scope = {}) {
  const examples = list(scope.examples).slice(0, 8);
  return { paths: list(scope.paths), commands: list(scope.commands), keywords: list(scope.keywords), ...(examples.length && { examples }) };
}

export const isProjectWide = (rule) =>
  !rule.scope.paths.length && !rule.scope.commands.length && !rule.scope.keywords.length;
// In the CLAUDE.md block: project-wide rules only. A rule or lesson for one package (`packages/billing/**`), one kind of
// task ("release") or one command (`make publish`) is brought up at that moment instead, so an unrelated session never
// reads it and the root file doesn't grow with every package's lessons.
export const alwaysLoaded = (rule) => isProjectWide(rule);

// Backticked tokens in a rule's text: what the rule depends on still existing.
export function backticked(text) {
  return [...String(text).matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
}

// Memoized: the cleanup scan compares every instruction line with every other one.
const wordCache = new Map();
const words = (s) => {
  let w = wordCache.get(s);
  if (!w) wordCache.set(s, (w = new Set(String(s).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((x) => x.length > 2))));
  return w;
};

export function similarity(a, b) {
  const A = words(a);
  const B = words(b);
  if (!A.size || !B.size) return 0;
  let common = 0;
  for (const w of A) if (B.has(w)) common++;
  return common / (A.size + B.size - common);
}

export const active = (store) => store.rules.filter((r) => r.status === 'active');

// ---------- paths ----------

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
    else if (c === '{' && g.indexOf('}', i) > i) { // {ts,tsx}
      const end = g.indexOf('}', i);
      re += `(?:${g.slice(i + 1, end).split(',').map((alt) => alt.replace(/[.+^${}()|[\]\\*?]/g, '\\$&')).join('|')})`;
      i = end;
    }
    else if (c === '[' && /^\[(!?.|!?.-.)\]/.test(g.slice(i))) { // `src/[g]enerated` as the shell reads it, or spelled as is
      const end = g.indexOf(']', i);
      const set = g.slice(i + 1, end).replace(/^!/, '^').replace(/[\\\]]/g, '\\$&');
      re += `(?:${g.slice(i, end + 1).replace(/[.+^${}()|[\]\\*?]/g, '\\$&')}|[${set}])`;
      i = end;
    }
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  if (g.endsWith('/')) re += '.*';
  return new RegExp(`^${re}$`);
}

// macOS and Windows disks ignore case: `src/Checkout/x.ts` is a file in `src/checkout/`.
const FOLD_CASE = process.platform === 'darwin' || process.platform === 'win32';
export function pathMatches(relPath, patterns) {
  const fold = (t) => (FOLD_CASE ? t.toLowerCase() : t);
  return patterns.some((p) => {
    const clean = fold(p.replace(/^\.\//, ''));
    const rel = fold(relPath);
    if (!/[*?{[]/.test(clean)) return rel === clean.replace(/\/$/, '') || rel.startsWith(`${clean.replace(/\/$/, '')}/`);
    return globToRegExp(clean).test(rel);
  });
}

const matchesGlob = (f, g) => pathMatches(f, [g]);

// ---------- what a rule is for and against ----------

// Tools a rule can be for or against, besides anything backticked and the project's own dependencies.
export const TOOL_WORDS = new Set(('npm pnpm yarn bun npx pip pipenv poetry uv conda cargo go gradle maven mvn make cmake docker podman ' +
  'node deno jest vitest mocha jasmine ava playwright cypress puppeteer pytest unittest rspec prettier eslint biome ' +
  'tslint standard rome black ruff flake8 pylint mypy isort tsc babel swc esbuild webpack vite rollup parcel turbo nx lerna ' +
  'moment dayjs date-fns luxon lodash underscore ramda axios fetch got superagent redux zustand mobx recoil jotai ' +
  'tailwind tailwindcss bootstrap sass less styled-components emotion prisma drizzle typeorm sequelize knex mongoose ' +
  'express fastify koa nest nestjs next nuxt remix gatsby react vue svelte angular solid jquery graphql apollo trpc rest ' +
  'flutter dart kotlin swift java python ruby rails django flask fastapi php laravel composer terraform helm kubectl ' +
  'svn force-push tabs spaces semicolons callbacks default-export named-export').split(/\s+/));
const AGAINST = /\b(never|not|don'?t|do not|no|avoid|stop|instead of|rather than|over|without|ban(ned)?|forbid(den)?|drop(ped)?|deprecated)\b/i;
const QUALIFIER = /\b(unless|without|except|only if|only when|before|after|until|in|when|while|during|on|inside|outside|against|if)\b/i;
const DIRECTIVE = /\b(use|using|prefer|always|never|don'?t|do not|avoid|only|must|should|stop|instead|run|install|keep|write)\b/i;

// The project's dependencies by name, from every manifest it has: package.json, Cargo.toml, pyproject.toml (and the
// `[tool.x]` it configures), requirements*.txt, Gemfile, go.mod.
export function projectWords(root) {
  const read = (f) => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } };
  const out = new Set();
  try { const pkg = JSON.parse(read('package.json') || '{}'); for (const d of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) out.add(d.toLowerCase()); } catch { /* not JSON */ }
  const cargo = read('Cargo.toml');
  for (const block of cargo.split(/^\[/m).filter((b) => /^(workspace\.)?(dev-|build-)?dependencies\]/.test(b))) for (const m of block.matchAll(/^([\w-]+)\s*=/gm)) out.add(m[1].toLowerCase());
  const py = read('pyproject.toml');
  for (const m of py.matchAll(/["']([A-Za-z][\w.-]*)(?:\[[^\]]*\])?\s*(?:[<>=!~;].*?)?["']/g)) out.add(m[1].toLowerCase());
  for (const m of py.matchAll(/^\[tool\.([\w-]+)/gm)) out.add(m[1].toLowerCase());
  for (const m of py.matchAll(/^([\w-]+)\s*=\s*["'{^~\d]/gm)) if (/^\[tool\.poetry\.(dev-)?dependencies\]/m.test(py)) out.add(m[1].toLowerCase());
  for (const f of ['requirements.txt', 'requirements-dev.txt']) for (const m of read(f).matchAll(/^([A-Za-z][\w.-]*)/gm)) out.add(m[1].toLowerCase());
  for (const m of read('Gemfile').matchAll(/^\s*gem\s+["']([\w-]+)/gm)) out.add(m[1].toLowerCase());
  for (const m of read('go.mod').matchAll(/^\s*(?:require\s+)?([\w.-]+\/[\w./-]+)\s+v\d/gm)) out.add(m[1].split('/').pop().toLowerCase());
  // Maven artifacts and .NET packages, in the root or a project folder.
  const java = ['pom.xml', ...(git(['ls-files', '*pom.xml', '*.csproj', '*.fsproj'], root) || '').split('\n').filter(Boolean)];
  for (const f of new Set(java)) for (const m of read(f).matchAll(/<artifactId>([\w.-]+)<\/artifactId>|<PackageReference\s+Include="([\w.-]+)"/g)) out.add((m[1] || m[2]).toLowerCase());
  // Dart packages (pubspec) and Python requirements in a subfolder (`lambda/requirements.txt`).
  for (const f of ['pubspec.yaml', ...(git(['ls-files', '*/pubspec.yaml'], root) || '').split('\n').filter(Boolean)]) {
    for (const block of read(f).split(/^(?=\S)/m).filter((b) => /^(dev_)?dependencies:/.test(b))) for (const m of block.matchAll(/^ {2}([a-z_][\w]*):/gm)) out.add(m[1]);
  }
  for (const f of (git(['ls-files', '*/requirements*.txt'], root) || '').split('\n').filter(Boolean)) for (const m of read(f).matchAll(/^([A-Za-z][\w.-]*)/gm)) out.add(m[1].toLowerCase());
  return out;
}

// `Use pnpm, not npm` -> pnpm: +1, npm: -1. Only for directive lines ("use", "never", "only"…): a line
// that just mentions a tool takes no side.
// "in this repo", "for everything", "anywhere": they name the whole project, so they limit nothing.
export const WHOLE_PROJECT = /\b(for (everything|anything|all)|in (this|the|our) (repo(sitory)?|project|codebase|monorepo|app)|anywhere|everywhere|ever)\b/gi;

const stanceCache = new WeakMap();
const NO_EXTRA = new Set();
export function stances(text, extra = NO_EXTRA) {
  let cache = stanceCache.get(extra);
  if (!cache) stanceCache.set(extra, (cache = new Map()));
  if (!cache.has(text)) cache.set(text, stancesOf(text, extra));
  return cache.get(text);
}
function stancesOf(text, extra) {
  const out = new Map();
  text = String(text).replace(WHOLE_PROJECT, ' ');
  // "Don't run `pnpm test` in watch mode in CI" bans one use, not pnpm: a qualified ban takes no side.
  // So does one after a leading condition: "For CI builds, never use npm".
  if (!DIRECTIVE.test(text) || (AGAINST.test(text) && QUALIFIER.test(text))) return out;
  if (AGAINST.test(text) && /^\W*(in|for|when|while|during|on|inside|outside|if|unless|before|after|within)\b[^.;:]*,/i.test(text)) return out;
  for (const clause of clauses(text)) {
    const lower = clause.toLowerCase();
    const named = backticked(clause).flatMap((t) => [t.toLowerCase(), t.toLowerCase().split(/\s+/)[0]]);
    const words = (lower.replace(/`[^`]*`/g, ' ').match(/[a-z@][\w.@/-]*/g) || []).filter((w) => TOOL_WORDS.has(w) || extra.has(w));
    for (const t of new Set([...named.filter((n) => n.includes(' ') || TOOL_WORDS.has(n) || extra.has(n) || /[/.]/.test(n)), ...words])) {
      if (out.has(t)) continue;
      // As a whole word: `npm` inside "pnpm" is not npm ("Use pnpm instead of npm" is against npm).
      const at = lower.search(new RegExp(`(?<![\\w@/.-])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`));
      out.set(t, AGAINST.test(lower.slice(0, at < 0 ? 0 : at)) ? -1 : 1);
    }
  }
  for (const t of negatedLists(text, extra)) out.set(t, -1); // "Never use npm, yarn, or bun": all three against
  return out;
}

// Tools in a directly negated list, read before commas split it: "Never use npm, yarn, or bun" -> npm, yarn, bun.
function negatedLists(text, extra) {
  const out = [];
  for (const c of String(text).toLowerCase().replace(/`/g, '').split(/[;:.!?()—–]|\bbut\b/)) {
    const list = c.trim().match(/\b(never|not|don'?t|do not|must not|mustn'?t|no|avoid|stop)\s+(?:(?:run|use|call|execute|invoke|using)\s+)?(.+)$/)?.[2]
      .split(/\s*,\s*(?:or\s+|and\s+|nor\s+)?|\s+(?:or|and|nor)\s+/).map((t) => t.trim()).filter(Boolean);
    if (list?.length > 1 && list.every((t) => TOOL_WORDS.has(t) || extra.has(t))) out.push(...list);
  }
  return out;
}

// A line cut into clauses at punctuation, but never inside backticks: ``Never edit `src/schema.ts`.`` keeps the path whole.
export function clauses(text) {
  const out = [''];
  for (const part of String(text).split(/(`[^`]*`)/)) {
    if (part.startsWith('`')) { out[out.length - 1] += part; continue; }
    const pieces = part.split(/[,;:.!?()—–]|\s-\s|\bbut\b/i);
    out[out.length - 1] += pieces[0];
    out.push(...pieces.slice(1));
  }
  return out;
}

// The commands a rule bans outright: `Use pnpm, not npm` -> ['npm']. A tool the rule only limits
// ("never run npm audit fix", "not npm for installs") is not banned whole, so it is left out.
export function bannedCommands(text, extra) {
  text = String(text).replace(WHOLE_PROJECT, ' ');
  const avoided = [...stances(text, extra)].filter(([, side]) => side < 0).map(([t]) => t);
  // "Never use npm instead of pnpm" puts both sides under negations: which one is banned can't be read safely.
  const parts = clauses(text).map((c) => c.toLowerCase().replace(/`/g, '').trim())
    .filter((c) => !(/\b(instead of|rather than)\b/.test(c) && LEADING_NEG.test(c)));
  const banned = avoided.filter((t) => parts.some((c) => (c === t || c.endsWith(` ${t}`)) && (c === t || governs(c.slice(0, c.length - t.length)))));
  // A negated list bans every tool in it, unless the line is qualified ("In CI, never use npm or yarn": no stances at all).
  if (avoided.length) banned.push(...negatedLists(text, extra || NO_EXTRA).filter((t) => avoided.includes(t)));
  return [...new Set(banned)];
}

// The words before a tool or command put it under a negation directly: "not ", "never use ", "instead of ",
// "don't use npm or " (a list). "never push directly to main with " does not: the ban is on something else.
// "Never use npm instead of pnpm" negates both sides: neither is taken as banned.
const LEADING_NEG = /^\W*(\w+[\s,]+)?(never|don'?t|do not|must not|no|avoid|stop)\b/i;
export const governs = (before) => !(LEADING_NEG.test(before) && /\b(instead of|rather than)\s+((run|use|call|execute|invoke|using)\s+)?$/i.test(before)) &&
  /(^|\b)(never|not|don'?t|do not|must not|mustn'?t|no|avoid|stop|instead of|rather than)\s+((run|use|call|execute|invoke|using)\s+)?([\w.@/-]+\s+(or|and|nor)\s+)*$/i.test(before);

// How two instructions relate: they take opposite sides on something, or the same side on everything they share.
// `loose`: one saying all the other says on the same side counts as the same ("Always use pnpm" and
// "Use pnpm, not npm"): for a note to Claude when adding, not for a cleanup finding.
export function relation(a, b, extra, { loose = false } = {}) {
  const A = stances(a, extra);
  const B = stances(b, extra);
  const shared = [...A.keys()].filter((t) => B.has(t));
  if (!shared.length) return null;
  const against = shared.find((t) => A.get(t) !== B.get(t));
  if (against) return { kind: 'contradicts', token: against };
  const covers = (X, Y) => [...X.keys()].every((t) => Y.get(t) === X.get(t));
  const sameSides = loose ? covers(A, B) || covers(B, A) : A.size === B.size && covers(A, B);
  if (!sameSides) return null;
  // "Use pnpm to build the frontend" and "Use pnpm to run migrations" share a tool, not a task: not the same instruction.
  if (!loose) {
    const tools = new Set([...A.keys(), ...B.keys()].flatMap((t) => t.split(/[^a-z0-9]+/)));
    const [ra, rb] = [a, b].map((t) => [...words(t)].filter((w) => !FILLER.has(w) && !tools.has(w)));
    const common = ra.filter((w) => rb.includes(w)).length;
    if ((ra.length || rb.length) && common / (ra.length + rb.length - common) < 0.5) return null;
  }
  return { kind: 'duplicates', token: shared[0] };
}
const FILLER = new Set(('the and for with all any this that our its from into only always never use using prefer avoid not dont don ' +
  'instead run install keep write must should stop rather than over without please here').split(' '));

// Hand-written lines of the instruction files, outside the plugin's block.
export function handWrittenLines(root) {
  const out = [];
  for (const file of instructionFiles(root).filter((f) => !isManagedFile(f))) {
    let inBlock = false;
    let inFence = false;
    readLines(root, file).forEach((line, i) => {
      if (line.includes(MARK_START)) inBlock = true;
      if (line.includes(MARK_END)) { inBlock = false; return; }
      if (/^\s*```/.test(line)) inFence = !inFence;
      if (!inBlock && !inFence && line.trim() && !/^\s*#/.test(line)) out.push({ file, where: `${file}:${i + 1}`, text: line.trim() });
    });
  }
  return out;
}

function readLines(root, file) {
  try { return fs.readFileSync(path.join(root, file), 'utf8').split('\n'); } catch { return []; }
}

function sameScope(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// Find the active rule a new one should replace rather than sit next to.
// Only when asked: an id, the same topic, or the very same words. A rule that is only worded alike
// ("…to staging" and "…to production") can be a second agreement, so it is a note, never a replacement.
// Case, spacing and a closing full stop don't matter; other punctuation does ("C changes" is not "C++ changes").
const asWritten = (t) => t.toLowerCase().replace(/\s+/g, ' ').replace(/[\s.!]+$/, '').trim();
const sameWords = (a, b) => asWritten(a) === asWritten(b);
function findReplaced(store, input, scope) {
  if (input.replaces) return store.rules.find((r) => r.id === input.replaces && r.status === 'active') || null;
  return active(store).find((r) => (input.topic && r.topic && r.topic === input.topic) ||
    (sameScope(r.scope, scope) && sameWords(r.text, input.text))) || null;
}

// "enforce" as Claude may send it: "npm install", ["npm install"], {commands, paths, unless}, or true
// (block what the scope names). "unless" lists the forms that stay allowed (`flutter test test/`),
// and a command ending in `$` means exactly that, with nothing after it.
function enforceOf(value, scope, clean) {
  if (!value) return undefined;
  if (value === true) {
    if (!scope.commands.length && !scope.paths.length) throw new Error('"enforce": true blocks what "scope" names, but the scope has no commands or paths: give "enforce": {"commands": [...]} or {"paths": [...]}');
    value = { commands: scope.commands, paths: scope.paths };
  }
  const shaped = typeof value === 'string' || Array.isArray(value) ? { commands: value } : value;
  if (typeof shaped !== 'object') throw new Error('"enforce" must be a command, a list of commands, or {"commands": [...], "paths": [...]}');
  const out = { commands: list(shaped.commands).map(clean), paths: list(shaped.paths).map(clean) };
  if (!out.commands.length && !out.paths.length) return undefined;
  const unless = list(shaped.unless).map(clean);
  return unless.length ? { ...out, unless } : out;
}

// Folder globs in a rule (`packages/billing/**`) whose text names something only a few files there are ("schema" ->
// schema.sql): those files. Words of the folder's own path, and words every rule uses, don't count.
const VAGUE_WORDS = new Set('leave alone until branch merged merges merge lands land code file files folder package packages this that these those with without there their about change changes changing touch edit edits every whole rewriting reworking rework redesign freeze frozen keep away never always please'.split(' '));
function narrowerFiles(rule, files) {
  const out = [];
  const globs = [...new Set([...rule.scope.paths, ...(rule.enforce?.paths || [])])];
  const words = [...new Set(String(rule.text).toLowerCase().match(/[a-z][a-z0-9]{3,}/g) || [])].filter((w) => !VAGUE_WORDS.has(w));
  for (const g of globs) {
    const folder = g.replace(/\/(\*\*(\/\*)?)?$/, '').replace(/\/$/, '');
    if (!folder || /[*?{[]/.test(folder)) continue;
    const inside = files.filter((f) => f.startsWith(`${folder}/`));
    const own = new Set(folder.toLowerCase().split(/[^a-z0-9]+/));
    for (const word of words.filter((w) => !own.has(w))) {
      const stem = word.replace(/s$/, '');
      const matches = inside.filter((f) => path.basename(f).toLowerCase().replace(/\.[^.]+$/, '').split(/[^a-z0-9]+/).some((part) => part.replace(/s$/, '') === stem));
      if (matches.length && matches.length <= 3 && matches.length < inside.length) { out.push({ word, folder, matches }); break; }
    }
  }
  return out;
}

// Folders of the project a text names outright (`packages/billing`, not a file in it), each once.
function namedFolders(root, text) {
  const tokens = String(text).match(/[\w.-]+(?:\/[\w.-]+)+/g) || [];
  return [...new Set(tokens.map((t) => t.replace(/[.,;:]+$/, '')).filter((t) => !t.startsWith('.') && !t.includes('..') && isDir(path.join(root, t))))];
}
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

export function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

// Branch names close to one that doesn't exist: the likely typo.
function branchNames(root) {
  return (git(['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'], root) || '')
    .split('\n').filter(Boolean).map((b) => b.replace(/^origin\//, '')).filter((b) => b !== 'HEAD');
}

// A rule's check: texts that must not appear, where, and folders left out (the folder the rule is about,
// whose own docs may name the forbidden thing).
function checkOf(check, scope, clean) {
  if (!list(check?.forbid).length) return undefined;
  const out = { forbid: list(check.forbid).map(clean), paths: (list(check.paths).length ? list(check.paths) : scope.paths).map(clean) };
  const exclude = list(check.exclude).map(clean);
  return exclude.length ? { ...out, exclude } : out;
}

// dryRun: check the input and work out the rule without writing anything (a batch is checked whole first).
export function addRule(root, store, input, { who, sessions = 0, dryRun = false } = {}) {
  if (!input || typeof input !== 'object' || typeof input.text !== 'string' || !input.text.trim()) throw new Error('text is required');
  // Text fields must be text: anything else could carry a value past redaction into the files.
  for (const k of ['why', 'who', 'source', 'topic', 'kind', 'replaces', 'replaces_line', 'fix']) {
    if (input[k] != null && typeof input[k] !== 'string') throw new Error(`"${k}" must be text`);
  }
  if (envScanIncomplete(root)) {
    throw new Error(`the project has over ${ENV_SCAN_FOLDERS} folders, so not every .env file could be read and a password in this rule might not be caught. Write the rule into CLAUDE.md by hand instead`);
  }
  // A secret named in one field ("the password is `…`" in why) is redacted from every field.
  const said = ['text', 'why', 'who', 'source', 'topic', 'replaces_line', 'fix'].flatMap((k) => secretsSaid(input[k]));
  const clean = (v) => (typeof v === 'string' ? redact(v.trim(), root, said) : v == null ? v : redact(String(v), root, said));
  const scope = normalizeScope(input.scope);
  const until = parseUntil(input.until);
  if (until?.type === 'pr-merged') {
    const base = defaultBranch(root);
    until.baseAtCreation = base ? (git(['rev-parse', '--verify', '--quiet', base], root) || '').slice(0, 12) || null : null;
    const upstream = base && git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`], root);
    if (upstream) until.upstreamAtCreation = upstream.slice(0, 12);
  }
  if (until?.type === 'branch-merged') {
    let branch = until.value;
    const tipOf = (b) => git(['rev-parse', '--verify', '--quiet', `refs/heads/${b}`], root) ||
      git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}`], root);
    let tip = tipOf(branch);
    // "the redesign branch": `feature/redesign`, when that is the one branch with that last part.
    const prefixed = tip ? [] : [...new Set(branchNames(root))].filter((b) => b.endsWith(`/${branch}`));
    if (prefixed.length === 1) { until.value = branch = prefixed[0]; tip = tipOf(branch); }
    if (!tip && git(['rev-parse', '--git-dir'], root)) {
      // A name close to an existing branch is likely a typo: refused, so the rule can't wait forever on a misspelling.
      const names = [...new Set(branchNames(root))];
      const close = names.filter((b) => b.includes(branch) || branch.includes(b) || editDistance(b, branch) <= Math.max(2, Math.floor(branch.length / 4)));
      if (close.length) throw new Error(`there is no branch \`${branch}\` (local or origin). Did you mean ${close.slice(0, 3).map((b) => `\`${b}\``).join(' or ')}? Use the exact name, or another "until" type`);
      // Otherwise the branch isn't made yet ("until the redesign branch is merged", before it exists): kept, and it is
      // watched from when it first appears.
      until.pending = true;
    }
    // Where the default branch and the branch were when the rule was made: merged means "in it now, but not then".
    // Short SHAs: enough for git, and no long hex string in a file a secret scanner reads.
    const short = (sha) => sha && sha.slice(0, 12);
    let base = until.base || defaultBranch(root); // "merges into develop": measured against develop
    if (!base) {
      const current = git(['branch', '--show-current'], root);
      if (current && current !== branch) until.base = base = current; // no main/master: the branch it was made on
    }
    until.baseAtCreation = base ? short(git(['rev-parse', '--verify', '--quiet', base], root)) : null;
    // The fetched origin copy has its own starting point: it may be ahead of local main already.
    const upstream = !until.base && base && git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`], root);
    if (upstream) until.upstreamAtCreation = short(upstream);
    if (tip) until.tipAtCreation = short(tip);
  }
  const rule = {
    id: `r${store.nextId++}`,
    text: clean(input.text),
    why: clean(input.why) || 'not stated',
    who: clean(input.who) || (input.kind === 'lesson' ? 'Claude, learned from a failure' : clean(who) || 'the user'),
    when: today(),
    source: clean(input.source) || DEFAULT_SOURCE,
    kind: input.kind === 'lesson' ? 'lesson' : 'rule',
    // A lesson's working command (`npm run validate` for a failing `npm run verify`): kept in CLAUDE.md, so the next session runs it first.
    fix: input.kind === 'lesson' && input.fix ? clean(input.fix) : undefined,
    topic: clean(input.topic) || undefined,
    scope: { paths: scope.paths.map(clean), commands: scope.commands.map(clean), keywords: scope.keywords.map(clean), ...(scope.examples && { examples: scope.examples.map(clean) }) },
    until: until ? { ...until, value: clean(until.value) } : undefined,
    enforce: enforceOf(input.enforce, scope, clean),
    check: checkOf(input.check, scope, clean),
    status: 'active',
    createdSession: sessions,
    createdAt: Date.now(), // a rule recorded this turn may be refined (narrowed) without the person's quote
  };
  // A lesson written with no scope but naming one folder ("…in packages/billing, not `npm run verify`") belongs to that
  // folder: otherwise it lands in the root CLAUDE.md and every session, web-only ones too, reads billing's lesson.
  // So does any rule that says where it applies: "Run the checks with `pnpm run inspect` in packages/billing", "for apps/web".
  // Not one that only mentions a folder ("never import from packages/legacy" is about every importer).
  const placed = isProjectWide(rule) ? placedFolders(rule.text).filter((f) => isDir(path.join(root, f))) : [];
  const named = isProjectWide(rule) ? [...new Set([...namedFolders(root, `${rule.text} ${rule.fix || ''}`), ...placed])] : [];
  const folders = rule.kind === 'lesson' ? (named.length === 1 ? named : []) : placed;
  const autoScoped = folders.length > 0 && rule.kind !== 'lesson';
  if (folders.length) rule.scope.paths = folders.map((f) => `${f}/**`);
  // Any other rule naming one folder and kept for the whole project: Claude decides, the note asks.
  const oneFolder = rule.kind !== 'lesson' && isProjectWide(rule) ? namedFolders(root, rule.text) : [];
  const scopeNote = oneFolder.length === 1
    ? `SCOPE: the rule names \`${oneFolder[0]}/\` and is kept for the whole project. If it is only about that folder, add it again with "replaces":"${rule.id}" and "scope":{"paths":["${oneFolder[0]}/**"]}, so other folders don't read it`
    : null;
  // Paths that match files now: only those are flagged later if they stop matching. A folder for work
  // not started yet (`src/features/payments/**`) is not stale.
  const files = (git(['ls-files', '--cached', '--others', '--exclude-standard'], root) || '').split('\n').filter(Boolean);
  const globs = [...new Set([...rule.scope.paths, ...(rule.enforce?.paths || []), ...(rule.check?.paths || [])])];
  const seen = globs.filter((g) => files.some((f) => matchesGlob(f, g)));
  if (globs.length) rule.seenPaths = seen;
  const notes = [];
  // "Leave the billing schema alone" scoped to all of packages/billing/** would also freeze formatPrice.js: when the
  // text names a thing that only a few files in that folder are, point Claude at them.
  for (const n of narrowerFiles(rule, files)) {
    notes.push(`NARROW: the rule names "${n.word}", and in ${n.folder}/ only ${n.matches.map((f) => `\`${f}\``).join(', ')} ${n.matches.length > 1 ? 'are' : 'is'} that. If it is about ${n.matches.length > 1 ? 'those files' : 'that file'}, not the whole folder, add again with "replaces":"${rule.id}" and those paths in scope (and enforce), so the rest of ${n.folder}/ stays free`);
  }
  if (scopeNote) notes.push(scopeNote);
  if (autoScoped) notes.push(`SCOPED to \x60${folders[0]}/**\x60, the folder the rule says it applies in. If it is for the whole project, add it again with "replaces":"${rule.id}" and "scope":{}`);
  const dayMonth = String(input.until ?? '').match(/\b(\d{1,2})\/(\d{1,2})\/\d{4}\b/);
  if (rule.until?.type === 'date' && dayMonth && dayMonth[1] !== dayMonth[2] && Number(dayMonth[1]) <= 12 && Number(dayMonth[2]) <= 12) {
    notes.push(`DATE READ AS ${rule.until.value}: "${dayMonth[0]}" could be either day or month first. If the person meant the other, add it again with "replaces":"${rule.id}" and "until":"date:YYYY-MM-DD"`);
  }
  if (rule.until?.type === 'said' && /\d|\b(branch|merge[sd]?|pr|pull|release|tag|version|ships?|lands?|deploy\w*|week|month|day|monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\b/i.test(rule.until.value)) {
    notes.push(`UNTIL NOT CHECKED: "${rule.until.value}" is kept as said, so nothing ends the rule by itself. If it is a date, a branch, a PR or a release, add it again with "replaces":"${rule.id}" and "until" as date:YYYY-MM-DD, branch-merged:<name> (git branch -a for the real name), pr-merged:<number>, tag:<tag> or version:<x.y.z>`);
  }
  if (rule.scope.keywords.length && rule.scope.keywords.length < 3) notes.push(`KEYWORDS: the rule comes up only when the person says ${rule.scope.keywords.map((k) => `"${k}"`).join(' or ')}. Add the other ways people ask for this task (4–8 in all, verb phrases too: "ship", "cut a release", "go live", "push live", "promote to prod", "add an index", "change the X table"…) and "examples" (3–5 requests it should come up for) with "replaces":"${rule.id}"`);
  if (!clean(input.why)) notes.push('NO WHY: no reason was recorded. If the person gave one (or it is plain from what they said), add the rule again with "why" and "replaces":"' + rule.id + '"; a rule without its reason is hard to judge later');
  if (rule.until?.type === 'said') notes.push(`ENDS BY HAND: git can't tell when "${rule.until.value}" happens; it is shown with the rule, and is retired when the person says it has`);
  if (rule.until?.pending) notes.push(`branch \`${rule.until.value}\` doesn't exist yet: the rule ends once it is created and then merged (check the name with git branch -a)`);
  const replaced = findReplaced(store, input, scope);
  if (input.replaces && !replaced) notes.push(`no active rule ${input.replaces} to replace`);
  // Replacing an enforced rule with one that blocks less is lifting it, however it is replaced (an id, the same words
  // or topic): the person's words are needed, as for retire.
  if (replaced && loosens(replaced, input)) {
    const quote = assertLiftable(root, replaced, input.said, { byPerson: input.byPerson, others: active(store) });
    if (quote) notes.push(`LIFTED: ${replaced.id} loosened, quoting the person: "${redact(quote, root)}". Tell them in one line`);
  }
  if (replaced) {
    replaced.status = 'superseded';
    replaced.supersededBy = rule.id;
    replaced.endedOn = today();
    rule.replaces = replaced.id;
    if (!dryRun) appendHistory(root, { action: 'superseded', id: replaced.id, by: rule.id, text: replaced.text });
    notes.push(`replaced ${replaced.id} ("${replaced.text}")`);
  }
  if (input.replaces_line && !dryRun) {
    // Matched as written (the line may hold the very secret being retired), then redacted before it is kept.
    const removed = removeInstructionLine(root, input.replaces_line.trim());
    if (removed?.ambiguous) {
      notes.push(`replaces_line matches more than one line (${removed.ambiguous.join(', ')}), so none was removed: edit the right one by hand`);
    } else if (removed?.near) {
      notes.push(`replaces_line matches no line exactly, so none was removed. Did you mean ${removed.near.where} ("${redact(removed.near.text, root)}")? If so, remove it by hand or add again with its exact text`);
    } else if (removed) {
      removed.text = redact(removed.text, root, [...said, ...secretsSaid(removed.text)]);
      removed.file = redact(removed.file, root);
      rule.replacedLine = { file: removed.file, text: removed.text };
      appendHistory(root, { action: 'line-replaced', id: rule.id, file: removed.file, text: removed.text });
      notes.push(`removed the outdated line from ${removed.file}`);
    } else {
      notes.push('replaces_line not found in any CLAUDE.md: check it and fix by hand');
    }
  }
  // Another rule, or a hand-written line, that says the same or the opposite: say so; Claude decides.
  const tokens = new Set(backticked(rule.text));
  const extra = projectWords(root);
  // Only rules for the same place can say the same or the opposite: a CI-only rule doesn't contradict the general one.
  for (const other of active(store)) {
    const rel = sameScope(other.scope, rule.scope) ? relation(rule.text, other.text, extra, { loose: true }) : null;
    const shared = backticked(other.text).filter((t) => tokens.has(t));
    if (rel?.kind === 'contradicts') notes.push(`CONTRADICTS ${other.id} ("${other.text}") on ${rel.token}: if the new rule is the current one, it should replace it: add again with "replaces":"${other.id}", or retire ${other.id}`);
    else if (rel?.kind === 'duplicates') notes.push(`may say the same as ${other.id} ("${other.text}"): if so, keep one (retire one, or add again with "replaces":"${other.id}")`);
    else if (sameScope(other.scope, rule.scope) && similarity(rule.text, other.text) >= 0.7) notes.push(`worded like ${other.id} ("${other.text}"): if the new rule updates it, add again with "replaces":"${other.id}"; if it is a separate agreement, keep both`);
    else if (shared.length) notes.push(`${other.id} also mentions ${shared.map((t) => `\`${t}\``).join(', ')} ("${other.text}"): if the new rule contradicts or updates it, retire ${other.id} or add again with "replaces":"${other.id}"`);
  }
  for (const line of isProjectWide(rule) ? handWrittenLines(root) : []) {
    if (rule.replacedLine && line.text === rule.replacedLine.text) continue;
    const rel = relation(rule.text, line.text, extra, { loose: true });
    if (rel?.kind === 'contradicts') notes.push(`CONTRADICTS the hand-written line ${line.where} ("${line.text}") on ${rel.token}: settle it with the person; if the new rule is right, add again with "replaces_line" set to that line`);
    else if (rel?.kind === 'duplicates') notes.push(`the hand-written line ${line.where} ("${line.text}") may say the same: if so, add again with "replaces_line" set to it, so it is said once`);
  }
  store.rules.push(rule);
  if (!dryRun) appendHistory(root, { action: 'added', id: rule.id, text: rule.text, who: rule.who, why: rule.why });
  return { rule, notes };
}

export function retireRule(root, store, id, reason, status = 'retired', said = null) {
  // Text only, checked before anything changes: anything else could carry a value past redaction into the files.
  if (typeof id !== 'string') throw new Error('"id" must be a rule id such as "r3"');
  if (reason != null && typeof reason !== 'string') throw new Error('"reason" must be text');
  const rule = store.rules.find((r) => r.id === id && r.status === 'active');
  if (!rule) throw new Error(`no active rule ${id}`);
  rule.status = status;
  rule.endedOn = today();
  // Not every .env file was read (a huge tree): a reason could hold a password redaction misses, so it is not kept.
  rule.endedBecause = envScanIncomplete(root) ? 'not kept: too many folders to check it for secrets' : redact(reason || 'no reason given', root);
  if (said) rule.liftedBy = redact(said, root);
  appendHistory(root, { action: status, id, text: rule.text, reason: rule.endedBecause, ...(said ? { said: rule.liftedBy } : {}) });
  return rule;
}

// ---------- instruction files ----------

const INSTRUCTION_NAMES = new Set(['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md']);
export function instructionFiles(root) {
  const listed = git(['ls-files', '--cached', '--others', '--exclude-standard', '--', '*CLAUDE.md', 'CLAUDE.local.md', '*AGENTS.md', '.claude/rules/*.md'], root);
  const files = new Set(listed ? listed.split('\n').filter(Boolean) : []);
  for (const f of ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md']) if (fs.existsSync(path.join(root, f))) files.add(f);
  try {
    for (const f of fs.readdirSync(path.join(root, '.claude', 'rules'))) if (f.endsWith('.md')) files.add(`.claude/rules/${f}`);
  } catch { /* no rules folder */ }
  // One file under two names in one folder (`CLAUDE.md` a symlink to `AGENTS.md`) is read once. The same policy linked
  // into two packages stays in both: each applies it to its own folder.
  const seen = new Set();
  // Exact names only: `OLD_CLAUDE.md` or `docs/AGENTS.md.bak` is an archive, not an instruction file.
  const isInstructionFile = (f) => INSTRUCTION_NAMES.has(path.basename(f)) || (f.startsWith('.claude/rules/') && f.endsWith('.md'));
  return [...files].filter((f) => isInstructionFile(f) && !f.includes('node_modules/') && fs.existsSync(path.join(root, f))).sort().filter((f) => {
    let real = f;
    try { real = fs.realpathSync(path.join(root, f)); } catch { /* keep */ }
    const key = `${path.dirname(f)}\0${real}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export const isManagedFile = (f) => path.basename(f).startsWith(RULE_FILE_PREFIX) && f.startsWith('.claude/rules/');

const stripBullet = (s) => s.trim().replace(/^[-*+]\s+(\[[ x]\]\s+)?/, '').trim();

// Removes the one hand-written line meant: the same line (case, spacing, bullets and a closing full stop aside).
// One word can change what a line agrees ("…after approval" / "…not after approval"), so a near match is only
// suggested, and a line found in two places is left alone. Returns { file, text }, { ambiguous }, { near }, or null.
function removeInstructionLine(root, wanted) {
  const target = stripBullet(wanted);
  if (!target) return null;
  const all = instructionFiles(root).filter((f) => !isManagedFile(f))
    .flatMap((file) => readLines(root, file).map((l, i) => ({ file, i, l, where: `${file}:${i + 1}` })));
  const hits = all.filter((x) => sameWords(stripBullet(x.l), target));
  if (hits.length > 1) return { ambiguous: hits.map((h) => h.where) };
  if (!hits.length) {
    const near = all.find((x) => x.l.trim().length > 10 && !x.l.includes('*From:*') && similarity(stripBullet(x.l), target) >= 0.6);
    return near ? { near: { where: near.where, text: near.l.trim() } } : null;
  }
  const { file, i } = hits[0];
  const lines = readLines(root, file);
  const [text] = lines.splice(i, 1);
  writeAtomic(path.join(root, file), lines.join('\n'));
  return { file, text: text.trim() };
}

// ---------- rendering ----------

export function describeUntil(until) {
  if (!until) return '';
  const v = `\`${until.value}\``;
  return {
    'branch-merged': `when branch ${v} is merged${until.base ? ` into \`${until.base}\`` : ''}`,
    tag: `when tag ${v} exists`,
    version: `when the version reaches ${v}`,
    date: `on ${until.value}`,
    'file-exists': `when ${v} exists`,
    'file-missing': `when ${v} is gone`,
    'pr-merged': ((ns) => `when pull request${ns.length > 1 ? 's' : ''} ${ns.map((n) => `#${n}`).join(' and ')} ${ns.length > 1 ? 'are' : 'is'} merged`)(String(until.value).replace(/^[#!]/, '').split(',')),
    said: `${until.value.replace(/[.\s]+$/, '')} (the person says when)`,
  }[until.type];
}

export function describeScope(rule) {
  const parts = [];
  if (rule.scope.paths.length) parts.push(`files matching ${rule.scope.paths.map((p) => `\`${p}\``).join(', ')}`);
  if (rule.scope.commands.length) parts.push(`when running ${rule.scope.commands.map((c) => `\`${c}\``).join(', ')}`);
  if (rule.scope.keywords.length) parts.push(`tasks about ${rule.scope.keywords.join(', ')}`);
  return parts.length ? parts.join('; ') : 'the whole project';
}

const sentence = (t) => `${String(t).trim().replace(/[\s.!?…]+$/, '')}.`;

// One rule, said once: why, who and when (and the moment, when it was said), and where it applies
// unless that is the whole project. Nothing that only says "not stated".
export function renderRule(rule) {
  const bits = [];
  if (rule.why && rule.why !== 'not stated') bits.push(`*Why:* ${sentence(rule.why)}`);
  const moment = rule.source && rule.source !== DEFAULT_SOURCE ? ` (${rule.source.replace(/[\s.]+$/, '')})` : '';
  bits.push(`*From:* ${rule.who}, ${rule.when}${moment}.`);
  if (!isProjectWide(rule)) bits.push(`*Applies:* ${describeScope(rule)}.`);
  if (rule.until) bits.push(`*Ends:* ${describeUntil(rule.until)}.`);
  if (rule.enforce) bits.push(`*Enforced:* breaking it is blocked${rule.enforce.unless ? ` (allowed: ${rule.enforce.unless.map((u) => `\`${u}\``).join(', ')})` : ''}.`);
  if (rule.check) bits.push(`*Checked:* ${rule.check.paths.length ? rule.check.paths.map((p) => `\`${p}\``).join(', ') : 'files'} must not contain ${forbidden(rule).map((t) => `\`${t}\``).join(' or ')} (\`nsit verify\`).`);
  if (rule.stale) bits.push(`*Possibly stale:* ${rule.stale}.`);
  return `**${rule.text.trim().replace(/[\s.]+$/, '')}.** ${bits.join(' ')} \`${rule.id}\``;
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

const IMPORTS_AGENTS = /^\s*@\.?\/?AGENTS\.md\s*$/m;

function blockFiles(root, creating) {
  const read = (f) => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return null; } };
  const claude = read('CLAUDE.md');
  const agents = read('AGENTS.md');
  const real = (f) => { try { return fs.realpathSync(path.join(root, f)); } catch { return null; } };
  if (claude !== null && agents !== null && real('CLAUDE.md') === real('AGENTS.md')) return { target: 'AGENTS.md', other: null }; // one file, two names
  if (agents !== null && claude !== null && IMPORTS_AGENTS.test(claude)) return { target: 'AGENTS.md', other: 'CLAUDE.md' };
  if (agents !== null && claude === null) {
    if (creating) writeAtomic(path.join(root, 'CLAUDE.md'), '@AGENTS.md\n');
    return { target: 'AGENTS.md', other: null };
  }
  return { target: 'CLAUDE.md', other: agents !== null ? 'AGENTS.md' : null };
}

export function renderViews(root, store) {
  if (store.corrupt) return; // never rewrite the instructions from a store that could not be read
  const rules = active(store);
  // Project-wide rules, and lessons with a working command: one managed block in the root CLAUDE.md, read before
  // the first command (a lesson there means "validate the billing package" runs the right script first time).
  const project = rules.filter(alwaysLoaded);
  const block = project.length
    ? [
        MARK_START,
        '## Project memory',
        '',
        'Kept by the never-say-it-twice plugin (change them with `nsit`, not by hand). Each applies to the whole project; *Why* is the reason given, *From* who said it and when.',
        '',
        ...project.map((r) => `- ${renderRule(r)}`),
        MARK_END,
      ].join('\n')
    : '';
  // The block goes where Claude Code reads it. A repo that keeps its rules in AGENTS.md (read by Codex,
  // Cursor and others) and imports it from CLAUDE.md gets the block in AGENTS.md, so every agent sees it.
  // A repo with only AGENTS.md gets a one-line CLAUDE.md that imports it (Claude Code doesn't read AGENTS.md by itself).
  const { target, other } = blockFiles(root, Boolean(block));
  for (const [file, text] of [[target, block], [other, '']]) {
    if (!file) continue;
    const full = path.join(root, file);
    const current = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
    const next = replaceBlock(current, text);
    if (next === null) process.stderr.write(`never-say-it-twice: the managed block in ${full} is broken; not rewriting it\n`);
    else if (next !== current && (next.trim() || current)) writeAtomic(full, next);
  }

  // Folder rules: path-scoped rule files, loaded by Claude Code only for matching files.
  const rulesDir = path.join(root, '.claude', 'rules');
  const wanted = new Map();
  for (const r of rules.filter((x) => x.scope.paths.length && !alwaysLoaded(x))) {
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
