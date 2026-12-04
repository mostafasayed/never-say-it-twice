// Hook handlers. Each takes Claude Code's hook input and returns the JSON to print (or null).
// Everything fails open: a bug here must never stop the person's session.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  load, save, renderViews, retireRule, addRule, active, loadState, saveState, redact, isProjectWide, renderRule, forbidden,
} from './store.mjs';
import {
  untilMet, scanInstructions, staleRules, commandMatches, commandSegments, pathMatches, writtenProhibitions,
} from './checks.mjs';

// A scoped rule that hasn't come up in this many sessions is offered for retirement.
export const UNUSED_AFTER_SESSIONS = 20;

const NSIT = process.env.CLAUDE_PLUGIN_ROOT ? path.join(process.env.CLAUDE_PLUGIN_ROOT, 'bin', 'nsit') : 'nsit';

// ---------- per-session scratch state (not kept between sessions) ----------

function sessionFile(id) {
  return path.join(os.tmpdir(), 'nsit-sessions', `${String(id || 'none').replace(/[^\w-]/g, '')}.json`);
}
function loadSession(id) {
  try { return JSON.parse(fs.readFileSync(sessionFile(id), 'utf8')); } catch { return { shown: [], failures: [] }; }
}
function saveSession(id, s) {
  fs.mkdirSync(path.dirname(sessionFile(id)), { recursive: true });
  fs.writeFileSync(sessionFile(id), JSON.stringify(s));
}

// Rule health: when each rule was last brought up or blocked something.
function markUsed(state, rules, kind) {
  for (const r of rules) {
    const u = (state.usage[r.id] ||= { shown: 0, blocked: 0 });
    u[kind] += 1;
    u.lastSession = state.sessions;
  }
}

export function unusedRules(store, state) {
  return active(store).filter((r) => !isProjectWide(r) &&
    state.sessions - (state.usage[r.id]?.lastSession ?? r.createdSession ?? 0) >= UNUSED_AFTER_SESSIONS);
}

const context = (event, text, extra = {}) => ({
  ...extra,
  hookSpecificOutput: { hookEventName: event, additionalContext: text },
});

// ---------- end conditions and staleness, shared by SessionStart and after git commands ----------

export function refresh(root) {
  const store = load(root);
  const ended = [];
  for (const rule of active(store)) {
    const why = untilMet(root, rule.until);
    if (why) ended.push(retireRule(root, store, rule.id, `its end condition was met: ${why}`, 'ended'));
  }
  const staleChanges = staleRules(root, store);
  for (const { rule, reason } of staleChanges) {
    if (reason) rule.stale = reason; else delete rule.stale;
  }
  if (ended.length || staleChanges.length) save(root, store);
  if (store.rules.length) renderViews(root, store);
  return { store, ended, stale: active(store).filter((r) => r.stale) };
}

const PROTOCOL = () => `# Project memory (never-say-it-twice plugin)
Project rules kept by this plugin are in CLAUDE.md (between the never-say-it-twice markers) and in .claude/rules/nsit-*.md; the store is .claude/nsit/rules.json.

Record a rule the moment the person says something that should outlast this task: a decision or agreement, a convention, a correction ("no, use X"), a temporary rule ("leave X alone until Y"), or the reason behind a habit. Also record a lesson when something fails and you find how the project really works. Don't record one-off task details, guesses, or secrets.

Record it with one Bash call (it needs no permission), then tell the person in one line what you kept:
${NSIT} add <<'EOF'
{"text":"Use pnpm, not npm","why":"the repo has pnpm-lock.yaml and npm install breaks it","source":"the person, while fixing the CI build"}
EOF
Optional fields:
- "scope": leave out for the whole project. {"paths":["src/legacy/**"]} for a folder or files; {"commands":["prisma migrate"]} for one command; {"keywords":["release"]} for a kind of task. Keep a rule where it belongs.
- "until": when it ends by itself: "branch-merged:<branch>" (check git branch -a for the real name), "tag:<tag>", "version:<x.y.z>", "date:<YYYY-MM-DD>", "file-exists:<path>", "file-missing:<path>".
- "enforce": {"commands":["npm install"]} or {"paths":["src/generated/"]} for a never/don't rule that must be blocked, not just remembered.
- "kind": "lesson" for something learned from a failure. "why" then holds the error.
- "replaces": "<id>" to update a rule (ids: ${NSIT} list). "replaces_line": the exact text of a hand-written CLAUDE.md line that is outdated or contradicted: it gets removed. Never leave two lines that disagree; never add a duplicate.
- "check": {"forbid":["from 'moment'","from \\"moment\\"","require('moment')","require(\\"moment\\")"],"paths":["src/**"]} backs a rule with a check: edits that add any of those texts to matching files are blocked, and \`nsit verify\` lists where the code already breaks it. Add one when a rule can be checked by plain text, and list every way the forbidden thing can be written (import and require, both quote styles).
- "who": leave out when the person said it (their git name is used). Set "Claude" when you worked it out yourself (e.g. checked against the code), or a name when someone else said it.
End a rule early: ${NSIT} retire <<'EOF'
{"id":"r3","reason":"the person said it no longer applies"}
EOF`;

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
  if (ended.length) {
    lines.push(`\nRules that ended since last time (already removed from the instructions):\n${ended.map((r) => `- ${r.id} "${r.text}": ${r.endedBecause}`).join('\n')}\nTell the person briefly.`);
    notes.push(`${ended.length} rule${ended.length > 1 ? 's' : ''} ended (${ended.map((r) => r.id).join(', ')})`);
  }
  if (stale.length) {
    lines.push(`\nRules that look stale because the code moved: check them and update them with "replaces" (or retire them), then tell the person in one line:\n${stale.map((r) => `- ${r.id} "${r.text}": ${r.stale}`).join('\n')}`);
  }
  if (findings.length) {
    const label = { stale: 'stale', misplaced: 'in the wrong place', duplicate: 'duplicate', long: 'too long' };
    lines.push(`\nHand-written instructions that need cleaning. Check each against the code; if it is wrong, fix it in this session without waiting to be asked: record the corrected rule with nsit add and "replaces_line" (the old line is removed), or edit the line in place for a move; shorten a file that is too long the way its note says. Never add a second line next to it. Then tell the person in one line what you changed:\n${findings.slice(0, 12).map((f) => `- ${f.where} (${label[f.kind]}): "${f.text}": ${f.detail}`).join('\n')}`);
    notes.push(`${findings.length} instruction${findings.length > 1 ? 's' : ''} to clean`);
  }
  if (unused.length) {
    lines.push(`\nRules that have not come up in the last ${UNUSED_AFTER_SESSIONS} sessions. Ask the person whether they still matter; retire the ones that don't:\n${unused.map((r) => `- ${r.id} "${r.text}" (applies to ${r.scope.paths.concat(r.scope.commands, r.scope.keywords).join(', ')})`).join('\n')}`);
    notes.push(`${unused.length} unused rule${unused.length > 1 ? 's' : ''}`);
  }
  const count = active(store).length;
  return context('SessionStart', lines.join('\n'), {
    systemMessage: `never-say-it-twice: ${count} rule${count === 1 ? '' : 's'} kept${notes.length ? `; ${notes.join('; ')}` : ''}`,
  });
}

// ---------- the person's prompt ----------

const DECISION = /\b(always|never|from now on|going forward|in (the )?future|we (agreed|decided)|agreed|decided|decision|until|leave .{1,60}? alone|don'?t|do not|stop (using|doing)|instead of|prefer|must|should|rule|remember|convention|because|the reason)\b/i;
const CORRECTION = /^\s*(no[,.! ]|nope|wrong|actually|that's not|thats not)/i;
const REPEATED = /\b(i told you|i already (said|told)|i said (that )?before|how many times|said it before|(you )?keep (doing|running|breaking|using)|for the (second|third|last) time|(did|doing) it again)\b/i;

// The distinctive words in a rule's paths: `src/pages/checkout/**` -> checkout.
const GENERIC_PATH_WORDS = new Set(['src', 'lib', 'app', 'apps', 'pages', 'page', 'components', 'component', 'packages', 'index', 'test', 'tests', 'spec', 'utils', 'util', 'common', 'shared', 'core', 'main', 'js', 'ts', 'tsx', 'jsx', 'md', 'json', 'web', 'api', 'docs', 'public', 'assets', 'styles', 'server', 'client']);
function pathWords(paths) {
  return [...new Set(paths.flatMap((p) => p.toLowerCase().split(/[^a-z0-9]+/)).filter((w) => w.length > 3 && !GENERIC_PATH_WORDS.has(w)))];
}

export function userPrompt(input, root) {
  const prompt = String(input.prompt || '');
  const parts = [];
  if (REPEATED.test(prompt)) {
    parts.push('never-say-it-twice: the person says they have told you this before. Follow it now. Record it with nsit add (or update the existing rule with "replaces"), and if it is a don\'t/never rule add "enforce" with the command or path, so breaking it is blocked next time instead of reminded.');
  } else if (DECISION.test(prompt) || CORRECTION.test(prompt)) {
    parts.push('never-say-it-twice: this message may hold a decision, rule, correction or reason that should outlast this task. If it does, record it now with nsit add (why, source, and scope/until when they fit). If it is only about this one task, ignore this note.');
  }
  // Rules meant for a kind of task, or for a folder the task names: bring them up only then.
  const session = loadSession(input.session_id);
  const lower = prompt.toLowerCase();
  const promptWords = new Set(lower.split(/[^a-z0-9_-]+/).filter(Boolean));
  const due = active(load(root)).filter((r) => !session.shown.includes(r.id) && (
    r.scope.keywords.some((k) => new RegExp(`\\b${k.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(lower)) ||
    pathWords(r.scope.paths).some((w) => promptWords.has(w) || promptWords.has(`${w}s`) || promptWords.has(w.replace(/s$/, '')))));
  if (due.length) {
    const state = loadState(root);
    markUsed(state, due, 'shown');
    saveState(root, state);
    parts.push(`never-say-it-twice: rules for this kind of task:\n${due.map((r) => `- ${renderRule(r)}`).join('\n')}`);
    session.shown.push(...due.map((r) => r.id));
    saveSession(input.session_id, session);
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
  if (!/^[\w./ -]+$/.test(program) || program.split('/').includes('..')) return false;
  const ours = process.env.CLAUDE_PLUGIN_ROOT && program === path.join(process.env.CLAUDE_PLUGIN_ROOT, 'bin', 'nsit');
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

function relativePath(root, file) {
  if (!file) return null;
  const rel = path.relative(root, path.resolve(root, file)).split(path.sep).join('/');
  return rel.startsWith('..') ? null : rel;
}

export function preTool(input, root) {
  const tool = input.tool_name;
  const ti = input.tool_input || {};
  const command = tool === 'Bash' ? String(ti.command || '') : null;
  if (command !== null && isOwnCommand(command)) {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'never-say-it-twice records a rule' } };
  }
  const file = relativePath(root, ti.file_path || ti.notebook_path);
  if (command === null && !file) return null;

  const store = load(root);
  const rules = active(store);
  const state = loadState(root);
  const bump = (key) => { state.violations[key] = (state.violations[key] || 0) + 1; saveState(root, state); return state.violations[key]; };

  // 1. Rules recorded with "enforce": blocked every time.
  for (const r of rules.filter((x) => x.enforce)) {
    const hit = command !== null ? commandMatches(command, r.enforce.commands) : (pathMatches(file, r.enforce.paths) ? file : null);
    if (!hit) continue;
    bump(r.id);
    markUsed(state, [r], 'blocked');
    saveState(root, state);
    return deny(`Blocked by never-say-it-twice: this breaks the project rule "${r.text}" (${r.id}). Why: ${r.why}. From: ${r.who}, ${r.when}. Follow the rule instead${r.until ? `; it ends ${r.until.type === 'date' ? 'on' : 'when'} ${r.until.value}` : ''}. If the person explicitly wants an exception, ask them to retire the rule (${NSIT} retire).`);
  }

  // 1b. Rules backed by a check: an edit that adds the forbidden text is blocked.
  const newText = String(ti.content ?? ti.new_string ?? (ti.edits || []).map((e) => e.new_string).join('\n') ?? '');
  const oldText = () => String(ti.old_string ?? (ti.edits ? ti.edits.map((e) => e.old_string).join('\n') : readOr(path.join(root, file))));
  const count = (text, needle) => text.split(needle).length - 1;
  if (file && newText) {
    for (const r of rules.filter((x) => x.check)) {
      if (file.startsWith('.claude/') || path.basename(file) === 'CLAUDE.md') continue; // instructions may name the forbidden text
      if (r.check.paths.length && !pathMatches(file, r.check.paths)) continue;
      const added = forbidden(r).find((t) => count(newText, t) > count(oldText(), t)); // only edits that add it
      if (!added) continue;
      markUsed(state, [r], 'blocked');
      saveState(root, state);
      return deny(`Blocked by never-say-it-twice: this edit adds \`${added}\` to ${file}, which the project rule "${r.text}" (${r.id}) forbids. Why: ${r.why}. Write it the way the rule says.`);
    }
  }

  // 1c. A command the plugin saw fail in several sessions: stop the first try in a session and say what works.
  // (Lessons Claude wrote, like "migrate before seeding", are brought up in step 3 instead: they may be followed correctly.)
  const session = loadSession(input.session_id);
  if (command !== null) {
    const lesson = rules.find((r) => r.autoLearned && r.scope.commands.length && commandMatches(command, r.scope.commands) &&
      !(session.lessonsShown || []).includes(r.id));
    if (lesson) {
      session.lessonsShown = [...(session.lessonsShown || []), lesson.id];
      session.shown = [...new Set([...session.shown, lesson.id])];
      saveSession(input.session_id, session);
      markUsed(state, [lesson], 'blocked');
      saveState(root, state);
      return deny(`Stopped by never-say-it-twice before it fails again: lesson ${lesson.id} says "${lesson.text}". Why: ${lesson.why}. Do it the way the lesson says. If you have reason to think the command works now, run it again: it won't be stopped a second time this session.`);
    }
  }

  // 2. Written "never/don't" rules in the instructions: blocked. Conditional ones ("not without the tests")
  // can be followed correctly, so they are only reminded, once per session.
  for (const p of writtenProhibitions(root)) {
    const hit = p.kind === 'command'
      ? (command !== null && commandMatches(command, [p.pattern]))
      : (file && pathMatches(file, [p.pattern]));
    if (!hit) continue;
    if (p.conditional) {
      const reminded = session.reminded || [];
      if (reminded.includes(p.key)) continue;
      session.reminded = [...reminded, p.key];
      saveSession(input.session_id, session);
      return context('PreToolUse', `never-say-it-twice: careful, ${p.where} says: "${p.line}". Make sure this follows it; if it doesn't, stop and do it the way the rule says.`);
    }
    const broken = bump(p.key);
    return deny(`Blocked by never-say-it-twice: this breaks a written rule in ${p.where}: "${p.line}"${broken > 1 ? ` (it has been tried ${broken - 1} time${broken > 2 ? 's' : ''} before)` : ''}. Follow the rule instead. If the person explicitly asks for an exception, they can change the rule.`);
  }

  // 3. Rules scoped to this file or command: bring them up now, once per session.
  const due = rules.filter((r) => !session.shown.includes(r.id) && !isProjectWide(r) && (
    (file && r.scope.paths.length && pathMatches(file, r.scope.paths)) ||
    (command !== null && r.scope.commands.length && commandMatches(command, r.scope.commands))));
  if (due.length) {
    session.shown.push(...due.map((r) => r.id));
    saveSession(input.session_id, session);
    markUsed(state, due, 'shown');
    saveState(root, state);
    return context('PreToolUse', `never-say-it-twice: rules for ${file ? `\`${file}\`` : 'this command'}:\n${due.map((r) => `- ${renderRule(r)}`).join('\n')}`);
  }
  return null;
}

// ---------- after a Bash command ----------

const GIT_STATE_CHANGE = /\b(git\s+(merge|pull|tag|checkout|switch|rebase|branch\s+-[dD]|reset|cherry-pick|push)|(npm|pnpm|yarn)\s+version|gh\s+pr\s+merge)\b/;

function errorSignature(input, root) {
  const raw = input.error ?? input.tool_response?.stderr ?? input.tool_response ?? '';
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  const line = text.split('\n').map((l) => l.trim()).find((l) => /error|not found|cannot|can't|unknown|failed|missing|denied|invalid|no such/i.test(l)) ||
    text.split('\n').map((l) => l.trim()).find(Boolean) || 'it failed';
  return redact(line, root).slice(0, 200);
}

// The command that matters in a shell line: `cd web && npm test | tail` -> `npm test`.
const READ_ONLY = /^(cd|echo|tail|head|grep|cat|less|ls|true|set|export|wc|sort|pwd|which|find)\b/;

// The command that matters in a chain, secrets removed before it is cut short (a cut can split a token).
export function mainCommand(command, root) {
  const segs = commandSegments(command);
  const real = segs.filter((s) => !READ_ONLY.test(s));
  return redact(real[0] || segs[0] || '', root).slice(0, 120);
}

const failureKey = (main, error) => `${main}|${error.slice(0, 80)}`;

// The same command failing in separate sessions becomes a lesson without anyone asking.
function learnFromRepeatedFailure(root, state, main, error) {
  const f = state.failures[failureKey(main, error)];
  if (!f || f.lesson || f.sessions.length < 2) return null;
  const store = load(root);
  const covered = active(store).some((r) => (r.scope.commands.length && commandMatches(main, r.scope.commands)) ||
    (r.enforce && commandMatches(main, r.enforce.commands)) || r.text.includes(main));
  if (covered) { f.lesson = 'covered'; return null; }
  const { rule } = addRule(root, store, {
    kind: 'lesson',
    text: f.fix ? `Use \`${f.fix}\` instead of \`${main}\`` : `\`${main}\` fails in this project: don't run it as is`,
    why: `\`${main}\` failed in ${f.sessions.length} separate sessions with: ${f.error}`,
    who: 'Claude, learned from repeated failures (recorded by the plugin)',
    source: `the never-say-it-twice plugin saw the same failure in ${f.sessions.length} sessions`,
    scope: { commands: [main] },
  }, { sessions: state.sessions });
  rule.autoLearned = true;
  save(root, store);
  renderViews(root, store);
  f.lesson = rule.id;
  return rule;
}

const firstWord = (c) => String(c).trim().split(/\s+/).slice(0, 1).join(' ');
const scriptName = (c) => (String(c).match(/\b(?:run\s+)?([\w:-]+)\s*$/) || [])[1];

export function postToolFailure(input, root) {
  if (input.tool_name !== 'Bash') return null;
  const command = String(input.tool_input?.command || '');
  if (!command || isOwnCommand(command)) return null;
  const session = loadSession(input.session_id);
  const error = errorSignature(input, root);
  const main = mainCommand(command, root);
  session.failures = [...(session.failures || []).slice(-4), { command: redact(command, root).slice(0, 300), main, error }];
  saveSession(input.session_id, session);
  const state = loadState(root);
  const f = (state.failures[failureKey(main, error)] ||= { command: main, error, sessions: [] });
  if (!f.sessions.includes(input.session_id)) f.sessions = [...f.sessions, input.session_id].slice(-5);
  const lesson = learnFromRepeatedFailure(root, state, main, error);
  saveState(root, state);
  if (lesson) {
    return context('PostToolUseFailure', `never-say-it-twice: \`${main}\` has now failed the same way in ${f.sessions.length} sessions, so the plugin kept a lesson (${lesson.id}): "${lesson.text}". Tell the person in one line. If you find the command that works, update it: nsit add with "replaces":"${lesson.id}".`, { systemMessage: `never-say-it-twice: learned from a repeated failure: ${lesson.text}` });
  }
  return context('PostToolUseFailure', `never-say-it-twice: \`${command.slice(0, 120)}\` failed (${error}). Once you find what works in this project, record it as a lesson (nsit add with "kind":"lesson", "why": the error, and "replaces_line" if a CLAUDE.md line told you to do the failing thing), so the next session doesn't fail the same way. Add "enforce" only if the failing command must never be used here.`);
}

export function postTool(input, root) {
  if (input.tool_name !== 'Bash') return null;
  const command = String(input.tool_input?.command || '');
  if (!command || isOwnCommand(command)) return null;
  const parts = [];
  let systemMessage;
  const session = loadSession(input.session_id);
  const failures = session.failures || [];
  if (failures.length) {
    const main = mainCommand(command, root);
    // A fix is a real command from the same tool or script family, not `cat build.log`.
    const related = !READ_ONLY.test(main) && failures.find((f) => firstWord(f.main || f.command) === firstWord(main) || scriptName(f.command) === scriptName(command));
    if (related) {
      const state = loadState(root);
      const f = related.main && state.failures[failureKey(related.main, related.error)];
      if (f && main !== related.main) { f.fix = main; saveState(root, state); }
      parts.push(`never-say-it-twice: \`${command.slice(0, 120)}\` worked after \`${related.command.slice(0, 120)}\` failed (${related.error}). If this is how the project really works, record the lesson now (nsit add, "kind":"lesson", "why": the error; "replaces_line" if an instruction said otherwise).`);
      session.failures = failures.filter((f) => f !== related);
      saveSession(input.session_id, session);
    }
  }
  if (GIT_STATE_CHANGE.test(command)) {
    const { ended } = refresh(root);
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
