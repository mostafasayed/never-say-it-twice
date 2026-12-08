// nsit: the never-say-it-twice command. Claude runs it to record and retire project rules;
// the plugin's hooks run `nsit hook <event>`. bin/nsit only loads this file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from './store.mjs';
import * as checks from './checks.mjs';
import * as hooks from './hooks.mjs';

const readStdin = () => {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
};

function parseJson(text, what) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what}: expected JSON on stdin, e.g. nsit add <<'EOF'\n{"text":"…","why":"…"}\nEOF`);
  }
}

// `nsit retire r3 --by-person`: the person, in their own terminal, needs no quote. Only a terminal counts: Claude's shell
// has no terminal on stdout and sets CLAUDECODE, however the flag is spelled.
const BY_PERSON = process.argv.includes('--by-person');
const [cmd, arg] = process.argv.slice(2).filter((a) => a !== '--by-person');
const root = store.projectRoot();

async function main() {
  if (BY_PERSON && (!process.stdout.isTTY || process.env.CLAUDECODE)) throw new Error('--by-person works only when the person types it in their own terminal (not from Claude Code). To lift an enforced rule from a session, quote their words in "said". Nothing was changed');
  switch (cmd) {
    case 'hook': {
      // Fail open: any error here is logged and the session goes on untouched.
      try {
        const parsed = parseJson(readStdin() || '{}', 'hook');
        const input = parsed && typeof parsed === 'object' ? parsed : {};
        const handler = hooks.handlers[arg];
        const hookRoot = store.projectRoot(input.cwd);
        // One writer at a time: sessions side by side in one repo must not lose each other's rules or counts.
        const out = handler ? store.withLock(hookRoot, () => handler(input, hookRoot), { waitMs: 4000 }) : null;
        if (out) process.stdout.write(JSON.stringify(out));
      } catch (err) {
        fs.appendFileSync(path.join(os.tmpdir(), 'nsit-errors.log'), `${new Date().toISOString()} ${arg}: ${err.stack}\n`);
      }
      return;
    }
    case 'add': {
      const input = parseJson(readStdin(), 'add');
      const results = store.withLock(root, () => {
        const s = store.load(root);
        if (s.corrupt) throw new Error(`${s.corrupt} cannot be read (broken JSON or a git conflict). Fix it first, keeping every rule, then add again: nothing was saved, so no rule was lost.`);
        const who = store.whoIsUser(root);
        const { sessions } = store.loadState(root);
        const batch = Array.isArray(input) ? input : [input];
        // Replacing an enforced rule with one that no longer enforces it is lifting it.
        for (const i of batch) if (i && typeof i === 'object') i.byPerson = BY_PERSON;
        // Check the whole batch first, on a copy: one bad rule must not leave half of it done (a line removed, its rule missing).
        const copy = structuredClone(s);
        batch.forEach((i, n) => {
          try { store.addRule(root, copy, i, { who, sessions, dryRun: true }); } catch (err) {
            throw new Error(`${batch.length > 1 ? `rule ${n + 1} of ${batch.length}: ` : ''}${err.message}. Nothing was saved.`);
          }
        });
        const out = batch.map((i) => store.addRule(root, s, i, { who, sessions }));
        store.save(root, s);
        store.renderViews(root, s);
        return out;
      }, { waitMs: 10000, required: true });
      for (const { rule, notes } of results) {
        const where = rule.scope.paths.length && !store.alwaysLoaded(rule) ? `.claude/rules/nsit-${rule.id}-*.md` : store.alwaysLoaded(rule) ? 'CLAUDE.md' : '.claude/nsit/rules.json (brought up at the moment it applies)';
        console.log(`kept ${rule.id}: "${rule.text}" — applies to ${store.describeScope(rule)}${rule.until ? `, ends ${store.describeUntil(rule.until)}` : ''}${rule.enforce ? ', enforced' : ''}. Written to ${where}.`);
        for (const n of notes) console.log(`  ${n}`);
      }
      // A rule that names a script or file that isn't there ("run `pnpm run verify`" with no verify script) is wrong from the start.
      for (const { rule, reason } of checks.staleRules(root, { rules: results.map((x) => x.rule) })) {
        if (reason) console.log(`  CHECK ${rule.id}: ${reason}. Fix the rule now: add it again with "replaces":"${rule.id}".`);
      }
      return;
    }
    case 'retire': {
      const input = BY_PERSON && arg ? { id: arg, reason: 'the person retired it in their own terminal' } : parseJson(readStdin(), 'retire');
      const rule = store.withLock(root, () => {
        const s = store.load(root);
        const said = store.assertLiftable(root, store.active(s).find((x) => x.id === input.id), input.said, { byPerson: BY_PERSON, others: store.active(s) });
        const r = store.retireRule(root, s, input.id, input.reason, 'retired', said);
        store.save(root, s);
        store.renderViews(root, s);
        return r;
      }, { waitMs: 10000, required: true });
      console.log(`retired ${rule.id}: "${rule.text}" (${rule.endedBecause})${rule.liftedBy ? `. LIFTED, quoting the person: "${rule.liftedBy}". Tell them in one line.` : ''}`);
      return;
    }
    case 'list': {
      const s = store.load(root);
      const { usage } = store.loadState(root);
      // `nsit list r4`: that one rule, so reading one rule doesn't mean reading the whole store.
      const live = store.active(s).filter((r) => !arg || r.id === arg);
      if (s.corrupt) console.log(`${s.corrupt} cannot be read: fix the JSON (or the git conflict) first.`);
      else if (!live.length) console.log(arg ? `No active rule ${arg}.` : 'No rules kept yet.');
      for (const r of live) {
        const u = usage[r.id];
        const health = store.alwaysLoaded(r) ? 'always loaded' : u ? `brought up ${u.shown}×, blocked ${u.blocked}×` : 'not brought up yet';
        console.log(`${r.id}  ${r.text}\n     why: ${r.why} · from: ${r.who}, ${r.when}${r.source ? ` (${r.source})` : ''}\n     applies: ${store.describeScope(r)}${r.until ? ` · ends ${store.describeUntil(r.until)}` : ''}${r.enforce ? ' · enforced' : ''}${r.check ? ' · checked' : ''}${r.stale ? ` · possibly stale: ${r.stale}` : ''} · ${health}`);
      }
      const ended = arg ? [] : s.rules.filter((r) => r.status !== 'active').slice(-5);
      if (ended.length) console.log(`\nRecently ended:\n${ended.map((r) => `${r.id}  ${r.text} (${r.status}${r.endedBecause ? `: ${r.endedBecause}` : r.supersededBy ? ` by ${r.supersededBy}` : ''})`).join('\n')}`);
      return;
    }
    case 'check': {
      const { ended, stale, store: current } = store.withLock(root, () => hooks.refresh(root));
      if (current.corrupt) console.log(`broken  ${current.corrupt} cannot be read: fix the JSON (or the git conflict), keeping every rule`);
      const findings = checks.scanInstructions(root);
      const unused = hooks.unusedRules(store.load(root), store.loadState(root));
      for (const r of unused) console.log(`unused  ${r.id} "${r.text}": not brought up in the last ${hooks.UNUSED_AFTER_SESSIONS} sessions`);
      for (const r of ended) console.log(`ended   ${r.id} "${r.text}": ${r.endedBecause}`);
      for (const r of stale) console.log(`stale   ${r.id} "${r.text}": ${r.stale}`);
      for (const f of findings) console.log(`${f.kind.padEnd(8)} ${f.where} "${f.text}": ${f.detail}`);
      if (!ended.length && !stale.length && !findings.length && !unused.length) console.log('All instructions look current.');
      return;
    }
    case 'verify': {
      // Rules backed by a check, run over the code: like a lint rule, exits 1 when the code breaks one.
      const loaded = store.load(root);
      if (loaded.corrupt) {
        console.log(`${loaded.corrupt} cannot be read, so no rule was checked: fix the JSON (or the git conflict) first.`);
        process.exitCode = 2;
        return;
      }
      // A rule whose end condition has come is over, even before the next session retires it.
      const checked = store.active(loaded).filter((r) => r.check && !checks.untilMet(root, r.until));
      const listed = checked.length ? store.git(['ls-files', '--cached', '--others', '--exclude-standard'], root) : '';
      if (listed === null) {
        console.log('Could not list the project files (git ls-files failed, or this is not a git repository), so nothing was checked.');
        process.exitCode = 2;
        return;
      }
      const files = listed.split('\n').filter(Boolean);
      let broken = 0;
      const skipped = new Set();
      for (const r of checked) {
        const inScope = (x) => !x.startsWith('.claude/') && !['CLAUDE.md', 'AGENTS.md'].includes(path.basename(x)) &&
          (!r.check.paths.length || checks.pathMatches(x, r.check.paths)) && !(r.check.exclude && checks.pathMatches(x, r.check.exclude));
        for (const f of files.filter(inScope)) {
          let text = '';
          try {
            const full = path.join(root, f);
            if (fs.statSync(full).size > 50_000_000) { skipped.add(f); continue; } // too big to read: said, not passed
            text = fs.readFileSync(full, 'utf8');
          } catch { continue; }
          // On the whole file, so a forbidden text over several lines is found too; the line is where it starts.
          for (const t of store.forbidden(r)) {
            let line = 1;
            let nextNewline = text.indexOf('\n'); // newlines are passed once, as the matches move forward
            for (let at = text.indexOf(t); at >= 0; at = text.indexOf(t, at + t.length)) {
              while (nextNewline >= 0 && nextNewline < at) { line++; nextNewline = text.indexOf('\n', nextNewline + 1); }
              broken++;
              console.log(`${f}:${line}  breaks ${r.id} "${r.text}" (contains \`${t}\`)`);
            }
          }
        }
      }
      console.log(checked.length ? (broken ? `${broken} place${broken > 1 ? 's' : ''} break a checked rule.` : `All ${checked.length} checked rule${checked.length > 1 ? 's' : ''} pass.`) : 'No rule has a check yet.');
      if (skipped.size) console.log(`Not checked (over 50 MB): ${[...skipped].join(', ')}.`);
      process.exitCode = broken ? 1 : skipped.size ? 2 : 0;
      return;
    }
    case 'replay': {
      // nsit replay <id> "<task>" [--model <m>] [--retire]: run the task with and without the rule (calls the claude CLI).
      const args = process.argv.slice(3);
      const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, name === '--retire' ? 1 : 2).slice(1)[0] ?? true : undefined; };
      const model = flag('--model');
      const retire = flag('--retire');
      const [id, task] = args;
      if (!id || !task) throw new Error('usage: nsit replay <rule id> "<the task to try>" [--model <model>] [--retire]');
      const s = store.load(root);
      const rule = store.active(s).find((r) => r.id === id);
      if (!rule) throw new Error(`no active rule ${id}`);
      console.log(`Replaying "${task}" without and with ${id} ("${rule.text}"). Two claude runs, a few minutes...`);
      const { replay } = await import('./replay.mjs');
      const result = replay(root, rule, task, { model });
      for (const side of ['without', 'with']) {
        const r = result[side];
        console.log(`\n${side} the rule${r.broke === null ? '' : r.broke ? ': BROKE IT' : ': kept it'}`);
        for (const c of r.run.commands) console.log(`  tried: ${store.redact(c, root)}`);
        for (const e of r.run.edits) console.log(`  edited: ${e.file}`);
        if (!r.run.commands.length && !r.run.edits.length) console.log('  (no commands or edits)');
      }
      console.log(`\nVerdict: ${result.verdict}.`);
      // The runs took minutes: save against the store as it is now, not as it was before them.
      // Not every .env file was read (a huge tree): the task could hold a password redaction misses.
      const taskText = store.envScanIncomplete(root) ? 'not kept: too many folders to check it for secrets' : store.redact(task, root);
      store.withLock(root, () => {
        const now = store.load(root);
        const kept = store.active(now).find((r) => r.id === id);
        if (!kept) return;
        kept.replays = [...(kept.replays || []), { date: store.today(), task: taskText, changed: result.changed }];
        store.appendHistory(root, { action: 'replayed', id, task: taskText, changed: result.changed, verdict: result.verdict });
        if (retire && result.changed === false) { // never on an inconclusive replay
          store.retireRule(root, now, id, `replay showed no difference for "${taskText}"`);
          console.log(`Retired ${id}: it made no difference.`);
        }
        store.save(root, now);
        store.renderViews(root, now);
      }, { waitMs: 10000, required: true });
      return;
    }
    default:
      console.log('usage: nsit add|retire|list|check|verify|replay   (add and retire read JSON on stdin)');
      process.exitCode = cmd ? 2 : 0;
  }
}

main().catch((err) => {
  console.error(`nsit: ${err.message}`);
  process.exitCode = 1;
});
