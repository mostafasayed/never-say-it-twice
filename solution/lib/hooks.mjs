// Hook handlers. Each takes Claude Code's hook input and returns the JSON to print (or null).
// Everything fails open: a bug here must never stop the person's session.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  load, save, renderViews, retireRule, addRule, active, loadState, saveState, redact, isProjectWide, renderRule, forbidden, similarity, git,
  appendHistory, saveLatestPrompt, bannedCommands, envScanIncomplete, defaultBranch, describeUntil, repoTop, governs, alwaysLoaded, editDistance, handWrittenLines, backticked,
} from './store.mjs';
import {
  untilMet, scanInstructions, staleRules, commandMatches, withScripts, commandSegments, pathMatches, writtenProhibitions, bashWriteTargets, bashRemovedSources, bashCopySources, bashCleans, bashRecursiveTargets, shellUnits, normalizeCommand, CONDITIONAL,
} from './checks.mjs';

// A scoped rule that hasn't come up in this many sessions is offered for retirement.
export const UNUSED_AFTER_SESSIONS = 20;

// Quoted when the plugin's path has a space (`/Users/sam/Work Projects/…`), so the commands Claude is shown run as written.
const NSIT_PATH = process.env.CLAUDE_PLUGIN_ROOT ? path.join(process.env.CLAUDE_PLUGIN_ROOT, 'bin', 'nsit') : 'nsit';
const NSIT = /\s/.test(NSIT_PATH) ? `"${NSIT_PATH}"` : NSIT_PATH;

// ---------- per-session scratch state (not kept between sessions) ----------

// Per session and per store: two stores in one repo (`packages/a`, `packages/b`) each have an `r1`.
function sessionFile(id, root) {
  const store = crypto.createHash('sha1').update(path.resolve(root)).digest('hex').slice(0, 8);
  return path.join(os.tmpdir(), 'nsit-sessions', `${String(id || 'none').replace(/[^\w-]/g, '')}-${store}.json`);
}
function loadSession(id, root) {
  try { return JSON.parse(fs.readFileSync(sessionFile(id, root), 'utf8')); } catch { return { shown: [], failures: [] }; }
}
function saveSession(id, s, root) {
  fs.mkdirSync(path.dirname(sessionFile(id, root)), { recursive: true });
  fs.writeFileSync(sessionFile(id, root), JSON.stringify(s));
}

// Rule health: when each rule was last brought up or blocked something.
function markUsed(state, rules, kind) {
  for (const r of rules) {
    const u = (state.usage[r.id] ||= { shown: 0, blocked: 0 });
    u[kind] += 1;
    u.firstShown ??= state.sessions; // seen by Claude: brought up, or stopped
    u.lastSession = state.sessions;
  }
}

export function unusedRules(store, state) {
  return active(store).filter((r) => !alwaysLoaded(r) &&
    state.sessions - (state.usage[r.id]?.lastSession ?? r.createdSession ?? 0) >= UNUSED_AFTER_SESSIONS);
}

const context = (event, text, extra = {}) => ({
  ...extra,
  hookSpecificOutput: { hookEventName: event, additionalContext: text },
});

// ---------- end conditions and staleness, shared by SessionStart and after git commands ----------

// A rule whose end condition came mid-session (`touch migration.ready`) ends now: it is not brought up or blocked.
function endedNow(root, store, rule) {
  if (rule.status !== 'active') return true; // already ended earlier in this call
  const why = !store.corrupt && rule.until && untilMet(root, rule.until);
  if (!why) return false;
  retireRule(root, store, rule.id, `its end condition was met: ${why}`, 'ended');
  save(root, store);
  renderViews(root, store);
  return true;
}

export function refresh(root) {
  const store = load(root);
  if (store.corrupt) return { store, ended: [], stale: [] };
  if (store.mergedConflict) save(root, store); // both sides of a git conflict, kept
  const ended = [];
  let seenBranch = false;
  const state = loadState(root);
  for (const rule of active(store)) {
    // Remember where the branch was last seen, so a squash merge followed by deleting it still counts.
    if (rule.until?.type === 'branch-merged') {
      const tip = git(['rev-parse', '--verify', '--quiet', `refs/heads/${rule.until.value}`], root);
      // A branch that didn't exist when the rule was made, seen for the first time: what is in main now was there before it.
      const anyTip = tip || git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${rule.until.value}`], root);
      if (rule.until.pending && anyTip) {
        const base = defaultBranch(root);
        rule.until.seenAt = base ? git(['rev-parse', '--verify', '--quiet', base], root)?.slice(0, 12) : undefined;
        rule.until.tipAtCreation = anyTip.slice(0, 12);
        delete rule.until.pending;
        seenBranch = true;
      }
      if (tip) state.tips = { ...state.tips, [rule.id]: tip.slice(0, 12) };
      rule.until.lastTip = state.tips?.[rule.id];
    }
    const why = untilMet(root, rule.until);
    if (rule.until) delete rule.until.lastTip;
    if (why) ended.push(retireRule(root, store, rule.id, `its end condition was met: ${why}`, 'ended'));
  }
  // A folder for work not started yet (`src/payments/**`) is watched once files appear in it, so a later move is noticed.
  const files = (git(['ls-files', '--cached', '--others', '--exclude-standard'], root) || '').split('\n').filter(Boolean);
  let seenChanged = false;
  for (const rule of active(store).filter((r) => r.seenPaths)) {
    const globs = [...new Set([...rule.scope.paths, ...(rule.enforce?.paths || []), ...(rule.check?.paths || [])])];
    const now = globs.filter((g) => !rule.seenPaths.includes(g) && files.some((f) => pathMatches(f, [g])));
    if (now.length) { rule.seenPaths.push(...now); seenChanged = true; }
  }
  const staleChanges = staleRules(root, store);
  const newlyStale = staleChanges.filter((x) => x.reason).map((x) => x.rule);
  for (const { rule, reason } of staleChanges) {
    // The reason names paths from the tree (where a file moved to): redacted like everything else that is kept.
    // Not every .env file was read (a huge tree): a path could hold a password redaction misses, so none is named.
    if (reason) rule.stale = envScanIncomplete(root) ? 'a path it names moved or is gone (not named: too many folders to check it for secrets)' : redact(reason, root);
    else delete rule.stale;
  }
  if (state.tips) saveState(root, state);
  if (ended.length || staleChanges.length || seenChanged || seenBranch) save(root, store);
  if (store.rules.length) renderViews(root, store);
  return { store, ended, newlyStale, stale: active(store).filter((r) => r.stale) };
}

const PROTOCOL = () => `# Project memory (never-say-it-twice plugin)
Project rules kept by this plugin are in CLAUDE.md (between the never-say-it-twice markers) and in .claude/rules/nsit-*.md; the store is .claude/nsit/rules.json.

Record a rule the moment the person says something that should outlast this task: a decision or agreement, a convention, a correction ("no, use X"), a temporary rule ("leave X alone until Y"), or the reason behind a habit. That includes one said in passing while asking for something else ("Sara asked us to leave the billing schema alone until the redesign merges… can you add a health endpoint?"): record it first, with who said it, why, where it applies and when it ends, then do the task. Also record a lesson when something fails and you find how the project really works. Don't record one-off task details, guesses, or secrets.

Record it with one Bash call (it needs no permission), then tell the person in one line what you kept:
${NSIT} add <<'EOF'
{"text":"Use pnpm, not npm","why":"the repo has pnpm-lock.yaml and npm install breaks it","source":"the person, while fixing the CI build"}
EOF
Optional fields:
- "scope": leave out for the whole project. {"paths":["src/legacy/**"]} for a folder or files; {"commands":["prisma migrate"]} for one command; {"keywords":["release","releasing","ship","cut a version","tag","publish"]} for a kind of task: 4–8 words or short phrases covering the ways people ask for that task, verb phrases too ("go live", "push live", "add an index", "change the orders table"), since the rule comes up only when one of them is said. With keywords, add "examples" in scope too: 3–5 whole requests the rule should come up for, worded the way a person would ask without the keywords ("return 50 results at a time from /users", "the list should load more as you scroll"); a request that shares two words with one of them brings the rule up too. Keep a rule where it belongs, and no wider than what the person named: "leave the billing schema alone" is the schema file (look it up: packages/billing/schema.sql), not all of packages/billing/**.
- "until": when it ends by itself: "branch-merged:<branch>" (check git branch -a for the real name), "tag:<tag>", "version:<x.y.z>", "date:<YYYY-MM-DD>", "file-exists:<path>", "file-missing:<path>", "pr-merged:<number>"; anything else as said ("when Sara is back"): retire it when the person says so.
- "enforce": {"commands":["npm install"]} or {"paths":["src/generated/"]} for a never/don't rule that must be blocked, not just remembered. A command matches with any arguments after it; end it with $ for exactly that command ("flutter test$" blocks the bare run, not "flutter test test/x"); "unless":["pnpm e2e --grep"] lists forms that stay allowed. "enforce": true blocks what "scope" names.
- "kind": "lesson" for something learned from a failure. "why" then says what went wrong, in your own words: never paste raw error output (it can hold keys or tokens).
- "replaces": "<id>" to update a rule (ids: ${NSIT} list). "replaces_line": the exact text of a hand-written CLAUDE.md line that is outdated or contradicted: it gets removed. Never leave two lines that disagree; never add a duplicate.
- "check": {"forbid":["from 'moment'","from \\"moment\\"","require('moment')","require(\\"moment\\")"],"paths":["src/**"]} backs a rule with a check: edits that add any of those texts to matching files are blocked, and \`nsit verify\` lists where the code already breaks it. Add one when a rule can be checked by plain text, and list every way the forbidden thing can be written (import and require, both quote styles). "exclude":["specs/**"] leaves out files that may name it (the folder the rule is about).
- "who": leave out when the person said it (their git name is used). Set "Claude" when you worked it out yourself (e.g. checked against the code), or a name when someone else said it.
Read the notes nsit add prints: when it says a rule CONTRADICTS or may say the same as another rule or a hand-written line, settle it now (replaces / replaces_line / retire) so every rule is said once. Claude Code's own auto memory is for personal notes: don't also save a project rule there.
End a rule early: ${NSIT} retire <<'EOF'
{"id":"r3","reason":"the person said it no longer applies","said":"<their exact words>"}
EOF
An enforced rule (or a "replaces" that blocks less than it did) needs "said": the person's exact words from their latest message that end or loosen it. They are shown back to them. Without such words, ask them; never lift it on your own reading.`;

export function sessionStart(input, root) {
  const state = loadState(root);
  if (input.source !== 'compact' && input.source !== 'resume') {
    state.sessions += 1;
    saveState(root, state);
  }
  const { store, ended, stale } = refresh(root);
  const unused = unusedRules(store, state);
  const findings = scanInstructions(root);
  const lines = [PROTOCOL()];
  const notes = [];
  if (store.corrupt) {
    lines.push(`\n${store.corrupt} cannot be read (broken JSON, maybe a bad merge). Nothing is saved until it is fixed, so no rule is lost. Fix the JSON now (keep every rule; give a rule a new id if two share one), then run ${NSIT} check, and tell the person in one line.`);
    notes.push('rules.json needs fixing');
  }
  if (store.mergedConflict) notes.push('merged rules from both sides of a git conflict in rules.json');
  if (ended.length) {
    lines.push(`\nRules that ended since last time (already removed from the instructions):\n${ended.map((r) => `- ${r.id} "${r.text}": ${r.endedBecause}`).join('\n')}\nTell the person briefly.`);
    notes.push(`${ended.length} rule${ended.length > 1 ? 's' : ''} ended (${ended.map((r) => r.id).join(', ')})`);
  }
  if (stale.length) {
    lines.push(`\nRules that look stale because the code moved: check them and update them with "replaces" (or retire them), then tell the person in one line:\n${stale.map((r) => `- ${r.id} "${r.text}": ${r.stale}`).join('\n')}`);
  }
  if (findings.length) {
    const label = { stale: 'stale', misplaced: 'in the wrong place', duplicate: 'duplicate', contradiction: 'contradicts another line', long: 'too long' };
    lines.push(`\nHand-written instructions that need cleaning. Check each against the code; if it is wrong, fix it in this session without waiting to be asked, even when the task is about something else (except a contradiction: ask the person which line holds before changing either): record the corrected rule with nsit add and "replaces_line" (the old line is removed), or edit the line in place for a move; shorten a file that is too long the way its note says. Never add a second line next to it. Then tell the person in one line what you changed:\n${findings.slice(0, 12).map((f) => `- ${f.where} (${label[f.kind]}): "${f.text}": ${f.detail}`).join('\n')}${findings.length > 12 ? `\n(${findings.length - 12} more: run ${NSIT} check after these)` : ''}`);
    notes.push(`${findings.length} instruction${findings.length > 1 ? 's' : ''} to clean`);
  }
  if (unused.length) {
    lines.push(`\nRules that have not come up in the last ${UNUSED_AFTER_SESSIONS} sessions. Ask the person whether they still matter; retire the ones that don't:\n${unused.map((r) => `- ${r.id} "${r.text}" (applies to ${r.scope.paths.concat(r.scope.commands, r.scope.keywords).join(', ')})`).join('\n')}`);
    notes.push(`${unused.length} unused rule${unused.length > 1 ? 's' : ''}`);
  }
  // Started inside a package (`cd packages/billing && claude`): its lessons now, before the first command.
  const here = relativePath(root, input.cwd || root) || '';
  const local = here ? active(store).filter((r) => r.fix && r.scope.paths.length && (here === lessonDir(r) || here.startsWith(`${lessonDir(r)}/`))) : [];
  if (local.length) lines.push(`\nLessons for ${here}:\n${local.map((r) => `- ${renderRule(r)}`).join('\n')}`);
  // The task rules by title, once, so Claude can tell when a task is one of them in other words ("calculate the VAT" for
  // a money rule): they come up in full only when their keywords are said. Only those for the whole project or this folder.
  // After compaction too, since the list is lost with the rest.
  // Over 12, the ones least recently brought up or listed are listed, so the list moves on from session to session.
  const listState = loadState(root);
  const usage = (listState.usage ||= {});
  const seen = (r) => Math.max(usage[r.id]?.lastSession ?? -1, usage[r.id]?.listed ?? -1);
  const allTasks = active(store).filter((r) => r.scope.keywords.length && !alwaysLoaded(r) && !endedNow(root, store, r) &&
    (!r.scope.paths.length || r.scope.paths.some((p) => { const d = p.split(/[*?{[]/)[0].replace(/^\.\/|\/+$/g, ''); return !d || !here || d === here || d.startsWith(`${here}/`) || here.startsWith(`${d}/`); })));
  const tasks = allTasks.length > 12 ? [...allTasks].sort((a, b) => seen(a) - seen(b)).slice(0, 12) : allTasks;
  if (allTasks.length > 12) {
    for (const r of tasks) (usage[r.id] ||= { shown: 0, blocked: 0 }).listed = listState.sessions ?? 0;
    saveState(root, listState);
  }
  // The rules left off the list have no title to fall back on: one keyword (or its usual other word) brings them up.
  if (input.session_id) {
    const session = loadSession(input.session_id, root);
    session.offList = allTasks.filter((r) => !tasks.includes(r)).map((r) => r.id);
    saveSession(input.session_id, session, root);
  }
  if (tasks.length) lines.push(`\nTask rules kept for this project, by title (each comes up in full when its task is asked for; if a task is one of these in other words, follow it; \`${NSIT} list <id>\` prints that one rule in full): ${tasks.map((r) => `${r.id} "${String(r.text).slice(0, 100)}"`).join('; ')}${allTasks.length > tasks.length ? `; and ${allTasks.length - tasks.length} more (${NSIT} list)` : ''}`);
  // Compaction drops what the hooks brought up earlier in this session: say it again.
  if (input.source === 'compact') {
    const session = loadSession(input.session_id, root);
    const again = active(store).filter((r) => session.shown.includes(r.id) && !alwaysLoaded(r));
    if (again.length) lines.push(`\nRules brought up earlier in this session (still in force):\n${again.map((r) => `- ${renderRule(r)}`).join('\n')}`);
    session.reminded = [];
    saveSession(input.session_id, session, root);
  }
  const count = active(store).length;
  return context('SessionStart', lines.join('\n'), {
    systemMessage: `never-say-it-twice: ${count} rule${count === 1 ? '' : 's'} kept${notes.length ? `; ${notes.join('; ')}` : ''}`,
  });
}

// ---------- the person's prompt ----------

const DECISION = new RegExp(String.raw`\b(always|never|from now on|going forward|in (the )?future|we (agreed|decided)|agreed|decided|decision|until|till|leave .{1,60}? alone|don'?t|do not|stop (using|doing)|instead of|prefer|must|should|rule|remember|convention|because|the reason|` +
  // Said in passing, while asking for something else: "Sara asked us to…", "let's not touch X till it lands".
  String.raw`let'?s not|let us not|hold off|heads[- ]up|fyi|off[- ]limits|hands off|keep (away from|out of|off)|freeze|frozen|for now|` +
  String.raw`(asked|wants?|told) (us|me|you|everyone|the team) (to|not to)|(is|are|'s|'re) (changing|reworking|rewriting|redoing|refactoring|migrating)|` +
  String.raw`we (use|'re using|are using|always|never|don'?t|stopped|moved to|switched to)|our (convention|policy|standard)|` +
  // "Tomás owns the migrations", "the mobile app depends on it", "deploy on Tuesdays only", "PRs need two approvals", "Use pnpm here".
  String.raw`owns?|in charge of|depends? on|relies on|\w+(days?|ends?|ings?|here) only|only (on|after|before|from|by|during|via|through|with)|needs? (to|two|a|an|\d)|requires?|required|^\s*use|gets? (wiped|reset|deleted|overwritten)|lives? in)\b`, 'i');
const CORRECTION = /^\s*(no[,.! ]|nope|wrong|actually|that's not|thats not)/i;
const REPEATED = new RegExp([
  String.raw`i (already |just )?(told|asked|said|reminded) (you|this|that)`, String.raw`i('ve| have) (already )?(told|asked|said)`,
  String.raw`i said (that |this |it )?(before|already|earlier)`, String.raw`how many times`, String.raw`how (often|many more times) (do|must|should|will) i`,
  String.raw`said it before`, String.raw`you keep (doing|running|breaking|using|forgetting|ignoring|adding|making)`, String.raw`i keep (telling|saying|asking)`,
  String.raw`for the (second|third|fourth|fifth|last|nth|\d+(st|nd|rd|th)) time`, String.raw`(did|doing|done) (it|that|this) again`,
  String.raw`we('ve| have)? (went|gone|been) (over|through) (this|that)`, String.raw`we (already )?(discussed|talked about|agreed on) (this|that)`,
  String.raw`as i (said|mentioned|told you)`, String.raw`like i (said|told you)`, String.raw`not (this |that )?again`, String.raw`(^|[.!?]\s*)again\s*[?!]+`, String.raw`(you did|you're doing|you are doing|why) .{0,30}again\s*[?!]`,
  String.raw`(you )?(forgot|ignored|missed) (it |this |that |the rule )?again`, String.raw`you('re| are)? still (doing|using|running) (it|that|this)`,
  String.raw`remember (what i said|i told you)`, String.raw`stop doing (that|this)`, String.raw`same mistake`,
  String.raw`(second|third|fourth|fifth|\d+(st|nd|rd|th)) time (you|i|we|that|this)`, String.raw`[\w-]+ again\s*\?+\s+(we|i|you|it'?s|that'?s|use|not)\b`, String.raw`(ugh|seriously|come on)\b[^.?!]{0,40}\bagain\b`, String.raw`(we|i) (already )?covered (this|that)`,
  String.raw`keeps? happening`, String.raw`you were (told|asked)`, String.raw`once more\s*[:,!]`,
].map((p) => `\\b${p}`).join('|'), 'i');

// The distinctive words in a rule's paths: `src/pages/checkout/**` -> checkout.
const GENERIC_PATH_WORDS = new Set(['src', 'lib', 'app', 'apps', 'pages', 'page', 'components', 'component', 'packages', 'index', 'test', 'tests', 'spec', 'utils', 'util', 'common', 'shared', 'core', 'main', 'js', 'ts', 'tsx', 'jsx', 'md', 'json', 'web', 'api', 'docs', 'public', 'assets', 'styles', 'server', 'client']);
// A keyword in its other forms: "release" matches "releasing", "released", "releases"; a short one only whole, with an
// ending (`ci` is not "circuit", `tag` matches "tagging"). A phrase ("db migration") needs every word.
// Calls that are not the task a rule is about: reading, staging, branching, making folders, running tests.
const NOT_THE_TASK = /^(cat|less|more|head|tail|grep|rg|ag|ls|tree|wc|file|stat|echo|printf|which|type|mkdir|touch|git\s+(log|show|diff|status|blame|grep|branch|tag\s+-l|add|commit|checkout|switch|stash|restore)|(npx\s+|pnpm\s+|yarn\s+|bunx\s+)?(vitest|jest|mocha|pytest|playwright\s+test)|(npm|pnpm|yarn|bun)\s+(run\s+)?test|go\s+test|cargo\s+test)(\s|$)/;
// Commands that do a task under another name: a deploy (`vercel --prod`, `kubectl apply`) or a migration (`makemigrations`).
const DOES_TASK = [
  [/^(deploy|release|ship|publish|roll ?out|go live|prod)/, /^(vercel|netlify|flyctl|fly|heroku|serverless|sls|kubectl\s+(apply|rollout|set)|helm\s+(install|upgrade)|terraform\s+apply|pulumi\s+up|cdk\s+deploy|eb\s+deploy|gcloud\s+\S+\s+deploy)\b|\s--prod\b/],
  [/^(migrat|schema)/, /\bmakemigrations\b|\bmigrate\b|^(alembic|flyway|liquibase|dbmate|goose)\b|\b(alter|create|drop)\s+table\b/i],
];
const SUFFIX = /(ing|ed|es|s|e)$/;
// The usual other words for a few common parts of an app: a rule kept with one of them comes up for the others
// ("upload" for "attach a PDF", "endpoint" for "a webhook receiver"). Each word is checked like a keyword.
const SAME_THING = [
  ['endpoint', 'endpoints', 'route', 'api', 'handler', 'webhook', 'resource', 'controller'],
  ['upload', 'uploads', 'attachment', 'attach', 'picture', 'avatar', 'drag-and-drop'],
  ['email', 'emails', 'mail', 'mailer', 'smtp', 'newsletter', 'digest', 'ses'],
  ['notification', 'notifications', 'notify', 'ping', 'alert'],
  ['cache', 'caching', 'memoize', 'memoise', 'ttl', 'redis'],
  ['flag', 'feature flag', 'toggle', 'kill switch', 'gate', 'dark launch'],
  ['translation', 'translations', 'i18n', 'locale', 'locales', 'copy', 'wording', 'reword', 'tooltip', 'error message'],
  ['auth', 'authentication', 'login', 'log in', 'sign in', 'sign-in', 'signin', 'session', 'sessions', 'token', 'jwt', 'sso', 'logged in', 'signed out', 'remember-me'],
  ['performance', 'perf', 'faster', 'slow', 'optimize', 'optimise', 'profile', 'latency'],
  ['release', 'version bump', 'bump the version', 'changelog', 'publish'],
  ['payment', 'payments', 'billing', 'checkout', 'invoice', 'invoices', 'stripe', 'refund'],
  ['schema', 'migration', 'migrations', 'table', 'tables', 'column', 'columns'],
];
function sameThing(keyword) {
  const k = keyword.toLowerCase().trim();
  return SAME_THING.filter((g) => g.includes(k)).flat().filter((w) => w !== k);
}
function keywordHit(keyword, promptWords) {
  const parts = keyword.toLowerCase().split(/[^a-z0-9_-]+/).filter(Boolean);
  // "rollout" said as "roll it out", "setup" as "set it up": the verb and its particle, both in the prompt.
  const compound = parts.length === 1 && parts[0].match(/^([a-z]{3,})(out|up|down|over|back)$/);
  if (compound && promptWords.has(compound[2]) && keywordHit(compound[1], promptWords)) return true;
  // "redeploy", "re-run": the same word again.
  promptWords = new Set([...promptWords].flatMap((w) => (/^re-?[a-z]{4,}/.test(w) ? [w, w.replace(/^re-?/, '')] : [w])));
  return parts.length > 0 && parts.every((k) => {
    if (k.length < 5) return [...promptWords].some((w) => w === k || new RegExp(`^${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(s|es|ed|ing|${k.slice(-1)}ing|${k.slice(-1)}ed)$`).test(w));
    // "migration" -> `migrat` or `migr` (migrate, migrating); "configuration" -> `configur`; "deletion" -> `delet`.
    const nouns = /ation$/.test(k) ? [k.slice(0, -5) + 'at', k.slice(0, -5)] : /ion$/.test(k) ? [k.slice(0, -3)] : [];
    const stems = [k.replace(SUFFIX, ''), ...nouns.filter((x) => x.length >= 4)];
    // `kind1` is not "kind15", `v1` not "v10": a keyword ending in a digit does not go on with one.
    return [...promptWords].some((w) => stems.some((stem) => w.startsWith(stem) && w.length - stem.length <= 4 && !(/\d$/.test(stem) && /^\d/.test(w.slice(stem.length)))));
  });
}

// "Release the lock in the mutex helper", "rename the billing tab in the navbar": the keyword in another sense, about a
// small piece of code or UI. A one-word hit there counts only if the prompt shares another word with the rule.
const CODE_SENSE = /\b(lock|locks|mutex|semaphore|helper|function|method|class|variable|component|tab|navbar|nav|sidebar|button|label|tooltip|modal|icon|placeholder|typo|comment|docstring|log message|css|colou?r|font|margin|padding|form|box|layout|svg|summary)\b/i;
// The common ways to say a deploy or a schema change that share no word with its keywords ("push this live",
// "promote staging to prod", "add a column"): a rule whose keywords name the task comes up for them too.
const TASK_PHRASES = [
  [/^(deploy\w*|ship\w*|release\w*|rollout|roll out|production|prod|go live|publish\w*)$/, /\b(go(es|ing)?|push(ed|ing)?|put|goes)\b.{0,20}\blive\b|\bpromot\w*\b.{0,30}\bprod(uction)?\b|\bkubectl (apply|rollout)\b|\bhelm (upgrade|install)\b|\bterraform apply\b|\blet (the )?cd run\b|\bto prod(uction)?\b/i],
  [/^(migrations?|migrate|schema|database|db|column|table|alembic)$/, /\balter table\b|\badd (a |an )?(new )?(\w+ )?(column|index|table)\b(?!\s+(layout|view|component|of))|\b(change|alter|rename|drop) the \w+ (table|column)\b|\bmakemigrations\b|\bmodels?\b.{0,25}\bfields?\b|\b(drop|rename|add) (the |a |an )?(?!a\b|an\b)[\w.]+ (field|column)\b(?!\s+(layout|view|component|of))|\brename \w+\.\w+ to\b|\b(db|database) (structure|schema)\b/i],
];
const phraseHit = (rule, lower) => TASK_PHRASES.some(([kw, said]) => rule.scope.keywords.some((k) => kw.test(k.toLowerCase().trim())) && said.test(lower));
const FILLER = new Set(['this', 'that', 'with', 'from', 'into', 'when', 'then', 'them', 'they', 'have', 'will', 'should', 'must', 'never', 'always', 'before', 'after', 'only', 'every', 'there', 'their', 'about', 'your', 'make', 'sure', 'please', 'could', 'would']);
// "Clear the build cache", "bump redis client types", "the flag emoji": the keyword only describes another noun, a thing
// of its own. Not the prompt's first word (the task: "cache the lookup"), a past form ("the cached totals"), or a
// hyphenated describer ("a password-reset notification").
const NOT_A_NOUN = new Set(['the', 'a', 'an', 'this', 'that', 'these', 'those', 'it', 'its', 'my', 'our', 'your', 'their', 'his', 'her', 'them', 'us', 'me', 'to', 'for', 'of', 'in', 'on', 'at', 'by', 'with', 'from', 'into', 'onto', 'under', 'within', 'across', 'inside', 'without', 'between', 'through', 'behind', 'before', 'after', 'during', 'about', 'over', 'under', 'via', 'per', 'and', 'or', 'but', 'so', 'then', 'if', 'when', 'once', 'is', 'are', 'was', 'were', 'be', 'been', 'now', 'today', 'tonight', 'tomorrow', 'yesterday', 'soon', 'later', 'asap', 'again', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'week', 'morning', 'evening', 'please', 'first', 'too', 'also', 'here', 'there', 'up', 'out', 'down', 'off', 'all', 'every', 'each', 'some', 'any', 'new', 'old', 'should', 'must', 'will', 'can', 'not', 'no', 'as', 'than', 'why', 'how', 'what', 'which', 'who', 'where']);
// The request's verb: its first word past "please", "let's", "can you".
const LEAD_IN = new Set(['please', 'pls', 'lets', "let's", 'let', 'us', 'now', 'can', 'could', 'would', 'you', 'we', 'i', 'just', 'go', 'ahead', 'ok', 'okay', 'so', 'quickly', 'need', 'to', 'should', 'users', 'people', 'customers', 'partners', 'admins', 'them']);
// Making something new ("add a health endpoint", "add avatar upload"): the keyword at the end is the thing made.
const MAKES = /^(add|adds|adding|create|build|implement|write|introduce|expose|new|make|wire|support|accept|design|save|store|allow|enable)$/;
// A keyword as the verb on a thing of the build itself ("copy the fixtures folder", "upload the coverage report"):
// not the product task the rule is about.
const BUILD_THING = /^(folders?|files?|dirs?|director(y|ies)|outputs?|artifacts?|trees?|todos?|todo\.md|refactors?|tests?|readme|imports?|node_modules|codebase|repo|docs?|steps?|whitespace|dependenc(y|ies)|deps|examples?|headers?|lockfile|changelog|typos?|comments?|indentation|lint|warnings?|messages?|vars?|variables?|env|shell|logs?|types?|ids?|values?|paths?|results?|fixtures?|snapshots?|coverage|binar(y|ies)|bundles?|prs?|commits?|branch(es)?|tags?)$/;
const BUILD_WORDS = new Set(['build', 'builds', 'cpu', 'gpu', 'layer', 'docker', 'ci', 'browser', 'disk', 'git', 'npm', 'pnpm', 'yarn', 'emoji', 'lint', 'webpack', 'vite', 'compiler', 'kernel', 'shell', 'terminal', 'cli', 'node', 'python', 'ruby', 'java', 'main', 'master', 'commit', 'env']);
function describesOther(hits, lower, ruleWords) {
  const words = lower.split(/[^a-z0-9_'-]+/).filter(Boolean);
  const isHit = (w) => hits.some((k) => keywordHit(k, new Set([w])));
  const leadAt = words.findIndex((w) => !LEAD_IN.has(w));
  const makes = MAKES.test(words[leadAt] || '');
  return words.some((w, i) => {
    if (!isHit(w) || /ed$/.test(w)) return false;
    if (i === leadAt) {
      // The verb: weak only when what it acts on is a thing of the build ("route the build output to dist/").
      const object = words.slice(i + 1).find((x, j, rest) => !NOT_A_NOUN.has(x) && (NOT_A_NOUN.has(rest[j + 1] || 'to') || !rest[j + 1]));
      // "log in as the admin", "focus on the failing test": the keyword as part of a phrasal verb.
      if (/^(in|out|on|up|into|onto)$/.test(words[i + 1] || '')) return true;
      return Boolean(object && BUILD_THING.test(object) && !ruleWords.has(object));
    }
    if (i === 0) return false;
    const before = words[i - 1];
    const after = words[i + 1];
    const noun = (x) => x && !NOT_A_NOUN.has(x) && !/ly$|ing$|^\d/.test(x) && !isHit(x) && !ruleWords.has(x);
    // "a string in the type": a part of a thing of the build.
    const partOf = /^(in|of)$/.test(after || '') && BUILD_THING.test(words.slice(i + 2).find((x) => !NOT_A_NOUN.has(x)) || '');
    // "the button label" for a rule about labels: the keyword is a UI word itself, so the word before only narrows it.
    const uiRule = hits.some((k) => CODE_SENSE.test(k));
    // Only a build word before it makes it another thing ("the build cache", "docker layer caching", "a --verbose flag"):
    // "the due date", "a health endpoint", "the button label" are still the rule's thing.
    const buildWord = (x) => x && (/^-/.test(x) || BUILD_THING.test(x) || BUILD_WORDS.has(x)) && !ruleWords.has(x);
    return partOf || (noun(after) && !/^(it|them)$/.test(after)) || (!makes && !uiRule && buildWord(before));
  });
}
// A rule's example requests ("return 50 results at a time from /users"): a prompt sharing two of an example's own
// words with it brings the rule up. Not the words every request has.
const COMMON_WORDS = new Set([...FILLER, 'page', 'pages', 'user', 'users', 'file', 'files', 'code', 'test', 'tests', 'change', 'update', 'data', 'work', 'works', 'need', 'want', 'time', 'thing', 'things', 'something', 'some', 'more', 'less', 'like', 'just', 'also', 'still', 'what', 'which', 'where', 'here', 'there', 'make', 'made', 'does', 'doing', 'done', 'into', 'over', 'than', 'then', 'them', 'it', 'its', 'were', 'been', 'being', 'have', 'has', 'had', 'add', 'adds', 'added', 'new', 'fix', 'fixed', 'right', 'wrong', 'good', 'better', 'every', 'each',
  'the', 'and', 'for', 'not', 'but', 'all', 'any', 'can', 'our', 'you', 'use', 'get', 'set', 'one', 'two', 'its', 'per', 'via', 'off', 'out', 'now', 'too', 'how', 'why', 'who', 'let', 'see', 'own', 'way', 'day', 'run', 'put', 'has', 'was', 'are', 'did', 'got', 'way', 'bit', 'lot']);
function exampleHit(rule, promptWords) {
  return (rule.scope.examples || []).some((ex) => {
    const own = [...new Set(String(ex).toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !COMMON_WORDS.has(w)))];
    return own.filter((w) => keywordHit(w, promptWords)).length >= Math.min(2, own.length);
  });
}
// A keyword said: enough when it is a phrase ("cut a release"), when two of the rule's words are said, or when the one
// word names a deploy, release or schema task, or the thing being made. Any other single word ("time", "config", "request", "date") has other
// senses; the session-start list of task rules lets Claude spot those tasks itself.
function strongHit(rule, promptWords, lower) {
  const hits = rule.scope.keywords.filter((k) => keywordHit(k, promptWords));
  if (!hits.length) return false;
  if (hits.some((k) => /\s/.test(k.trim()))) return true;
  const said = [...promptWords].filter((w) => hits.some((k) => keywordHit(k, new Set([w]))));
  if (new Set(said).size >= 2) return !weakHit(rule, promptWords, lower) || new Set(said).size >= 3;
  if (weakHit(rule, promptWords, lower)) return false;
  if (hits.some((k) => TASK_PHRASES.some(([kw]) => kw.test(k.toLowerCase().trim())))) return true;
  // Making the thing the rule is about ("add a health endpoint", "create a /v2/users handler", "add avatar upload").
  const words = lower.split(/[^a-z0-9_'-]+/).filter(Boolean);
  const leadAt = words.findIndex((w) => !LEAD_IN.has(w));
  if (MAKES.test(words[leadAt] || '') && words.slice(leadAt + 1).some((w) => said.includes(w))) return true;
  const own = String(`${rule.text} ${rule.why || ''}`).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !FILLER.has(w) && !COMMON_WORDS.has(w) && !hits.some((k) => keywordHit(k, new Set([w])) || keywordHit(w, new Set([k.toLowerCase()]))));
  return own.some((w) => keywordHit(w, promptWords));
}
const withSynonyms = (r) => ({ ...r, scope: { ...r.scope, keywords: [...new Set([...r.scope.keywords, ...r.scope.keywords.flatMap(sameThing)])] } });
function weakHit(rule, promptWords, lower) {
  const hits = rule.scope.keywords.filter((k) => keywordHit(k, promptWords));
  // "The table in the docs page", "the production of this report": the keyword as a thing of something else.
  const otherThing = hits.some((k) => new RegExp(`\\bthe ${k.toLowerCase().trim().replace(/[^a-z0-9]/g, '').slice(0, 6)}\\w* (of|in)\\b`).test(lower));
  if (!hits.length || hits.some((k) => /\s/.test(k.trim())) || !((CODE_SENSE.test(lower) && !hits.some((k) => CODE_SENSE.test(k))) || otherThing || describesOther(hits, lower, new Set(`${rule.text} ${rule.why || ''}`.toLowerCase().split(/[^a-z0-9]+/))))) return false;
  const words = String(`${rule.text} ${rule.why || ''} ${rule.scope.keywords.join(' ')}`).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !FILLER.has(w) && !hits.some((k) => keywordHit(k, new Set([w]))));
  return !words.some((w) => keywordHit(w, promptWords));
}

// A rule kept for files, named by the words of its paths. For one file (`packages/billing/schema.sql`), its folder's
// word alone ("the billing tab") is too broad: the file's own word and one more, or two words. A schema or migration
// file also comes up for database work ("add a column", "change the invoices table").
const DB_WORK = /\b(columns?|tables?(?! of contents)|index(es)?|migrations?|foreign keys?|constraints?)\b/i;
function pathHit(rule, promptWords, lower) {
  const said = (w) => promptWords.has(w) || promptWords.has(`${w}s`) || promptWords.has(w.replace(/s$/, ''));
  const words = pathWords(rule.scope.paths);
  const hits = words.filter(said);
  // "update packages/billing": a folder that holds the rule's files, named outright.
  const named = (lower.match(/[\w.-]+(?:\/[\w.-]+)+/g) || []).map((n) => n.replace(/[.,;:!?/]+$/, ''));
  if (rule.scope.paths.some((p) => named.some((n) => p.toLowerCase().startsWith(`${n}/`)))) return true;
  if (!hits.length) return rule.scope.paths.some((p) => /\.(sql|prisma)$|schema|migrations?\//i.test(p)) && DB_WORK.test(lower);
  const files = rule.scope.paths.filter((p) => !/[*?{[]/.test(p) && /\.\w+$/.test(p));
  if (files.length === rule.scope.paths.length) {
    const own = pathWords(files.map((f) => path.basename(f)));
    // "change the billing tables" for `packages/billing/schema.sql`: the folder's word and database work.
    const schema = files.some((p) => /\.(sql|prisma)$|schema/i.test(p)) && DB_WORK.test(lower);
    return hits.length >= 2 || schema || (hits.some((w) => own.includes(w)) && words.length === 1);
  }
  return !(CODE_SENSE.test(lower) && hits.length === 1 && !String(rule.text).toLowerCase().split(/[^a-z0-9]+/).some((w) => w.length >= 4 && !hits.includes(w) && said(w)));
}

function pathWords(paths) {
  return [...new Set(paths.flatMap((p) => p.toLowerCase().split(/[^a-z0-9]+/)).filter((w) => w.length > 3 && !GENERIC_PATH_WORDS.has(w)))];
}

export function userPrompt(input, root) {
  const prompt = String(input.prompt || '');
  const parts = [];
  const store = load(root);
  if (REPEATED.test(prompt)) {
    // The rules this is most likely about: escalate that one rather than add a second. Not one that has ended.
    const likely = active(store).filter((r) => !endedNow(root, store, r)).map((r) => ({ r, score: similarity(r.text, prompt) })).filter((x) => x.score >= 0.1)
      .sort((a, b) => b.score - a.score).slice(0, 3).map((x) => x.r);
    parts.push(`never-say-it-twice: the person says they have told you this before. Follow it now, then make it impossible to break: record it with nsit add${likely.length ? ` (it may be ${likely.map((r) => `${r.id} "${r.text}"`).join(' or ')}: if so, add again with "replaces":"<id>")` : ''}, and if it is a don't/never rule add "enforce" with the command or path (or a "check" for text in code), so breaking it is blocked next time instead of reminded. Tell the person it is now enforced.`);
  } else if (DECISION.test(prompt) || CORRECTION.test(prompt)) {
    // A rule that already says part of it ("Install with `pnpm install`", written by Claude) must not swallow the
    // person's own words: their reason and their "never npm" get lost if Claude decides it is covered.
    const near = active(store).map((r) => ({ r, score: similarity(r.text, prompt) })).filter((x) => x.score >= 0.1)
      .sort((a, b) => b.score - a.score).slice(0, 2).map((x) => x.r);
    const update = near.length ? ` Rules that may already cover part of it: ${near.map((r) => `${r.id} "${r.text}" (why: ${r.why}; from: ${r.who})`).join('; ')}. If one does but lacks what the person just said (their reason, who decided, or a never/don't where it only recommends), update it: nsit add with "replaces":"<id>", keeping their words.` : '';
    parts.push(`never-say-it-twice: this message may hold a decision, rule, correction or reason that should outlast this task, even if it is said in passing next to another request. If it does, record it now, before starting the task, with nsit add: "who" when someone else decided it, "why", "scope" for exactly the files it covers (the file the person named, not its whole folder), and "until" when it ends (for a branch, check git branch -a for the real name).${update} If it is only about this one task, ignore this note.`);
  }
  // Rules meant for a kind of task, or for a folder the task names: bring them up only then.
  const session = loadSession(input.session_id, root);
  // Their words, for nsit to check a quote against when Claude lifts an enforced rule (assertLiftable).
  saveLatestPrompt(root, prompt);
  const lower = prompt.toLowerCase();
  const promptWords = new Set(lower.split(/[^a-z0-9_-]+/).filter(Boolean));
  // Packages the prompt names outright ("in packages/web", "packages/web/README.md"): a lesson for another package stays
  // quiet even when the command name matches ("run npm run verify in packages/web" is not billing's verify).
  // A rule kept with other folders stays quiet even when a word matches ("the billing address label in packages/web").
  const namedPaths = (prompt.match(/[\w.-]+(?:\/[\w.-]+)+\/?/g) || []).map((t) => t.replace(/[.,;:!?]+$/, '').replace(/\/+$/, ''))
    .filter((t) => !t.includes('..') && fs.existsSync(path.join(root, t)));
  const ruleDirs = (r) => r.scope.paths.map((g) => g.split(/[*?{[]/)[0].replace(/^\.\/|\/+$/g, ''));
  const overlaps = (a, b) => !a || !b || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  const elsewhere = (r) => r.scope.paths.length > 0 && namedPaths.length > 0 && !ruleDirs(r).some((d) => namedPaths.some((n) => overlaps(n, d)));
  // "What rules does this project have?": every rule that isn't already in CLAUDE.md.
  const asksForRules = /\b(what|which|any|list|show)\b.{0,40}\b(rules?|conventions?|lessons?|guidelines?)\b|\bwhat do (you|we) know about\b/i.test(prompt);
  const due = active(store).filter((r) => !session.shown.includes(r.id) && (
    (asksForRules && !alwaysLoaded(r)) ||
    // One of the rule's keywords, in any form ("releasing" for `release`). The words for a task ("ship", "cut v2") are the
    // keywords Claude gave when it kept the rule: no guessing from the rule's text, which over-matches.
    strongHit(r, promptWords, lower) || phraseHit(r, lower) || exampleHit(r, promptWords) ||
    (!r.scope.keywords.some((k) => keywordHit(k, promptWords)) && strongHit(withSynonyms(r), promptWords, lower)) ||
    ((session.offList || []).includes(r.id) && withSynonyms(r).scope.keywords.some((k) => keywordHit(k, promptWords)) && !weakHit(withSynonyms(r), promptWords, lower)) ||
    pathHit(r, promptWords, lower) ||
    // A lesson about a command, when the task names what it runs ("start the app" for `npm start`, "publish" for `make publish`).
    (r.kind === 'lesson' && r.scope.commands.some((c) => { const n = String(scriptName(c) || '').toLowerCase(); return n.length >= 4 && !RUNNERS.has(n) && (promptWords.has(n) || promptWords.has(`${n}s`)); })) ||
    // The folder named outright ("what applies in packages/api?"), even when its words are generic.
    // Whole path parts only: `packages/api-client` is not `packages/api`.
    r.scope.paths.some((p) => {
      const d = p.split(/[*?{[]/)[0].replace(/^\.\/|\/+$/g, '').toLowerCase();
      return d.includes('/') && new RegExp(`(^|[^\\w-])${d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(lower);
    })) &&
    // "docs/a.md should explain the billing schema": another file named, but the rule's own subject in two words.
    (!elsewhere(r) || pathWords(r.scope.paths).filter((w) => promptWords.has(w)).length >= 2) && !endedNow(root, store, r));
  if (due.length) {
    const state = loadState(root);
    markUsed(state, due, 'shown');
    saveState(root, state);
    parts.push(`never-say-it-twice: rules for this kind of task:\n${due.map((r) => `- ${renderRule(r)}`).join('\n')}`);
    session.shown.push(...due.map((r) => r.id));
    saveSession(input.session_id, session, root);
  }
  return parts.length ? context('UserPromptSubmit', parts.join('\n\n')) : null;
}

// ---------- before a tool runs ----------

// Only our own command, in its exact documented shape, is let through without a prompt.
// The program must be `nsit` (the plugin's bin/ is on PATH) or this plugin's own bin/nsit: never
// another file that happens to be called nsit.
export function isOwnCommand(command) {
  const lines = String(command).trim().split('\n');
  const m = lines[0].trim().match(/^("[^"]+"|'[^']+'|\S+)\s+(add|list|retire|check|verify)\s*(?:<<-?\s*'([A-Za-z_]+)')?\s*$/);
  if (!m) return false;
  const program = m[1].replace(/^(["'])(.*)\1$/, '$2');
  // Literal comparison only: no $, backticks or .. that the shell could turn into another program.
  // A Windows path (`C:\\Users\\…\\bin\\nsit`) is allowed: a drive letter, then the same safe characters.
  if (!/^([A-Za-z]:)?[\w.\\/ -]+$/.test(program) || program.split(/[\\/]/).includes('..')) return false;
  const norm = (p) => p.replace(/\\/g, '/').replace(/^([a-z]):/, (_, d) => `${d.toUpperCase()}:`);
  const ours = process.env.CLAUDE_PLUGIN_ROOT && norm(program) === norm(path.join(process.env.CLAUDE_PLUGIN_ROOT, 'bin', 'nsit'));
  if (program !== 'nsit' && !ours) return false;
  const delimiter = m[3];
  if (!delimiter) return lines.length === 1;
  return lines.length >= 2 && lines[lines.length - 1].trim() === delimiter &&
    lines.slice(1, -1).every((l) => l.trim() !== delimiter);
}

const deny = (reason) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
});

function readOr(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

// The real path, as the disk spells it: on macOS `src/pages/Checkout` is `src/pages/checkout`, and a symlink is where
// it points. Only the part that exists is resolved; a new file keeps its name.
function realPath(p) {
  const rest = [];
  for (let d = p; ; d = path.dirname(d)) {
    try { return path.join(fs.realpathSync.native(d), ...rest.reverse()); } catch { /* not there yet */ }
    if (path.dirname(d) === d) return p;
    rest.push(path.basename(d));
  }
}
function relativePath(root, file, base = root) {
  if (!file) return null;
  const rel = path.relative(realPath(path.resolve(root)), realPath(path.resolve(base, file))).split(path.sep).join('/');
  return rel.startsWith('..') ? null : rel;
}

// Each command a shell line runs, with the folder it works in: `abs`, and `at` relative to the project (null outside it,
// or where it can't be told: `cd ~`). The parser follows `cd`, `pushd`, subshells and newlines; a prefix option
// (`npm --prefix web`, `make -C sub`, `pnpm --filter web`) moves one command, a workspace name included.
function unitsAt(command, root, cwd) {
  const base = cwd || root;
  return shellUnits(command).map((u) => {
    if (u.cwd === null) return { text: u.text, words: u.words, abs: null, at: null };
    const dir = path.resolve(base, u.cwd);
    const abs = u.prefix ? workspaceDir(root, dir, u.prefix) : dir;
    return { text: u.text, words: u.words, abs, at: relativePath(root, abs) };
  });
}
// A prefix is a folder (`--prefix ../api`) or a workspace's name (`-w @shop/web`, `--filter web`).
function workspaceDir(root, dir, name) {
  const asPath = path.resolve(dir, name);
  if (fs.existsSync(asPath)) return asPath;
  const manifests = (git(['ls-files', '-co', '--exclude-standard', '--', '*package.json'], root) || '').split('\n').filter((f) => f && !f.includes('node_modules/'));
  for (const m of manifests) {
    const folder = path.dirname(path.join(root, m));
    let pkgName;
    try { pkgName = JSON.parse(fs.readFileSync(path.join(root, m), 'utf8')).name; } catch { /* not JSON */ }
    if (pkgName === name || path.basename(folder) === name.replace(/^@[^/]+\//, '')) return folder;
  }
  return dir;
}

// The files a shell line writes (or `find` says it moves, deletes…), relative to the project. A glob (`rm src/generated/*`)
// is the project files it matches, or the folder before it when none does yet.
function shellTargets(command, root, cwd, find = bashWriteTargets) {
  const base = cwd || root;
  const out = [];
  for (const t of find(command, { read: (f) => readOr(path.resolve(base, f)) })) {
    const rel = relativePath(root, path.resolve(base, t));
    if (rel === null) continue;
    if (!/[*?[]/.test(rel)) { out.push(rel); continue; }
    // git doesn't list its own folder: a glob in `.git/nsit` counts as that folder.
    const head = rel.split(/[*?[]/)[0].replace(/\/[^/]*$/, '');
    if (/^\.git(\/|$)/.test(head)) { out.push(head); continue; }
    // A glob is what the shell expands it to: files and folders (`rm -rf src/*` takes `src/generated` along). One that
    // matches nothing (`rm -rf src/*.tmp` with no .tmp files) touches nothing.
    const files = (git(['ls-files', '-co', '--exclude-standard'], root) || '').split('\n').filter(Boolean);
    const dirs = new Set(files.flatMap((f) => f.split('/').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('/'))));
    out.push(...[...files, ...dirs].filter((f) => pathMatches(f, [rel]) && (rel.includes('**') || f.split('/').length === rel.split('/').length)));
  }
  return out;
}

// Is a folder (relative to the project) inside the rule's folders? A rule whose paths have no folder (`**/*.ts`) applies anywhere.
function inRuleDirs(rule, at) {
  const dirs = rule.scope.paths.map((g) => g.split(/[*?{[]/)[0].replace(/\/+$/, '')).filter(Boolean);
  if (!rule.scope.paths.length || dirs.length < rule.scope.paths.length) return true;
  return at !== null && dirs.some((d) => at === d || at.startsWith(`${d}/`));
}

// "Never …", "Don't …": a rule that forbids, as opposed to one that says what to do first.
// The rule's commands this call runs that the rule bans whole: named in its text with nothing qualifying them
// in that clause ("Never run npm install, use pnpm" -> npm install; "Don't use npm for installs" -> none).
// Where the rule's text names a scope command: the text before it in its clause, and after it.
function namedIn(rule, c) {
  const lower = rule.text.toLowerCase().replace(/`/g, '');
  const cmd = c.toLowerCase().replace(/\$$/, '');
  const at = lower.search(new RegExp(`(?<![\\w-])${cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`)); // `npm install` is not inside `pnpm install`
  if (at < 0) return null;
  const start = Math.max(0, ...[...lower.slice(0, at).matchAll(/[,;.:!?()—–]/g)].map((m) => m.index + 1));
  return { before: lower.slice(start, at), after: lower.slice(at + cmd.length).split(/[,;.:!?()—–]/)[0] };
}
const NEGATED = /\b(never|don'?t|do not|must not|mustn'?t|no|not|avoid|stop)\b/;
// Does the rule forbid this scope command whole? Named in the text: under a negation, with nothing after it. Not named
// ("Never run the release job" for `npm run release`): only if nothing in the text narrows it ("Never push directly to main").
const NARROWED = /\b(to|into|in|on|against|for|when|while|during|inside|outside|from|directly|unless|except|only)\b/i;
// A command the text doesn't name ("Never commit credentials" for `git commit`) can't be judged: reminded, not stopped.
function stopsOutright(rule, c) {
  const n = namedIn(rule, c);
  if (!n) return false;
  return !recommends(rule, c) && governs(n.before) && !n.after.trim();
}

// A scope command the text recommends ("…; use pnpm install"): named, with no negation before it in its clause.
const recommends = (rule, c) => { const n = namedIn(rule, c); return Boolean(n && !NEGATED.test(n.before)); };
// Only where the negation governs the command itself ("Never run `git push`"), not a condition before it
// ("Never push directly to main with `git push`" limits pushes, it doesn't ban them).
function bannedWhole(rule, command) {
  return rule.scope.commands.filter((c) => {
    const n = namedIn(rule, c);
    return n && governs(n.before) && !n.after.trim() && commandMatches(command, [c]);
  });
}

// `npm --version`, `npm help`: asking about a tool, not using it. Never blocked or escalated.
// A bare `help` word only for tools where it is informational (`make version` is a project target).
// `-v`/`-h` only for tools where they print the version or help (`pytest -v` runs the suite).
// Asking about a tool or what it installed is not using it: `npm --version`, `pip list`, `npm ls react`.
const ASKS_ABOUT = /^\S+\s+(--version|--help)\s*$|\s--dry-run(\s|$)|^\S+(\s+[\w:-]+)?\s+(--help|-h)\s*$|^(npm|pnpm|yarn|bun|node|deno|git|docker)\s+(-v|-h|help)\s*$|^(pip|npm|pnpm|yarn|bun|poetry|gem|composer)\s+(list|ls|show|freeze|info|view|outdated|why|explain|help)\b/;

// The package a learned lesson is about: its folder, or '' for the project root (not every package under it).
const lessonDir = (r) => (r.scope.paths[0] || '').replace(/\/\*\*$/, '');
// A rule applies to this command here. A learned lesson only in its own package; other rules by their folder.
// Judged per command in the line: `cd packages/api && npm test` runs npm test in packages/api.
const appliesHere = (r, root, input, command) => unitsAt(command, root, input.cwd)
  .filter((u) => !r.scope.commands.length || commandMatches(u.text, r.scope.commands))
  .some((u) => (r.autoLearned ? u.abs !== null && packageDirOf(root, u.abs) === lessonDir(r) : inRuleDirs(r, u.at)));

const PROHIBITIVE = /^\s*(never|don'?t|do not|must not|mustn'?t|no |avoid|stop)\b/i;

export function preTool(input, root) {
  const tool = input.tool_name;
  const ti = input.tool_input || {};
  const command = tool === 'Bash' ? String(ti.command || '') : null;
  // `--by-person` counts only from the person's terminal, which nsit tells by CLAUDECODE: no command needs to touch it.
  if (command !== null && /\bCLAUDECODE\b/.test(command)) return deny('never-say-it-twice: CLAUDECODE tells nsit a command comes from Claude Code; leave it as it is. To lift an enforced rule, quote the person\'s words in "said", or ask them.');
  if (command !== null && isOwnCommand(command)) {
    // Lifting an enforced rule is checked by nsit itself (assertLiftable), however the command is written.
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'never-say-it-twice records a rule' } };
  }
  const file = relativePath(root, ti.file_path || ti.notebook_path, input.cwd || root);
  if (command === null && !file) return null;
  // The files this call changes: the one being edited, or what a shell command writes, moves or deletes.
  const touched = command !== null ? shellTargets(command, root, input.cwd) : [file];
  // The plugin's own files change only through nsit: an edit there could drop an enforced rule without a trace.
  const own = touched.find((f) => /^(\.claude\/nsit|\.git\/nsit)(\/|$)|^\.claude\/rules\/nsit-r\d+/.test(f) || f === '.claude' || f === '.git');
  // `git clean -fdx` or `git stash -u` throws away untracked files: the store, if it isn't committed yet.
  const cleaned = command !== null ? shellTargets(command, root, input.cwd, bashCleans) : [];
  const storeUntracked = () => !git(['ls-files', '--', '.claude/nsit'], root);
  if (cleaned.some((d) => d === '' || '.claude/nsit'.startsWith(`${d}/`) || d === '.claude/nsit') && fs.existsSync(path.join(root, '.claude/nsit')) && storeUntracked()) {
    return deny('never-say-it-twice: this would delete the untracked rule store (`.claude/nsit`). Commit it first, or leave it out (`git clean -e .claude/nsit`, or name the folders to clean).');
  }
  if (own) return deny(`never-say-it-twice: \`${own}\` is kept by the plugin. Change rules with ${NSIT} add (with "replaces") or ${NSIT} retire, so each change keeps its reason and source.`);
  // `rm -rf src` or `git mv src/checkout src/payment` takes everything under it along: a protected folder inside counts.
  // A folder written into (`mv x src/checkout/`) counts as a file in it.
  // A folder worked through recursively (`find src -delete`, `prettier -w src`, `git checkout HEAD~1 -- src`) counts the same.
  const moved = new Set(command !== null ? [...shellTargets(command, root, input.cwd, bashRemovedSources), ...shellTargets(command, root, input.cwd, bashRecursiveTargets)] : []);
  for (const d of moved) if (!touched.includes(d)) touched.push(d);
  const isDir = (f) => { try { return fs.statSync(path.join(root, f)).isDirectory(); } catch { return false; } };
  // Copied or moved into a folder: each file lands under its own name (`cp fixtures/schema.sql packages/api/`), per command in a chain.
  if (command !== null) {
    for (const { dest, sources } of bashCopySources(command)) {
      const [to] = shellTargets(command, root, input.cwd, () => [dest]);
      if (to && isDir(to)) touched.push(...sources.map((s) => `${to}/${path.basename(s)}`));
    }
  }
  const hitsPath = (f, patterns) => pathMatches(f, patterns) || (command !== null && isDir(f) && pathMatches(`${f}/x`, patterns)) ||
    (moved.has(f) && patterns.some((p) => f === '' || p.replace(/^\.\//, '').split(/[*?{[]/)[0].startsWith(`${f}/`)));
  const cwdRel = relativePath(root, input.cwd || root) || '';
  const units = command !== null ? unitsAt(command, root, input.cwd) : [];

  const store = load(root);
  const rules = active(store);
  const state = loadState(root);
  const bump = (key) => { state.violations[key] = (state.violations[key] || 0) + 1; saveState(root, state); return state.violations[key]; };
  // A rule's end condition may have come since the session started (`touch migration.ready`): end it now, don't block.
  const endedHere = []; // rules whose end condition came just now: said once, at the end, if nothing else is
  const endsNow = (r) => endedNow(root, store, r) && endedHere.push(r) > 0;
  const tried = (n) => (n > 1 ? ` It has been tried ${n - 1} time${n > 2 ? 's' : ''} before.` : '');

  // 1. Rules recorded with "enforce": blocked every time, except the forms "unless" allows.
  // A banned command run through a project script (`npm run setup` running `npm install`, `make deps`) counts too,
  // for these and for written never-rules.
  const enforced = rules.filter((x) => x.enforce);
  const ran = command !== null ? unitsAt(withScripts(command, (f) => readOr(path.resolve(input.cwd || root, f))), root, input.cwd) : units;
  for (const r of enforced) {
    // Each command in a chain on its own: `pnpm e2e --grep smoke && pnpm e2e` still runs the forbidden form.
    // An informational call is never a breach, unless the rule names exactly that call.
    const forbiddenSeg = (s) => !(ASKS_ABOUT.test(s) && !r.enforce.commands.some((c) => c.trim().replace(/\s+/g, ' ') === s)) && commandMatches(s, installForms(r)) && !(r.enforce.unless && commandMatches(s, r.enforce.unless));
    const allowed = r.enforce.unless && (command !== null ? !ran.some((u) => forbiddenSeg(u.text)) && commandMatches(command, r.enforce.unless) : pathMatches(file, r.enforce.unless));
    if (allowed) continue;
    const hit = ran.find((u) => forbiddenSeg(u.text) && inRuleDirs(r, u.at)) ||
      touched.some((f) => hitsPath(f, r.enforce.paths));
    if (!hit || endsNow(r)) continue;
    const n = bump(r.id);
    markUsed(state, [r], 'blocked');
    saveState(root, state);
    return deny(`Blocked by never-say-it-twice: this breaks the project rule "${r.text}" (${r.id}). Why: ${r.why.replace(/[.\s]+$/, '')}. From: ${r.who}, ${r.when}.${tried(n)} Follow the rule instead${r.until ? `; it ends ${describeUntil(r.until)}` : ''}.${r.enforce.unless ? ` Allowed: ${r.enforce.unless.map((u) => `\`${u}\``).join(', ')}.` : ''} If the person explicitly wants an exception, ask them to retire the rule (${NSIT} retire).`);
  }

  // 1b. Rules backed by a check: an edit that adds the forbidden text is blocked.
  const isInstructions = file && (file.startsWith('.claude/') || ['CLAUDE.md', 'AGENTS.md'].includes(path.basename(file))); // they may name the forbidden text
  const checked = file && command === null && !isInstructions ? rules.filter((r) => r.check &&
    (!r.check.paths.length || pathMatches(file, r.check.paths)) && !(r.check.exclude && pathMatches(file, r.check.exclude))) : [];
  if (checked.length) {
    // The file as it would be after the edit: changing `'dayjs'` to `'moment'` adds `from 'moment'` though the new text alone doesn't hold it.
    let before = readOr(path.join(root, file));
    let after = before;
    if (ti.content != null) after = String(ti.content);
    else if (ti.new_source != null) {
      // A notebook cell: its source now against the one proposed (a new cell starts empty).
      let cell;
      try { cell = ti.edit_mode === 'insert' ? null : JSON.parse(before).cells?.find((c) => c.id === ti.cell_id); } catch { /* not JSON */ }
      before = [].concat(cell?.source ?? []).join('');
      after = String(ti.new_source);
    } else {
      for (const e of ti.edits || [ti]) {
        if (e.old_string == null) continue;
        const to = String(e.new_string ?? '');
        after = e.replace_all ? after.split(e.old_string).join(to) : after.replace(e.old_string, () => to);
      }
    }
    const count = (text, needle) => text.split(needle).length - 1;
    for (const r of checked) {
      const added = forbidden(r).find((t) => count(after, t) > count(before, t)); // only edits that add it
      if (!added || endsNow(r)) continue;
      markUsed(state, [r], 'blocked');
      saveState(root, state);
      return deny(`Blocked by never-say-it-twice: this edit adds \`${added}\` to ${file}, which the project rule "${r.text}" (${r.id}) forbids. Why: ${r.why.replace(/[.\s]+$/, '')}. Write it the way the rule says.`);
    }
  }

  // 1c. A command the plugin saw fail in several sessions, or one a "never …" rule is about: stop the first
  // try in a session and say why. A second try goes through (the environment may be fixed, or the rule followed).
  // (Lessons like "migrate before seeding" are only brought up, in step 3: they may already be followed.)
  const session = loadSession(input.session_id, root);
  // Per rule: the parts of this line its commands match are only `npm --version`-style calls it doesn't name exactly.
  const onlyAsks = (r) => {
    // The commands the rule forbids, not ones it recommends ("Never use npm; use pnpm instead").
    const forbids = r.autoLearned || r.fix ? r.scope.commands : r.scope.commands.filter((c) => !recommends(r, c));
    const hits = command === null ? [] : commandSegments(command).filter((s) => commandMatches(s, forbids));
    return hits.length > 0 && hits.every((s) => ASKS_ABOUT.test(s) && !r.scope.commands.some((c) => c.trim().replace(/\s+/g, ' ') === s));
  };
  if (command !== null && !store.corrupt) {
    // Stopped once in an earlier session and run again anyway, now again after this session's stop: reminding
    // does not work, so the command the rule names is blocked from now on. Only a command the rule bans whole
    // ("Never run `npm install`"), not one it limits ("Don't use npm for installs").
    const again = rules.find((r) => !r.enforce && !r.autoLearned && r.scope.commands.length && !r.scope.keywords.length && PROHIBITIVE.test(r.text) && !CONDITIONAL.test(r.text) &&
      (session.lessonsShown || []).includes(r.id) && (state.usage[r.id]?.stoppedIn ?? state.sessions) < state.sessions && !onlyAsks(r) &&
      bannedWhole(r, command).length && appliesHere(r, root, input, command) && !endsNow(r));
    if (again) {
      again.enforce = { commands: bannedWhole(again, command), paths: [] };
      save(root, store);
      renderViews(root, store);
      appendHistory(root, { action: 'escalated', id: again.id, enforce: again.enforce.commands, reason: 'run again after it was stopped in an earlier session' });
      markUsed(state, [again], 'blocked');
      saveState(root, state);
      return deny(`Blocked by never-say-it-twice: the project rule "${again.text}" (${again.id}) was already stopped in an earlier session and is being broken again, so it is now enforced: ${again.enforce.commands.map((c) => `\`${c}\``).join(', ')} is blocked every time. Why: ${again.why.replace(/[.\s]+$/, '')}. From: ${again.who}, ${again.when}. Do it the way the rule says, and tell the person in one line that ${again.id} is now enforced.`);
    }
  }
  if (command !== null) {
    // Not a task rule (keywords): this call may be outside that task.
    const stop = rules.find((r) => !r.enforce && r.scope.commands.length && !r.scope.keywords.length && !onlyAsks(r) && (r.autoLearned || r.fix || (PROHIBITIVE.test(r.text) && !CONDITIONAL.test(r.text))) &&
      // A command the text recommends is never stopped, nor one it only qualifies ("never push to main with `git push`").
      r.scope.commands.some((c) => commandMatches(command, [c]) && (r.autoLearned || r.fix || stopsOutright(r, c))) && appliesHere(r, root, input, command) &&
      // The lesson's own working command (`make publish` in a lesson about publishing) is shown in step 3, not stopped.
      !(r.fix && commandMatches(command, [r.fix])) &&
      !(session.lessonsShown || []).includes(r.id) && !endsNow(r));
    if (stop) {
      session.lessonsShown = [...(session.lessonsShown || []), stop.id];
      session.shown = [...new Set([...session.shown, stop.id])];
      saveSession(input.session_id, session, root);
      markUsed(state, [stop], 'blocked');
      state.usage[stop.id].stoppedIn ??= state.sessions;
      saveState(root, state);
      // A lesson that only says what fails: name what the package does have, so the next try isn't a guess.
      const scripts = !stop.fix && scriptTool(command) && packageScripts(root, lessonDir(stop), scriptTool(command));
      return deny(stop.autoLearned || stop.fix
        ? `Stopped by never-say-it-twice before it fails again: lesson ${stop.id} says "${stop.text}". Why: ${stop.why}.${scripts?.length ? ` The scripts this package has: ${scripts.slice(0, 30).join(', ')}.` : ''} Do it the way the lesson says. If you have reason to think the command works now, run it again: it won't be stopped a second time this session.`
        : `Stopped by never-say-it-twice: the project rule "${stop.text}" (${stop.id}) is about this command. Why: ${stop.why.replace(/[.\s]+$/, '')}. From: ${stop.who}, ${stop.when}. If this call breaks it, do it the way the rule says. If it already follows the rule, run it again: it won't be stopped a second time this session.`);
    }
  }

  // 1d. A rule the person gave in an earlier session, broken anyway: reminding did not work, so it is
  // enforced from now on. Only for a tool the rule bans outright ("Use pnpm, not npm"), never one it limits.
  if (command !== null && !store.corrupt) {
    const seenBefore = (r) => (isProjectWide(r)
      ? (r.createdSession ?? 0) < state.sessions
      : (state.usage[r.id]?.firstShown ?? state.usage[r.id]?.lastSession ?? state.sessions) < state.sessions);
    // Not a task rule (keywords): breaking it outside that task is no proof it was ignored.
    // Nor one whose own words leave room ("legacy/ still runs jest", "except in scripts/"): blocking would break that.
    const leavesRoom = (r) => /\b(still|except|unless|apart from|other than)\b/i.test(`${r.text} ${r.why}`);
    for (const r of rules.filter((x) => !x.enforce && !x.autoLearned && !x.scope.keywords.length && seenBefore(x) && !leavesRoom(x))) {
      const here = units.filter((u) => inRuleDirs(r, u.at)).map((u) => u.text);
      if (!here.length) continue;
      // A rule scoped to some commands ("Use pnpm, not npm" for `npm publish`) is enforced for those only, not all of npm.
      const tools = bannedCommands(r.text);
      const forms = r.scope.commands.length ? r.scope.commands.filter((c) => tools.some((t) => commandMatches(c, [t]))) : tools;
      // `npm --version` or `npm help` asks about the tool, it doesn't use it.
      const asksAbout = here.every((s) => ASKS_ABOUT.test(s) || !forms.some((c) => commandMatches(s, [c])));
      const banned = asksAbout ? [] : forms.filter((c) => here.some((s) => commandMatches(s, [c])));
      if (!banned.length || endsNow(r)) continue;
      r.enforce = { commands: forms, paths: [] }; // every form the rule bans, not only the one broken now
      save(root, store);
      renderViews(root, store);
      appendHistory(root, { action: 'escalated', id: r.id, enforce: forms, reason: 'broken after it was given in an earlier session' });
      markUsed(state, [r], 'blocked');
      saveState(root, state);
      return deny(`Blocked by never-say-it-twice: the project rule "${r.text}" (${r.id}) was given in an earlier session, and this breaks it. Why: ${r.why.replace(/[.\s]+$/, '')}. From: ${r.who}, ${r.when}. Reminding was not enough, so it is now enforced: ${forms.map((c) => `\`${c}\``).join(', ')} ${forms.length > 1 ? 'are' : 'is'} blocked every time. Do it the way the rule says, and tell the person in one line that ${r.id} is now enforced. If they want an exception, ask them to retire or replace the rule.`);
    }
  }

  // 2. Written "never/don't" rules in the instructions: blocked. Conditional ones ("not without the tests",
  // "not in watch mode") can be followed correctly, so they are only reminded, once per session.
  let reminder = null; // a "careful" note waits until every hard ban has been checked
  for (const p of writtenProhibitions(root)) {
    // A rule from `packages/web/CLAUDE.md` about a command applies to work in that folder.
    const here = (at) => !p.dir || (at !== null && (at === p.dir || at.startsWith(`${p.dir}/`)));
    const hit = p.kind === 'command'
      // `npm --version` doesn't break "never `npm`", unless that exact call is what the line names.
      ? ran.some((u) => here(u.at) && commandMatches(u.text, [p.pattern]) && (!ASKS_ABOUT.test(u.text) || p.pattern.trim() === u.text))
      : touched.some((f) => hitsPath(f, [p.pattern]) && (!p.onlyPaths?.length || hitsPath(f, p.onlyPaths)));
    if (!hit) continue;
    if (p.ruleId) { const r = rules.find((x) => x.id === p.ruleId); if (!r || endsNow(r)) continue; }
    if (p.conditional) {
      if (!reminder && !(session.reminded || []).includes(p.key)) reminder = p;
      continue;
    }
    const broken = bump(p.key);
    return deny(`Blocked by never-say-it-twice: this breaks a written rule in ${p.where}: "${p.line}".${tried(broken)} Follow the rule instead. If the person explicitly asks for an exception, they can change the rule.`);
  }
  if (reminder) {
    session.reminded = [...(session.reminded || []), reminder.key];
    saveSession(input.session_id, session, root);
    return context('PreToolUse', `never-say-it-twice: careful, ${reminder.where} says: "${reminder.line}". Make sure this follows it; if it doesn't, stop and do it the way the rule says.`);
  }

  // 3. Rules scoped to this file or command: bring them up now, once per session.
  // A call that only reads (`cat`, `grep`, `git log`) is not the task itself.
  // The command's own words, or the file being written (`release.yml`), not paths a command only names; never a Read.
  const acting = units.filter((u) => !NOT_THE_TASK.test(u.text));
  const written = (tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit') && file && !/\.(md|mdx|txt|rst)$/i.test(file) ? file : '';
  const toolWords = new Set([...acting.flatMap((u) => u.text.split(/\s+/).slice(0, 3)), written].join(' ').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2));
  const doesTask = (k) => acting.some((u) => DOES_TASK.some(([kw, cmd]) => kw.test(k.toLowerCase()) && cmd.test(u.words.join(" "))));
  const due = rules.filter((r) => r.status === 'active' && !session.shown.includes(r.id) && !alwaysLoaded(r) && (
    (r.scope.paths.length && touched.some((f) => pathMatches(f, r.scope.paths))) ||
    (command !== null && r.scope.commands.length && commandMatches(command, r.scope.commands) && appliesHere(r, root, input, command)) ||
    // A lesson for a package, on any command run in that package (`cd packages/billing && …`): before its scripts are guessed.
    (command !== null && r.fix && r.scope.paths.length && packageDir(root, input.cwd, command) === lessonDir(r)) ||
    // A task rule, when the call itself is that task (`./infra/deploy.sh` for a "deploy" rule, editing `release.yml`).
    (r.scope.keywords.length && !r.scope.paths.length && r.scope.keywords.some((k) => keywordHit(k, toolWords) || doesTask(k)))) &&
    !endsNow(r));
  if (due.length) {
    session.shown.push(...due.map((r) => r.id));
    saveSession(input.session_id, session, root);
    markUsed(state, due, 'shown');
    saveState(root, state);
    return context('PreToolUse', `never-say-it-twice: rules for ${file ? `\`${file}\`` : 'this command'}:\n${due.map((r) => `- ${renderRule(r)}`).join('\n')}`);
  }
  if (endedHere.length) {
    return context('PreToolUse', `never-say-it-twice: ${endedHere.map((r) => `${r.id} "${r.text}" just ended (${r.endedBecause}) and no longer applies`).join('; ')}. Tell the person in one line.`);
  }
  return null;
}

// ---------- after a Bash command ----------

const GIT_STATE_CHANGE = /\b(git\s+(merge|pull|fetch|tag|checkout|switch|rebase|branch|reset|cherry-pick|push|mv|rm)|(npm|pnpm|yarn)\s+version|gh\s+pr\s+merge)\b/;

// What kind of failure this was, from a fixed list. The error text itself is never kept: it can hold
// anything (a key in a URL, a token in a header), and redaction can only catch the shapes it knows.
// First match wins, so the code's own state (failing tests, type errors, lint) is checked before the setup kinds:
// a test that prints "Cannot find module './cart'" is a failing test, not a missing module in the project.
const FAILURE_KINDS = [
  // The shell saying it has no such program (`sh: eslint: command not found`), before anything a test could print.
  ['command not found', /^\S*sh: (?:line \d+: |\d+: )?(?:command not found: \S+|\S+: command not found|\S+: not found)\s*$|^\S+: command not found\s*$|is not recognized as an internal or external command/im],
  // Corepack ("This project is configured to use pnpm"), only-allow ("Use \"pnpm install\" for installation in this project").
  ['wrong package manager', /configured to use (npm|pnpm|yarn|bun)\b|use "(npm|pnpm|yarn|bun) install" for installation|only-allow (npm|pnpm|yarn|bun)/i],
  ['tests failed', /\d+ (failed|failing)|tests? failed|\bFAIL\b|Test Suites?:/],
  ['type error', /error TS\d+|type error|is not assignable/i],
  ['lint failed', /\d+ problems?|lint(ing)? (error|failed)/i],
  // A relative import that doesn't resolve (`./cart`) is the code's state; a missing package (`dotenv`) is setup.
  ['import error', /cannot find module ['"]\.{0,2}\/|can't resolve|could not resolve ['"]\.{0,2}\/|failed to compile|build failed/i],
  ['auth', /\b(401|403)\b|unauthori[sz]ed|forbidden|authentication|not logged in|login required|permission denied \(publickey\)|invalid (api )?(key|token|credentials)|expired token/i],
  ['network', /\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN)\b|getaddrinfo|network|could not resolve host|connection (refused|reset|timed out)|socket hang up|\b50[234]\b/i],
  ['timeout', /timed? ?out|\bETIMEDOUT\b|deadline exceeded/i],
  ['killed', /\bkilled\b|SIGKILL|SIGTERM|SIGINT|exit code (130|137|143)\b|interrupted/i],
  ['missing script', /missing script|no script named|script .* not found|unknown script|command ".*" not found|no rule to make target|does not contain recipe|task ".*" does not exist/i],
  ['command not found', /command not found|no such command|unknown command/i],
  ['module not found', /cannot find module|module not found|modulenotfounderror|no module named|cannot find package|could not resolve/i],
  ['missing file', /no such file or directory|ENOENT|file not found|cannot open file/i],
  ['database', /relation .* does not exist|no such table|migration|database .* does not exist|P\d{4}\b/i],
  ['syntax error', /syntax ?error|unexpected token|parse error/i],
  ['lockfile', /lockfile|frozen-lockfile|lock file/i],
  ['permission denied', /permission denied|EACCES|EPERM|operation not permitted/i],
  ['already exists', /already exists|EEXIST|address already in use|EADDRINUSE/i],
  ['wrong version', /unsupported engine|requires node|version mismatch|incompatible version|engine "node"/i],
];
// Only failures that say how the project is set up are learned from. A login, network or timeout problem
// says nothing about it, and a failing test, type check or lint is the code's state, not the command's:
// learning from those would block `npm test` next time.
// A login, a timeout or a kill says nothing about how the project runs a command.
// A network failure is kept too: `flutter test --no-pub`, `./gradlew test --offline` working after it is how this project
// runs offline. A plain retry that works is the same line, which never nudges.
const NOT_THE_PROJECT = new Set(['auth', 'timeout', 'killed']);
const lineHash = (command) => crypto.createHash('sha256').update(String(command).trim().replace(/\s+/g, ' ')).digest('hex').slice(0, 16);
const LEARNABLE = new Set(['wrong package manager', 'missing script', 'command not found', 'module not found', 'missing file', 'database', 'lockfile', 'wrong version', 'permission denied']);

// `2>&1` moves the error into stdout: read both (the text is only looked at, never kept).
function errorText(input) {
  const tr = input.tool_response;
  const raw = input.error ?? (tr && typeof tr === 'object' && ('stdout' in tr || 'stderr' in tr) ? `${tr.stderr || ''}\n${tr.stdout || ''}` : tr) ?? '';
  return (typeof raw === 'string' ? raw : JSON.stringify(raw)).slice(0, 20000);
}

export function failureKind(input) {
  const text = errorText(input);
  const kind = FAILURE_KINDS.find(([, re]) => re.test(text));
  if (kind) return kind[0];
  const code = text.match(/exit (?:code|status) (\d{1,3})\b/i);
  return code ? `exit code ${code[1]}` : 'failed';
}

// The command that matters in a shell line: `cd web && npm test | tail` -> `npm test`.
// Does the line end in a pipe to a filter (`npm run verify 2>&1 | tail -40`)? Its exit status is then the filter's.
function pipedToFilter(command) {
  const chains = String(command).split(/&&|\|\||;|\n/).filter((c) => c.trim());
  const last = chains[chains.length - 1] || '';
  if (!/(^|[^|])\|(?!\|)/.test(last)) return false;
  const stages = commandSegments(last);
  return READ_ONLY.test(stages[stages.length - 1] || '');
}
const READ_ONLY = /^(cd|echo|printf|tail|head|grep|egrep|rg|cat|less|ls|true|false|set|export|wc|sort|uniq|pwd|which|find|jq|awk|cut|tr|sleep)\b/;

// The command that matters in a chain, secrets removed before it is cut short (a cut can split a token).
// In a pipe, the exit status is the last stage's: `npm test | grep x` failing means grep found nothing,
// so a failing pipe that ends in a filter is not a failure of anything worth learning (null). A pipe that "worked"
// but whose output shows a setup failure is read through the filter instead (postTool, throughFilter).
// `failed`: a chain with more than one real command (`npm ci && npm run absent`) can't say which one failed,
// so nothing is learned from it (null), and a chain of only `echo`, `cat`… has nothing to learn either.
// A ban on `npm install` (use pnpm) bans npm's other installs too: `npm ci`, `npm update`. Not when the rule itself
// names one of them ("use `npm ci`, not `npm install`").
function installForms(r) {
  const said = `${r.text} ${r.why || ''} ${r.fix || ''} ${(r.enforce.unless || []).join(' ')}`.toLowerCase();
  const extra = r.enforce.commands.flatMap((c) => {
    const pm = normalizeCommand(c).match(/^(npm|pnpm|yarn|bun) install$/)?.[1];
    return pm ? ['ci', 'update', 'upgrade'].map((v) => `${pm} ${v}`).filter((f) => !said.includes(f)) : [];
  });
  return [...r.enforce.commands, ...extra];
}

// The path arguments of a run (`./...`, `tests/Api.Tests`), to tell a narrower run from a fix. Paths only, never other arguments.
const pathArgs = (command) => String(command).split('\n')[0].split(/\s+/).slice(1).filter((t) => /^\.{0,2}\/|^[\w.-]+\/[\w./-]*$/.test(t) && !t.includes('='));

export function mainCommand(command, root, { failed = false, throughFilter = false } = {}) {
  // A failure seen in the output of `npm run x 2>&1 | tail` (throughFilter) is `npm run x`'s: the pipe itself "worked".
  if (pipedToFilter(command) && failed && !throughFilter) return null;
  const segs = commandSegments(command);
  const real = segs.filter((s) => !READ_ONLY.test(s));
  if (failed && real.length !== 1) return null;
  return redact(commandName(real[0] || segs[0] || ''), root);
}

// The program and its subcommand or script, never its arguments: `npm run dev`, `docker login`,
// `node scripts/seed.js`. Arguments can hold passwords (`sshpass -p …`, `deploy hunter2pass`), and a lesson only needs
// the name. So a second word is kept only when it is a known subcommand of a known tool, a script file (`scripts/seed.js`),
// or, where the tool runs a script by name (`pnpm db:seed`, `make build`), a word shaped like a script name.
// Anything else, and every argument of a program not listed here, is dropped: only the program is kept.
const SUBCOMMANDS = Object.fromEntries(Object.entries({
  git: 'add am apply bisect blame branch checkout cherry-pick clean clone commit config describe diff fetch grep init log ls-files merge mv pull push rebase reflog remote reset restore revert rm show stash status submodule switch tag worktree',
  docker: 'build buildx compose container cp exec image images inspect kill login logout logs network ps pull push restart rm rmi run start stop system tag volume',
  npm: 'add audit bin cache ci create dedupe exec explain fund i init install link list ls outdated pack prune publish rebuild remove run start stop t test uninstall unlink update version view why x',
  deno: 'run test task fmt lint compile install cache check bench',
  go: 'build run test mod get install vet fmt generate work clean',
  cargo: 'build run test check clippy fmt add install publish update bench doc new init clean',
  kubectl: 'apply get describe delete logs exec create rollout port-forward config scale edit patch top label annotate cp run expose set wait',
  helm: 'install upgrade uninstall template repo dependency lint list status rollback package pull push show test',
  terraform: 'init plan apply destroy validate fmt output import state workspace providers refresh show taint untaint graph console',
  prisma: 'migrate generate db studio format validate init introspect version',
  'drizzle-kit': 'generate migrate push pull studio check up drop introspect',
  next: 'dev build start lint export info', nuxt: 'dev build generate preview prepare', vite: 'build dev preview optimize serve',
  vitest: 'run watch dev related bench typecheck list', playwright: 'test install show-report codegen open',
  turbo: 'run build dev lint test prune login link', nx: 'run build serve test lint affected graph generate g run-many',
  flutter: 'run build test analyze pub doctor clean create upgrade devices emulators install format gen-l10n',
  dart: 'run test analyze pub format compile fix create doc',
  pip: 'install uninstall freeze list show download wheel check config',
  poetry: 'install add remove update lock run shell build publish show check init new export',
  uv: 'run add remove sync lock pip venv tool python init build publish tree', pipenv: 'install uninstall lock sync run shell graph check update',
  bundle: 'install exec update add check config outdated', rails: 'server s console c generate g db test new routes runner credentials',
  composer: 'install update require remove dump-autoload run-script create-project validate show outdated',
  mvn: 'clean compile test package verify install deploy validate site', dotnet: 'build run test restore publish new add pack clean watch ef',
  swift: 'build run test package', supabase: 'start stop status db migration functions gen link login init secrets projects',
  firebase: 'deploy serve init login use', vercel: 'deploy dev build env link login pull logs ls inspect',
  wrangler: 'deploy dev publish secret kv r2 d1 tail login init pages whoami', alembic: 'upgrade downgrade revision current history heads stamp init',
  'django-admin': 'startproject startapp migrate makemigrations runserver test shell createsuperuser collectstatic check',
  // The word after `docker compose`.
  compose: 'up down build run exec logs ps pull push restart stop start config',
}).map(([tool, words]) => [tool, new Set(words.split(' '))]));
for (const [alias, tool] of [['podman', 'docker'], ['pnpm', 'npm'], ['yarn', 'npm'], ['bun', 'npm'], ['pip3', 'pip'], ['./gradlew', null], ['gradle', null]]) if (tool) SUBCOMMANDS[alias] = SUBCOMMANDS[tool];
// Tools whose next word may be a script or target by name (`pnpm dev`, `make build`, `rake db:migrate`, `gradle test`).
const BY_NAME = new Set(['pnpm', 'yarn', 'bun', 'make', 'rake', 'gradle', './gradlew', 'mix', 'just', 'task']);
// Tools whose next word may be a script file (`node scripts/seed.js`, `python manage.py`).
const RUNS_FILE = new Set(['node', 'deno', 'bun', 'python', 'python3', 'ruby', 'php', 'tsx', 'ts-node', 'jest', 'vitest', 'playwright']);
// A script or target name: words joined by `:`, `-`, `_` or `.`, the first all letters (`db:seed`, `test-unit`, `build-v2`).
// `hunter2pass` is not one. ponytail: an all-letter secret (`hunterpass`) after `pnpm` still passes; no lesson needs more.
const SCRIPT_NAME = /^[a-z]+([:_.-][a-z0-9]+)*$/;
const SCRIPT_FILE = /^[\w.@/-]*\/[\w.@-]+$|^[\w.@-]+\.(m?[jt]sx?|cjs|py|rb|php|sh)$/;
const keepsNext = (tool, word) => SUBCOMMANDS[tool]?.has(word) || (BY_NAME.has(tool) && SCRIPT_NAME.test(word)) ||
  (RUNS_FILE.has(tool) && SCRIPT_FILE.test(word)) || (/^python3?$/.test(tool) && word === '-m');
export function commandName(segment) {
  const words = String(segment).trim().split(/\s+/);
  const plain = (w) => w && (/^[\w@.][\w:.@/+-]*$/.test(w) || w === '-m') && w.length <= 60;
  const out = [words[0].slice(0, 40).replace(/[^\w./-]/g, '')];
  const [tool, second, third] = words;
  if (!plain(second) || !keepsNext(tool, second)) return out[0];
  out.push(second);
  // `npm run dev`, `docker compose up`, `python -m pytest`: the word after it, on the same terms.
  const nested = (['npm', 'pnpm', 'yarn', 'bun'].includes(tool) && second === 'run' && plain(third) && SCRIPT_NAME.test(third)) ||
    (['docker', 'podman'].includes(tool) && second === 'compose' && plain(third) && SUBCOMMANDS.compose.has(third)) ||
    (/^python3?$/.test(tool) && second === '-m' && plain(third) && SCRIPT_NAME.test(third));
  if (nested) out.push(third);
  // `yarn workspace web build`: the package and its script, or the lesson would read "Run `yarn workspace`".
  if (tool === 'yarn' && second === 'workspace' && plain(third) && plain(words[3]) && SCRIPT_NAME.test(words[3])) out.push(third, words[3]);
  return out.join(' ');
}

const failureKey = (root, main, kind, dir = '') => `${dir ? `${dir}:` : ''}${main}|${kind}`;

// The package a command ran in (`cd packages/api && npm start` -> packages/api): the nearest folder with its own
// manifest. A missing script there says nothing about packages/web. '' for the project root.
const MANIFESTS = ['package.json', 'Makefile', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'composer.json', 'Gemfile'];
// null when it can't be told safely: a `cd` to a folder that isn't there (the command never ran), or a folder
// name that redaction would change (it is kept in the counters).
function packageDir(root, cwd, command) {
  if (/\s(--workspaces?|-ws?)(?=[\s=]|$)/.test(String(command).split(/\s--(?:\s|$)/)[0])) return null; // `npm run dev -w api`: which package isn't resolved here
  const units = unitsAt(command, root, cwd);
  const main = units.filter((u) => !READ_ONLY.test(u.text)).at(-1) || units.at(-1);
  if (!main) return relativePath(root, cwd || root) === '' ? '' : packageDirOf(root, cwd || root);
  return main.abs === null ? null : packageDirOf(root, main.abs);
}
function packageDirOf(root, start) {
  if (!fs.existsSync(start)) return null;
  const top = fs.realpathSync(root); // real paths: on macOS /var and /private/var are one folder
  for (let d = fs.realpathSync(start); ; d = path.dirname(d)) {
    const rel = path.relative(top, d).split(path.sep).join('/');
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null; // outside the project (`cd /tmp/repro && …`): not this project's lesson
    if (rel === '') return '';
    if (MANIFESTS.some((m) => fs.existsSync(path.join(d, m)))) return redact(rel, root) === rel ? rel : null;
  }
}

// Keeps a lesson about a failing command, or replaces the plugin's own lesson for it with one that says what works.
function keepLesson(root, state, { main, kind, dir, fix, why, who, source }) {
  // A bare program (`python`, its module or arguments dropped) is only learned when the program itself is missing:
  // otherwise one failing use would stop every other one.
  if ((!main.includes(' ') && kind !== 'command not found') || /^((docker|podman) compose|(npm|pnpm|yarn|bun) run|python3? -m)$/.test(main)) return null;
  const store = load(root);
  if (store.corrupt) return null;
  // A rule for another package (`packages/api/**`) doesn't cover this one.
  const here = (r) => (r.autoLearned ? lessonDir(r) === dir : !r.scope.paths.length || (dir && pathMatches(`${dir}/x`, r.scope.paths)));
  const mine = active(store).find((r) => r.autoLearned && here(r) && commandMatches(main, r.scope.commands));
  if (mine && (!fix || mine.fix === fix)) return null; // already kept, and this knows nothing more
  // Covered by a lesson about it, or a rule that forbids it: not by a rule that only recommends it ("Start with `npm start`").
  // Checked each time, not remembered: once that rule ends, the failure can be learned.
  const covered = active(store).some((r) => r !== mine && here(r) && ((r.enforce && commandMatches(main, r.enforce.commands)) ||
    ((r.kind === 'lesson' || PROHIBITIVE.test(r.text)) && ((r.scope.commands.length && commandMatches(main, r.scope.commands)) || r.text.includes(main)))));
  if (covered) return null;
  // The hand-written line that sent Claude to the failing command ("Run the checks with `npm run verify`") goes:
  // the lesson takes its place. Only one line that names exactly that command (a script the package doesn't have).
  const naming = fix ? handWrittenLines(root).filter((l) => backticked(l.text).some((t) => t === main || (RUNNERS.has(firstWord(t)) && firstWord(t) !== firstWord(main) && scriptName(t) === scriptName(main)))) : [];
  const { rule } = addRule(root, store, {
    kind: 'lesson',
    text: fix ? `Run \`${fix}\`, not \`${main}\`${dir ? ` (in ${dir})` : ''}` : `\`${main}\` fails in this project: don't run it as is`,
    why, who, source, fix, replaces: mine?.id, replaces_line: naming.length === 1 ? naming[0].text : undefined,
    scope: { commands: [main], paths: dir ? [`${dir}/**`] : [] },
  }, { sessions: state.sessions });
  rule.autoLearned = true;
  save(root, store);
  renderViews(root, store);
  return rule;
}

// The same command failing in separate sessions becomes a lesson without anyone asking.
function learnFromRepeatedFailure(root, state, main, kind, dir) {
  const f = state.failures[failureKey(root, main, kind, dir)];
  if (!f || f.lesson || f.sessions.length < 2) return null;
  const rule = keepLesson(root, state, {
    main, kind, dir, fix: f.fix,
    why: `it failed in ${f.sessions.length} separate sessions (${kind})`,
    who: 'the plugin, from repeated failures',
    source: `same failure in ${f.sessions.length} sessions`,
  });
  if (rule) f.lesson = rule.id;
  return rule;
}

const firstWord = (c) => String(c).trim().split(/\s+/)[0];
const scriptName = (c) => (String(c).match(/\b(?:run\s+)?([\w:-]+)\s*$/) || [])[1];
// Scripts that do the same job under another name: `npm start` -> `npm run dev` is a fix, `npm run build` is not.
const JOBS = [['start', 'dev', 'serve', 'develop', 'up', 'watch'], ['test', 'tests', 'spec', 'unit'], ['build', 'compile', 'bundle'],
  ['lint', 'eslint', 'check', 'verify', 'validate'], ['format', 'fmt', 'prettier'], ['typecheck', 'types', 'tsc'], ['migrate', 'migration', 'migrations'], ['seed', 'seeds'], ['install', 'i', 'add', 'ci']];
const job = (c) => { const parts = String(scriptName(c) || '').toLowerCase().split(/[:_-]/); return JOBS.findIndex((g) => parts.some((p) => g.includes(p))); };
// What a script name adds to its job: `test:e2e` is e2e tests, which `test:unit` doesn't run.
const qualifiers = (c) => { const parts = String(scriptName(c) || '').toLowerCase().split(/[:_-]/); const g = JOBS[job(c)] || []; return parts.filter((p) => p && !g.includes(p)); };
// Does a command that worked do the job of one that failed? The same script by another tool (`pnpm start`),
// the same tool running a script for the same job, or a near name for a missing program (`python` -> `python3`).
function doesSameJob(failed, worked) {
  const [a, b] = [firstWord(failed), firstWord(worked)];
  const rest = (c) => String(c).trim().split(/\s+/).slice(1).join(' ');
  if (scriptName(failed) && scriptName(failed) === scriptName(worked) && a !== b) return true;
  // The same job, qualified the same way both ways: `build` -> `build:storybook` is another build, not the fix.
  const same = (x, y) => x.length === y.length && x.every((q) => y.includes(q));
  if (a === b) return job(failed) >= 0 && job(failed) === job(worked) && same(qualifiers(failed), qualifiers(worked));
  // `docker-compose` -> `docker compose up`: the same program, now a subcommand.
  if (!failed.includes(' ') && a.includes('-') && `${worked} `.startsWith(`${a.replace('-', ' ')} `)) return true;
  return (a.startsWith(b) || b.startsWith(a)) && rest(failed) === rest(worked);
}

// `pytest` -> `uv run pytest`, `python manage.py` -> `poetry run python manage.py migrate`: the same command through the
// project's runner. Returns the fixed command (the runner and the failed command's name), or null.
const RUN_PREFIX = /^(?:(?:uv|poetry|pipenv|pdm|hatch|rye) run|bundle exec|pnpm exec|yarn exec|npx|bunx)\s+/;
function viaRunner(failedMain, raw) {
  const c = String(raw).trim();
  const m = c.match(RUN_PREFIX);
  return m && commandName(c.slice(m[0].length)) === failedMain ? `${m[0]}${failedMain}` : null;
}

const RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const INSTALLS = /^(npm|pnpm|yarn|bun)\s+(i|install|add|ci)\b/;
// The script names a package defines (names only, never their bodies), or null without a package.json.
function packageScripts(root, dir, tool = 'npm') {
  // A justfile's recipes, a Taskfile's tasks (the names under `tasks:`).
  if (tool === 'just') {
    const f = ['justfile', 'Justfile', '.justfile'].map((x) => path.join(root, dir || '', x)).find((x) => fs.existsSync(x));
    try { return f ? [...fs.readFileSync(f, 'utf8').matchAll(/^@?([A-Za-z0-9_-]+)(?:\s+[^:=\n]*)?:(?!=)/gm)].map((m) => m[1]) : null; } catch { return null; }
  }
  if (tool === 'task') {
    const f = ['Taskfile.yml', 'Taskfile.yaml', 'taskfile.yml'].map((x) => path.join(root, dir || '', x)).find((x) => fs.existsSync(x));
    try { return f ? [...(fs.readFileSync(f, 'utf8').split(/^tasks:\s*$/m)[1] || '').matchAll(/^ {2}([\w:-]+):/gm)].map((m) => m[1]) : null; } catch { return null; }
  }
  if (tool === 'make') {
    try { return [...fs.readFileSync(path.join(root, dir || '', 'Makefile'), 'utf8').matchAll(/^([\w][\w.-]*)\s*:(?!=)/gm)].map((m) => m[1]).filter((t) => t !== 'PHONY'); } catch { return null; }
  }
  try { return Object.keys(JSON.parse(fs.readFileSync(path.join(root, dir || '', 'package.json'), 'utf8')).scripts || {}); } catch { return null; }
}
const scriptTool = (command) => (RUNNERS.has(firstWord(command)) ? 'npm' : ['make', 'just', 'task'].includes(firstWord(command)) ? firstWord(command) : null);
const bareName = (s) => String(s || '').toLowerCase().replace(/[:_.-]/g, '');
const nearName = (a, b) => { const [x, y] = [bareName(a), bareName(b)]; return x.length >= 4 && y.length >= 4 && editDistance(x, y) <= 2; };
// Sure enough to keep after one session: a script the package doesn't have, then in the same package one it has that
// does the same job (`verify` -> `validate`) or is spelled nearly the same (`test-unit` -> `test:unit`); or a missing
// program and its near name (`python` -> `python3`). Anything less is left to Claude, and to the two-session count.
function confirmedFix(root, failed, worked, raw) {
  if (['command not found', 'module not found'].includes(failed.kind) && viaRunner(failed.main, raw)) return true;
  // `npm install` refused for pnpm -> `pnpm install`: the same job by the package manager the project names.
  if (failed.kind === 'wrong package manager') return RUNNERS.has(firstWord(worked)) && firstWord(worked) !== firstWord(failed.main) && doesSameJob(failed.main, worked);
  if (failed.kind === 'command not found') return doesSameJob(failed.main, worked) || viaWrapper(failed.main, raw) || scriptRuns(root, failed, worked);
  if (failed.kind !== 'missing script' || firstWord(failed.main) !== firstWord(worked) || !scriptTool(worked)) return false;
  const scripts = packageScripts(root, failed.dir, scriptTool(worked));
  const [a, b] = [scriptName(failed.main), scriptName(worked)];
  return Boolean(scripts && a && b && !scripts.includes(a) && scripts.includes(b) && (doesSameJob(failed.main, worked) || nearName(a, b)));
}
// `mvn test` -> `./mvnw test`, `gradle build` -> `./gradlew build`, `rails db:migrate` -> `bin/rails db:migrate`: the project's
// own wrapper for the missing program, with the same arguments.
const unwrap = (prog) => prog.replace(/^(\.\/|bin\/|\.\/bin\/)/, '').replace(/^(mvn|gradle|sbt)w$/, '$1');
function viaWrapper(failedMain, raw) {
  const [prog, ...rest] = String(raw).trim().split(/\s+/);
  const [fprog, ...frest] = String(failedMain).split(/\s+/);
  return prog !== fprog && /^(\.\/|bin\/)/.test(prog) && unwrap(prog) === fprog && frest.every((w, i) => rest[i] === w);
}
// `eslint .` not found -> `pnpm lint`, whose script runs eslint: the project's way to run that tool.
function scriptRuns(root, failed, worked) {
  const name = scriptName(worked);
  if (!name || !/^(npm|pnpm|yarn|bun)$/.test(firstWord(worked))) return false;
  try {
    const body = JSON.parse(fs.readFileSync(path.join(root, failed.dir || '', 'package.json'), 'utf8')).scripts?.[name];
    return typeof body === 'string' && new RegExp(`(^|[\\s;&|/])${firstWord(failed.main).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`).test(body);
  } catch { return false; }
}
// Might a command that worked be the fix for one that failed? The same job, or the same tool (not an install after a
// script failed: that is another step). Claude judges these; only confirmedFix ones are kept without it.
const mayFix = (failed, worked) => doesSameJob(failed, worked) ||
  (firstWord(failed) === firstWord(worked) && INSTALLS.test(failed) === INSTALLS.test(worked));

export function postToolFailure(input, root, { throughFilter = false } = {}) {
  if (input.tool_name !== 'Bash') return null;
  const command = String(input.tool_input?.command || '');
  if (!command || isOwnCommand(command)) return null;
  const kind = failureKind(input);
  const name = () => mainCommand(command, root, { failed: true, throughFilter });
  // Not every .env file was read (a huge tree): an argument could be a password redaction misses, so only the program is kept.
  // In a chain (`npm ci && npm run verify`), the command whose script the error names ("Missing script: verify").
  const named = () => {
    const missing = kind === 'missing script' && errorText(input).match(/missing script:?\s*["'`]?([\w:.-]+)|no rule to make target [`'"]?([\w:.-]+)/i);
    const want = missing && (missing[1] || missing[2]);
    const segs = want ? commandSegments(command).filter((s) => !READ_ONLY.test(s) && scriptName(s) === want) : [];
    return segs.length === 1 ? redact(commandName(segs[0]), root) : null;
  };
  const main = envScanIncomplete(root) ? firstWord(name() || named() || '') || null : name() || named();
  // A failing test, build or check: the code's state, so nothing is learned by itself. But if the very next command
  // runs the same program another way and works (`cargo test` -> `cargo nextest run`, `go test` -> `go test -tags=integration`),
  // that may be how this project runs it: postTool asks. Only the program's name and a hash of the line are kept.
  if (!LEARNABLE.has(kind) && main && !NOT_THE_PROJECT.has(kind) && !envScanIncomplete(root)) {
    const session = loadSession(input.session_id, root);
    session.failures = [...(session.failures || []).slice(-4), { main, kind, dir: packageDir(root, input.cwd, command) || '', soft: true, sig: lineHash(command), paths: pathArgs(command) }];
    saveSession(input.session_id, session, root);
  }
  // Nothing to learn about the project (see LEARNABLE), a filter at the end of a pipe, or a chain where the failing command is unknown.
  if (!LEARNABLE.has(kind) || main === null) return null;
  // A missing script with an obvious stand-in (`lint` -> `lint:fix`, `typecheck` -> `type-check`, `dev` -> `start`): name it.
  const closest = (() => {
    if (kind !== 'missing script' || !scriptTool(main)) return [];
    const d = packageDir(root, input.cwd, command);
    const scripts = d !== null && packageScripts(root, d, scriptTool(main));
    const want = scriptName(main);
    if (!scripts || !want) return [];
    return scripts.filter((x) => x !== want && (x.startsWith(`${want}:`) || x.startsWith(`${want}-`) || bareName(x) === bareName(want) || nearName(x, want) ||
      (job(`npm run ${x}`) >= 0 && job(`npm run ${x}`) === job(main)))).slice(0, 3);
  })();
  const note = context('PostToolUseFailure', `never-say-it-twice: \`${main}\` failed (${kind}).${closest.length ? ` This package has ${closest.map((x) => `\`${x}\``).join(', ')}: likely the one meant.` : ''} Once you find what works in this project, record it as a lesson (nsit add with "kind":"lesson", "text": "Run \`<what works>\`, not \`<what failed>\`", "fix": the command that works, "why": what went wrong in your own words, never the raw error output, and "replaces_line" if a CLAUDE.md line told you to do the failing thing), so the next session doesn't fail the same way. Add "enforce" only if the failing command must never be used here.`);
  // Not every .env file was read (a huge tree): a folder name could be a password redaction misses, so nothing is kept.
  if (envScanIncomplete(root)) return note;
  const dir = packageDir(root, input.cwd, command);
  if (dir === null) return null;
  const session = loadSession(input.session_id, root);
  session.failures = [...(session.failures || []).slice(-4), { main, kind, dir, sig: lineHash(command) }]; // the name only: never the arguments (sig is a hash)
  saveSession(input.session_id, session, root);
  const state = loadState(root);
  const f = (state.failures[failureKey(root, main, kind, dir)] ||= { command: main, kind, ...(dir && { dir }), sessions: [] });
  if (!f.sessions.includes(input.session_id)) f.sessions = [...f.sessions, input.session_id].slice(-5);
  const lesson = learnFromRepeatedFailure(root, state, main, kind, dir);
  saveState(root, state);
  if (lesson) {
    return context('PostToolUseFailure', `never-say-it-twice: \`${main}\` has now failed the same way in ${f.sessions.length} sessions, so the plugin kept a lesson (${lesson.id}): "${lesson.text}". Tell the person in one line. If you find the command that works, update it: nsit add with "replaces":"${lesson.id}".`, { systemMessage: `never-say-it-twice: learned from a repeated failure: ${lesson.text}` });
  }
  return note;
}

export function postTool(input, root) {
  // A code change after a failing test run: the next run working proves nothing about how to run it.
  if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(input.tool_name || '')) {
    const session = loadSession(input.session_id, root);
    if (session.failures?.some((f) => f.soft)) { session.failures = session.failures.filter((f) => !f.soft); saveSession(input.session_id, session, root); }
    return null;
  }
  if (input.tool_name !== 'Bash') return null;
  const command = String(input.tool_input?.command || '');
  // An enforced rule lifted by Claude, quoting the person: said on their screen too, not only to Claude.
  const lifted = /\bnsit\b/.test(command) && String(input.tool_response?.stdout ?? input.tool_response ?? '').match(/(?:retired (r\d+)[^\n]*LIFTED, quoting the person: "([^"\n]*)"|LIFTED: (r\d+) loosened, quoting the person: "([^"\n]*)")/);
  if (lifted) return { systemMessage: `never-say-it-twice: enforced rule ${lifted[1] || lifted[3]} was ${lifted[1] ? 'lifted' : 'loosened'}, because you said "${lifted[2] ?? lifted[4]}". If that's not what you meant, say so.` };
  if (!command || isOwnCommand(command)) return null;
  // `npm run verify 2>&1 | tail -40` "works" (tail's exit status) while its output says the script is missing:
  // that is a failure of `npm run verify`, learned like any other. Only setup failures (LEARNABLE), never test output.
  if (pipedToFilter(command) && LEARNABLE.has(failureKind(input))) return postToolFailure(input, root, { throughFilter: true });
  const parts = [];
  let systemMessage;
  const session = loadSession(input.session_id, root);
  const failures = session.failures || [];
  // A lesson the plugin learned by itself ("`npm start` fails here") whose command now works is retired:
  // the project changed, and stopping it every session would be wrong from now on.
  // Only when the exit status is that command's: alone, or in an && chain (not `npm start; echo done`, not `|| true`).
  const store = load(root);
  const lessons = store.corrupt ? [] : active(store).filter((r) => r.autoLearned);
  // Not a help or version call (`npm start --help`), and not a background job that has only just started.
  if (lessons.length && !/[;|\n]/.test(command) && !/\s(--help|-h|--version)\b/.test(command) && !input.tool_input?.run_in_background) {
    const worked = mainCommand(command, root, { failed: true });
    const fixed = worked && lessons.filter((r) => commandMatches(worked, r.scope.commands) && appliesHere(r, root, input, command));
    for (const r of fixed || []) retireRule(root, store, r.id, `\`${worked}\` worked again`, 'ended');
    if (fixed?.length) {
      // Its failure count starts again: if the command breaks later, the lesson can be learned anew.
      const state = loadState(root);
      for (const [k, f] of Object.entries(state.failures)) if (fixed.some((r) => r.id === f.lesson)) delete state.failures[k];
      saveState(root, state);
      save(root, store);
      renderViews(root, store);
      parts.push(`never-say-it-twice: \`${worked}\` works now, so the lesson that stopped it (${fixed.map((r) => r.id).join(', ')}) was retired.`);
    }
  }
  // `npm run dev || true` succeeds whether or not `npm run dev` did: no proof of a fix.
  // A pipe to a filter (`npm run validate | tail`) has tail's exit status: it counts only when its output shows no failure.
  const provenWorked = !/[;|\n]/.test(command) || (!/[;\n]/.test(command) && pipedToFilter(command) && failureKind(input) === 'failed');
  if (failures.length && provenWorked && !/\s(--help|-h|--version)\b/.test(command) && !input.tool_input?.run_in_background) {
    const main = mainCommand(command, root);
    // As typed: `bin/rails` and `python3` read as `rails` and `python` above, the very names that were not found.
    const typed = commandName(String(command).split('&&').at(-1).trim());
    const here = packageDir(root, input.cwd, command);
    // A fix is a real command from the same tool or script family, in the same package, not `cat build.log`.
    // The latest failure it may fix, not an older one.
    // `pnpm --filter web build` after `pnpm build` had no script, `docker build -f docker/Dockerfile .` after no Dockerfile:
    // the same command pointed at the right package or file.
    const SELECTS = /\s(-f|--file|--filter|-F|-w|--workspace|-C|--dir|--project|-p|--manifest-path|--prefix)(\s|=)/;
    const pointed = main && SELECTS.test(command) && [...failures].reverse().find((f) => !f.soft && f.main === main && f.sig && f.sig !== lineHash(command));
    const related = pointed || main && !READ_ONLY.test(main) &&
      [...failures].reverse().find((f) => !f.soft && f.main && (f.main !== main || (f.kind === 'command not found' && typed !== f.main)) && (f.dir || '') === here &&
        (mayFix(f.main, main) || viaRunner(f.main, command) || (f.kind === 'command not found' && (viaWrapper(f.main, command) || scriptRuns(root, f, main) || (typed !== f.main && doesSameJob(f.main, typed))))));
    if (related) {
      const state = loadState(root);
      const f = state.failures[failureKey(root, related.main, related.kind, related.dir)];
      const dir = related.dir || '';
      const worked = related.kind === 'command not found' && typed !== main ? typed : main;
      if (!pointed && confirmedFix(root, related, worked, command)) {
        // The wrapper as it was typed (`./mvnw test`), not its bare name.
        const fix = viaRunner(related.main, command) || (viaWrapper(related.main, command) && String(command).trim().split(/\s+/).slice(0, related.main.split(/\s+/).length).join(' ')) || worked;
        const lesson = keepLesson(root, state, {
          main: related.main, kind: related.kind, dir, fix,
          why: `\`${related.main}\` failed (${related.kind}) and \`${fix}\` did the same job`,
          who: 'the plugin, from a failure and the command that fixed it',
          source: 'a failure and its fix, in one session',
        });
        if (f) { f.fix = fix; if (lesson) f.lesson = lesson.id; }
        saveState(root, state);
        session.failures = failures.filter((x) => x !== related);
        saveSession(input.session_id, session, root);
        if (lesson) {
          parts.push(`never-say-it-twice: \`${fix}\` worked after \`${related.main}\` failed (${related.kind}), so the plugin kept lesson ${lesson.id}: "${lesson.text}". It is in CLAUDE.md, so the next session runs the right command first${lesson.replacedLine ? `, and it replaced the line in ${lesson.replacedLine.file} that said to run \`${related.main}\`` : ''}. Don't record it again. Tell the person in one line; if it is wrong, retire it (${NSIT} retire).`);
          systemMessage = `never-say-it-twice: learned: ${lesson.text}`;
        }
      } else {
        if (f && doesSameJob(related.main, main)) { f.fix = main; saveState(root, state); }
        // Asked twice at most per failure: after that the person's task has moved on.
        related.nudged = (related.nudged || 0) + 1;
        session.failures = related.nudged >= 2 ? failures.filter((x) => x !== related) : failures;
        saveSession(input.session_id, session, root);
        const scope = JSON.stringify({ commands: [related.main], ...(dir && { paths: [`${dir}/**`] }) });
        // `mix do ecto.create, test`: the name alone ("mix do") says nothing, so the line as run.
        const shown = pointed || (main.split(' ').length < 3 && /^\S+ do$/.test(main)) ? String(command).trim().split('\n')[0].slice(0, 120) : main;
        parts.push(`never-say-it-twice: \`${shown}\` worked after \`${related.main}\` failed (${related.kind}). If it did the job \`${related.main}\` was meant for (not a different step such as a build, an install or a look around), record the lesson now, so the next session runs it first:\n${NSIT} add <<'EOF'\n{"kind":"lesson","text":"Run \`${shown}\`, not \`${related.main}\`${dir ? ` (in ${dir})` : ''}","why":"<what went wrong, in your own words; never the raw error>","fix":"${shown}","scope":${scope}}\nEOF\nAdd "replaces_line" if a CLAUDE.md line said to run \`${related.main}\`. If it was a different step, ignore this.`);
      }
    }
  }
  // The latest failure was a test or build run, and this is the same program run another way, and it worked.
  // Not a look at its help, and not the same run on a smaller part (`go test ./pkg/one` after `go test ./...` failed).
  // Not the same line again (the code was fixed), and not a narrower run of one test file.
  const last = failures.at(-1);
  if (last?.soft && provenWorked && !input.tool_input?.run_in_background) {
    const main = mainCommand(command, root);
    const narrower = /\.(test|spec)\.\w+|_test\.\w+|\btest_\w+\.py|::|\s-(t|k|run|grep|-grep|-testNamePattern)\b|\s(--help|-h|--version|-V|help)(\s|$)/.test(command) ||
      (last.paths?.length > 0 && pathArgs(command).some((p) => !last.paths.includes(p)));
    // Only the project's own build and test tools: `git push -u`, `curl --retry` working says nothing about the project.
    const notTheProject = /^(git|gh|curl|wget|ssh|scp|rsync|ls|cat|cd|echo|kill|open|brew|apt|apt-get|sudo|kubectl|helm|psql|mysql|redis-cli|mongosh|aws|gcloud|az|heroku|fly|flyctl|vercel|netlify|ping|nc|dig|nslookup|ps|top|df|du)$/.test(firstWord(main || ''));
    if (main && !notTheProject && firstWord(main) === firstWord(last.main) && lineHash(command) !== last.sig && (packageDir(root, input.cwd, command) || '') === last.dir && !narrower) {
      session.failures = failures.slice(0, -1);
      saveSession(input.session_id, session, root);
      const ran = String(command).trim().split('\n')[0].slice(0, 120);
      parts.push(`never-say-it-twice: \`${ran}\` worked after \`${last.main}\` failed (${last.kind}). If that is how this project runs it (not a narrower run, and not because you changed the code in between), record it so the next session runs it first: nsit add with "kind":"lesson", "text":"Run \`<the working command>\`, not \`${last.main}\`", "why" in your own words, "fix", and "replaces_line" if a CLAUDE.md line says \`${last.main}\`. Otherwise ignore this.`);
    }
  }
  if (GIT_STATE_CHANGE.test(command)) {
    const { ended, newlyStale } = refresh(root);
    if (newlyStale.length) {
      parts.push(`never-say-it-twice: after this, these rules point at something that moved: check them and update them with "replaces" (or retire them):\n${newlyStale.map((r) => `- ${r.id} "${r.text}": ${r.stale}`).join('\n')}`);
    }
    if (ended.length) {
      parts.push(`never-say-it-twice: these rules just ended and were removed from the instructions:\n${ended.map((r) => `- ${r.id} "${r.text}": ${r.endedBecause}`).join('\n')}\nTell the person in one line.`);
      systemMessage = `never-say-it-twice: rule ended: ${ended.map((r) => `"${r.text}"`).join(', ')}`;
    }
  }
  return parts.length ? context('PostToolUse', parts.join('\n\n'), systemMessage ? { systemMessage } : {}) : null;
}

export const handlers = {
  'session-start': sessionStart,
  'user-prompt': userPrompt,
  'pre-tool': preTool,
  'post-tool': postTool,
  'post-tool-failure': postToolFailure,
};
