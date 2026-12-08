// Reading a Bash line the way the shell runs it: each simple command, the folder it runs in, its words with quotes
// removed, its redirections and its heredoc. Rules are checked against these, not against the raw text, so a ban
// can't be got round by spelling (`bash -lc "npm install"`, `cd web` on one line and `npm install` on the next,
// `cat <<'EOF' > src/generated/a.ts`). No shell is run: this only reads.

import path from 'node:path';

const posix = path.posix;

// Heredoc bodies are cut out and kept; the line keeps a marker where `<<EOF` was, so a redirect after it still counts.
function cutHeredocs(command) {
  const bodies = [];
  const lines = String(command).split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const pending = [];
    out.push(lines[i].replace(/(?<!<)<<(-?)\s*(['"]?)([\w.-]+)\2/g, (m, dash, q, tag) => {
      pending.push({ tag, dash });
      return ` \u0002${bodies.length + pending.length - 1}\u0002 `;
    }));
    for (const p of pending) {
      const body = [];
      for (i++; i < lines.length && (p.dash ? lines[i].replace(/^\t+/, '') : lines[i]).trim() !== p.tag; i++) body.push(lines[i]);
      bodies.push(body.join('\n'));
    }
  }
  return { text: out.join('\n'), bodies };
}

// Words, operators and redirections. A word remembers whether any of it was quoted.
function tokenize(text) {
  const toks = [];
  let w = null;
  const word = () => (w ||= { v: '', q: false });
  const end = () => { if (w) toks.push(w); w = null; };
  for (let i = 0; i < text.length;) {
    const c = text[i];
    const rest = text.slice(i);
    if (c === '\\') {
      if (text[i + 1] === '\n') { i += 2; continue; }
      word().v += text[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (c === "'") {
      const j = text.indexOf("'", i + 1);
      const stop = j < 0 ? text.length : j;
      if (!word().q) w.lead = w.v;
      w.v += text.slice(i + 1, stop);
      w.q = true;
      w.single = true; // no $VAR inside single quotes
      i = stop + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let s = '';
      for (; j < text.length && text[j] !== '"'; j++) {
        if (text[j] === '\\' && /["\\$`]/.test(text[j + 1] || '')) s += text[++j];
        else s += text[j];
      }
      if (!word().q) w.lead = w.v;
      w.v += s;
      w.q = true;
      i = j + 1;
      continue;
    }
    if ((rest.startsWith('$(') && !rest.startsWith('$((')) || ((c === '<' || c === '>') && text[i + 1] === '(')) {
      let depth = 1;
      let j = i + 2;
      for (; j < text.length && depth; j++) { if (text[j] === '(') depth++; else if (text[j] === ')') depth--; }
      end();
      toks.push({ op: c === '$' ? 'sub' : 'psub', body: text.slice(i + 2, j - 1) });
      i = j;
      continue;
    }
    if (c === '`') {
      const j = text.indexOf('`', i + 1);
      const stop = j < 0 ? text.length : j;
      end();
      toks.push({ op: 'sub', body: text.slice(i + 1, stop) });
      i = stop + 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { end(); i++; continue; }
    const redir = rest.match(/^(&>>|&>|>>|>\||>&|>|<<<|<&|<>|<)/);
    if (redir && !(c === '&' && !rest.startsWith('&>'))) {
      if (w && /^\d+$/.test(w.v) && !w.q) w = null; // `2>` names a stream, not a word
      end();
      toks.push({ op: 'redir', r: redir[1] });
      i += redir[1].length;
      continue;
    }
    const op = rest.match(/^(\n|&&|\|\||;;|;|\|&|\||&|\(|\))/);
    if (op) { end(); toks.push({ op: op[1] }); i += op[1].length; continue; }
    word().v += c;
    i++;
  }
  end();
  return toks;
}

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'esac', 'time']);
// Programs that run the rest of the line as another command, and how many words their options take.
const WRAPPER_VALUE_FLAGS = {
  sudo: /^-[ugCDhprtU]$/, doas: /^-[uC]$/, env: /^-[uS]$|^--unset$/, nice: /^-n$/, ionice: /^-[cnp]$/, chrt: /^-p$/,
  timeout: /^-[sk]$|^--(signal|kill-after)$/, stdbuf: /^-[ioe]$/, watch: /^-[ndgq]$|^--(interval|differences)$/,
  xargs: /^-[IJLnPsdEa]$/, flock: /^-[wE]$/, taskset: /^-[c]$/, caffeinate: /^-[tw]$/, setsid: /^$/, nohup: /^$/,
  parallel: /^-[jSI]$|^--(jobs|sshlogin)$/, command: /^$/, exec: /^-a$/, builtin: /^$/, chronic: /^$/, unbuffer: /^$/, corepack: /^$/, time: /^$/, script: /^-[c]$/,
};
const SHELLS = /^(?:ba|z|da|k|fi|c|tc)?sh$/;

// The paths a command prints, for `xargs` and `$(…)`: `find src -name '*.ts'` -> `src/**/*.ts`, `ls a b` -> a b.
// Nothing for a command whose output can't be told from its words (`cat list.txt`).
function listed(unit) {
  const w = unit?.words || [];
  const args = (from) => w.slice(from).filter((x) => !x.startsWith('-'));
  if (w[0] === 'find') {
    const at = (names) => { const i = w.findIndex((x) => names.includes(x)); return i > 0 ? w[i + 1] : null; };
    const start = (w[1] && !w[1].startsWith('-') ? w[1] : '.').replace(/\/$/, '');
    const where = at(['-path', '-wholename', '-ipath']);
    const name = at(['-name', '-iname']);
    return [where || `${start}/**${name ? `/${name}` : ''}`];
  }
  if (/^(ls|echo|printf)$/.test(w[0])) return args(1);
  // A folder lists what is under it: `git ls-files src`, `rg -l foo src`, `grep -rl foo src`, `rg --files src`.
  const under = (ps) => ps.flatMap((p) => (p === '.' ? ['**'] : [p, `${p.replace(/\/$/, '')}/**`]));
  if (w[0] === 'git' && w[1] === 'ls-files') return args(2).length ? under(args(2)) : ['**'];
  if (/^(rg|grep|ag|ack)$/.test(w[0]) && w.includes('--files')) return under(args(1).length ? args(1) : ['.']);
  if (/^(rg|grep|ag|ack)$/.test(w[0]) && w.some((x) => /^-[a-zA-Z]*l[a-zA-Z]*$|^--files-with-matches$/.test(x))) return under(args(1).slice(1).length ? args(1).slice(1) : ['.']);
  return [];
}

// Each simple command the line runs, in order: { words, text, cwd, redirs, heredoc, prefix }.
// `cwd` is relative to where the line starts ('' there), or absolute after `cd /abs`; null once it can't be told.
export function shellUnits(command, start = { cwd: '', vars: {} }, depth = 0) {
  if (depth > 5) return [];
  const { text, bodies } = cutHeredocs(command);
  // Paths git prints, as they are from the repo top: `$(git rev-parse --git-dir)/nsit` is `.git/nsit`.
  const toks = tokenize(text.replace(/\$\(\s*git\s+rev-parse\s+--(?:absolute-)?git(?:-common)?-dir\s*\)|`\s*git\s+rev-parse\s+--(?:absolute-)?git(?:-common)?-dir\s*`/g, '.git')
    .replace(/\$\(\s*git\s+rev-parse\s+--show-toplevel\s*\)|`\s*git\s+rev-parse\s+--show-toplevel\s*`/g, '.'));
  const units = [];
  let cwd = start.cwd;
  const vars = { ...start.vars };
  const aliases = { ...(start.aliases || {}) };
  const subshells = [];
  const dirStack = [];
  let words = [];
  let redirs = [];
  let heredoc = null;
  let herestring = null;
  let piped = null; // the unit whose output this one reads
  const expand = (v) => v.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (m, name) => (name === 'PWD' ? '.' : vars[name] ?? m));
  const nested = (body) => units.push(...shellUnits(body, { cwd, vars, aliases }, depth + 1));

  const finish = (sep) => {
    // `src/{gen,tmp}` is `src/gen src/tmp` (one level, unquoted).
    const ws = words.map((w) => ({ ...w, v: w.q && w.single ? w.v : expand(w.v) }))
      .flatMap((w) => { const b = !w.q && w.v.match(/^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/); return b ? b[2].split(',').map((x) => ({ ...w, v: b[1] + x + b[3] })) : [w]; });
    // `c="npm install"; $c`: an unquoted variable is split into words again, so the command is `npm install`.
    const split = ws[0] && !ws[0].q && ws[0].v !== words[0].v && /\s/.test(ws[0].v);
    let unit = split ? (nested(ws.map((w) => w.v).join(' ')), null) : runUnit(ws, { redirs, heredoc, herestring, piped });
    // `exec 3> f`, `: > f`: no command left, but the redirect still writes.
    if (!unit && redirs.some((r) => /^(>|>>|>\||&>|&>>|<>)$/.test(r.op))) unit = { words: [], text: '', cwd, redirs, heredoc: null, herestring: null, prefix: null };
    words = []; redirs = []; heredoc = null; herestring = null;
    if (unit) units.push(unit);
    piped = sep === '|' || sep === '|&' ? unit : null;
  };

  // One simple command: assignments, `cd`, wrappers and shells are worked out here.
  const runUnit = (ws, io) => {
    // `export DIR=src/gen`, `declare -x X=…`, `local X=…`: they set variables like a bare assignment.
    if (/^(export|declare|typeset|local|readonly)$/.test(ws[0]?.v) && ws.length > 1) {
      for (const w of ws.slice(1)) { const m = w.v.match(/^([A-Za-z_]\w*)=(.*)$/); if (m) vars[m[1]] = m[2]; }
      return null;
    }
    // `alias ni="npm install"`: later `ni` runs that.
    if (ws[0]?.v === 'alias') {
      for (const w of ws.slice(1)) { const m = w.v.match(/^([\w.-]+)=(.*)$/); if (m) aliases[m[1]] = m[2]; }
      return null;
    }
    // `for f in src/gen/*.ts; do …`: the loop variable stands for what it walks over (a glob is matched later).
    if (ws[0]?.v === 'for' && ws[2]?.v === 'in' && ws[3]) { vars[ws[1].v] = ws[3].v; return null; }
    // `function f { npm i; }`: the body runs (when f is called); `trap "npm i" EXIT` runs its command.
    if (ws[0]?.v === 'function') { const at = ws.findIndex((w) => w.v === '{'); return at > 0 ? runUnit(ws.slice(at + 1), io) : null; }
    if (ws[0]?.v === 'trap' && ws[1]) { nested(ws[1].v); return null; }
    if (ws[0] && !ws[0].q && aliases[ws[0].v] !== undefined) { nested([aliases[ws[0].v], ...ws.slice(1).map((w) => w.v)].join(' ')); return null; }
    // `F=src/x`, `c="npm install"`: an assignment when the name and `=` are unquoted.
    while (ws.length && /^[A-Za-z_]\w*=/.test(ws[0].v) && (!ws[0].q || /^[A-Za-z_]\w*=/.test(ws[0].lead || ''))) {
      const [name, ...value] = ws[0].v.split('=');
      if (ws.length === 1) { vars[name] = value.join('='); return null; } // `F=src/x` on its own sets it
      ws = ws.slice(1); // `NODE_ENV=x npm i`: only for that command
    }
    while (ws.length && KEYWORDS.has(ws[0].v) && !ws[0].q) ws = ws.slice(1);
    if (!ws.length || /^(for|case|select|function|in)$/.test(ws[0].v)) return null;
    let unitCwd = cwd;
    // Wrappers: `sudo -u dev npm i`, `env -C web npm i`, `timeout 60 npm i`, `xargs -I{} npm i`, `nohup npm i`.
    for (let guard = 0; guard < 10 && ws.length; guard++) {
      const prog = ws[0].v.replace(/^.*\//, '');
      if (prog === 'env' || prog in WRAPPER_VALUE_FLAGS) {
        let i = 1;
        for (; i < ws.length; i++) {
          const f = ws[i].v;
          if (prog === 'env' && /^[A-Za-z_]\w*=/.test(f)) continue;
          if (prog === 'env' && (f === '-C' || f === '--chdir')) { unitCwd = joinDir(unitCwd, ws[++i]?.v); continue; }
          if (prog === 'env' && /^--chdir=/.test(f)) { unitCwd = joinDir(unitCwd, f.slice(8)); continue; }
          if (prog === 'env' && (f === '-S' || f === '--split-string')) { nested(ws[++i]?.v || ''); return null; }
          if (prog === 'flock' && (f === '-c' || f === '--command')) { nested(ws[++i]?.v || ''); return null; }
          if (!f.startsWith('-') || f === '-') break;
          if (WRAPPER_VALUE_FLAGS[prog]?.test(f)) i++;
        }
        if (prog === 'timeout' && /^\d/.test(ws[i]?.v || '')) i++; // the duration
        if (prog === 'nice' && /^-\d+$/.test(ws[1]?.v || '')) i = Math.max(i, 2);
        if (prog === 'flock' && ws[i] && !ws[i].v.startsWith('-')) i++; // the lock file
        if (prog === 'taskset' && /^(0x)?[\da-f]+$/i.test(ws[i]?.v || '')) i++; // the mask
        if (prog === 'script' && ws[i] && ws[i + 1]) i++; // `script -q /dev/null npm i`: the log file, then the command
        if (i >= ws.length) return null;
        // `parallel npm i ::: a b`: the command is what comes before `:::`.
        const end = prog === 'parallel' ? ws.findIndex((w, k) => k >= i && /^:::+\+?$/.test(w.v)) : -1;
        // `find src/gen | xargs rm`: xargs adds what the piped command lists.
        const rest = [...ws.slice(i, end < 0 ? undefined : end), ...(prog === 'xargs' ? listed(io.piped).map((v) => ({ v, q: false })) : [])];
        // `watch "npm i"`, `parallel "npm i {}" ::: a` hand their one argument to `sh -c`.
        if ((prog === 'watch' || prog === 'parallel') && rest.length === 1 && /\s/.test(rest[0].v)) { nested(rest[0].v); return null; }
        ws = rest;
        if (!ws.length) return null;
        continue;
      }
      if (prog === 'eval') { nested(ws.slice(1).map((w) => w.v).join(' ')); return null; }
      // Runners that take the command as one string: `su -c "…"`, `nix-shell --run "…"`.
      if ((prog === 'su' || prog === 'runuser') && ws.some((w) => w.v === '-c' || w.v === '--command')) { nested(ws[ws.findIndex((w) => w.v === '-c' || w.v === '--command') + 1]?.v || ''); return null; }
      if (prog === 'nix-shell' && ws.some((w) => w.v === '--run' || w.v === '--command')) { nested(ws[ws.findIndex((w) => w.v === '--run' || w.v === '--command') + 1]?.v || ''); return null; }
      // Tool-version runners: `mise exec -- npm i`, `asdf exec npm i`, `volta run npm i`, `fnm exec --using=20 npm i`,
      // `direnv exec . npm i`, `arch -arm64 npm i`, `nix develop -c npm i`.
      const runner = ({ mise: ['exec', 'x'], rtx: ['exec', 'x'], asdf: ['exec'], volta: ['run'], fnm: ['exec'], direnv: ['exec'], nix: ['develop', 'shell'] })[prog];
      if (runner && runner.includes(ws[1]?.v)) {
        let i = 2;
        if (prog === 'direnv') i = 3; // the folder
        for (; i < ws.length && ws[i].v.startsWith('-'); i++) if (ws[i].v === '--' || ws[i].v === '-c' || ws[i].v === '--command') { i++; break; }
        if (prog === 'mise' || prog === 'rtx') while (i < ws.length && /@/.test(ws[i].v) && ws[i].v !== '--') i++; // `mise exec node@20 -- …`
        if (ws[i]?.v === '--') i++;
        ws = ws.slice(i);
        continue;
      }
      if (prog === 'arch' && /^-/.test(ws[1]?.v || '')) { ws = ws.slice(2); continue; }
      // A command handed over as one string: `nodemon --exec "npm i"`, `git rebase -x "npm i" main`, `tmux new -d "npm i"`,
      // `concurrently "npm i" "npm run dev"`; or after `--`: `lerna exec -- npm i`, `nx exec -- npm i`.
      const execAt = (prog === 'nodemon' || (prog === 'git' && /^rebase$/.test(ws[1]?.v))) ? ws.findIndex((w) => /^(-x|--exec)$/.test(w.v)) : -1;
      if (execAt > 0) { nested(ws[execAt + 1]?.v || ''); return null; }
      if (prog === 'tmux' && /^(new|new-session|new-window|neww|split-window|splitw)$/.test(ws[1]?.v) && ws.length > 2 && !ws.at(-1).v.startsWith('-')) { nested(ws.at(-1).v); return null; }
      // `screen -dm npm i`, `git bisect run npm i`: what follows runs; `hyperfine "npm i"` runs each string.
      if (prog === 'screen' && ws.some((w) => /^-[a-zA-Z]*[dD][a-zA-Z]*m|^-[a-zA-Z]*m/.test(w.v))) { let i = 1; while (i < ws.length && ws[i].v.startsWith('-')) i += /^-[SL]$/.test(ws[i].v) ? 2 : 1; ws = ws.slice(i); continue; }
      if (prog === 'git' && ws[1]?.v === 'bisect' && ws[2]?.v === 'run') { ws = ws.slice(3); continue; }
      // `entr -r npm i`: the command after its flags; `at now <<< "npm i"`: what it reads; `sops exec-env s.yaml "npm i"`.
      if (prog === 'entr') { let i = 1; while (i < ws.length && ws[i].v.startsWith('-')) i++; ws = ws.slice(i); continue; }
      if ((prog === 'at' || prog === 'batch') && (io.heredoc ?? io.herestring) != null) { nested(io.heredoc ?? io.herestring); return null; }
      if (prog === 'sops' && /^exec-(env|file)$/.test(ws[1]?.v) && ws.length > 3) { nested(ws.at(-1).v); return null; }
      if (prog === 'hyperfine') { for (const w of ws.slice(1)) if (!w.v.startsWith('-') && /\s/.test(w.v)) nested(w.v); return null; }
      if (prog === 'concurrently') { for (const w of ws.slice(1)) if (!w.v.startsWith('-')) nested(w.v); return null; }
      if ((prog === 'lerna' || prog === 'nx') && ws[1]?.v === 'exec') { const dash = ws.findIndex((w) => w.v === '--'); if (dash > 0) { ws = ws.slice(dash + 1); continue; } }
      // Secret injectors run what follows `--`: `op run --env-file .env -- npm i`, `doppler run -- …`, `aws-vault exec dev -- …`.
      const injector = ({ op: 'run', doppler: 'run', infisical: 'run', 'aws-vault': 'exec', chamber: 'exec', dotenv: null, 'dotenvx': 'run' })[prog];
      if (injector !== undefined && (injector === null || ws[1]?.v === injector)) {
        const dash = ws.findIndex((w) => w.v === '--');
        if (dash > 0) { ws = ws.slice(dash + 1); continue; }
      }
      if (SHELLS.test(prog)) {
        // `bash -c "…"`, `bash -lc '…'`: the string is the command.
        const cIdx = ws.findIndex((w, i) => i > 0 && /^-[a-z]*c[a-z]*$/i.test(w.v));
        if (cIdx > 0) { nested(ws[cIdx + 1]?.v || ''); return null; }
        // `bash <<'EOF'`, `bash <<< "…"`, `echo "npm i" | sh`: what it reads is the command.
        const script = ws.slice(1).find((w) => !w.v.startsWith('-'));
        if (script?.printed) { nested(script.printed); return null; }
        if (!script || script.v === '-' || script.v === '-s') {
          const fromPipe = io.piped && (/^(echo|printf)$/.test(io.piped.words[0]) ? io.piped.words.slice(1).filter((x) => !x.startsWith('-')).join(' ').replace(/\\n/g, '\n')
            : io.piped.words[0] === 'cat' ? io.piped.heredoc ?? io.piped.herestring : null);
          const input = io.heredoc ?? io.herestring ?? fromPipe ?? null;
          if (input != null) { nested(input); return null; }
        }
      }
      break;
    }
    // `find src -exec sed -i … {} \;`, `fd . src -x sed -i …`: the command after -exec runs too, on what is found.
    if (ws[0]?.v === 'find' || ws[0]?.v === 'fd') {
      const at = ws.findIndex((w) => /^-(exec|execdir|ok|okdir)$|^(-x|--exec|-X|--exec-batch)$/.test(w.v));
      if (at > 0) {
        const endAt = ws.findIndex((w, i) => i > at && (w.v === ';' || w.v === '+'));
        const words = ws.slice(1, at).map((w) => w.v);
        const valueOf = (names) => { const i = words.findIndex((w) => names.includes(w)); return i >= 0 ? words[i + 1] : null; };
        const plain = words.filter((w, i) => !w.startsWith('-') && !/^-/.test(words[i - 1] || ''));
        const start = ((ws[0].v === 'find' ? words.find((w) => !w.startsWith('-')) : plain[1]) || '.').replace(/\/$/, '');
        // `-name '*.log'` (find) or `-e ts` (fd): only those files.
        const name = ws[0].v === 'find' ? valueOf(['-name', '-iname']) : (valueOf(['-e', '--extension']) ? `*.${valueOf(['-e', '--extension'])}` : null);
        const found = valueOf(['-path', '-wholename']) || `${start === '.' ? '' : `${start}/`}**${name ? `/${name}` : ''}`;
        const inner = ws.slice(at + 1, endAt < 0 ? undefined : endAt).map((w) => (/\s/.test(w.v) ? `'${w.v}'` : w.v));
        nested((inner.includes('{}') ? inner.map((w) => (w === '{}' ? found : w)) : [...inner, found]).join(' '));
      }
    }
    if (ws[0]?.v === 'xargs' || ws[0]?.v === 'parallel') return null;
    const prog = ws[0].v;
    if (prog === 'cd' || prog === 'pushd') {
      if (prog === 'pushd') dirStack.push(cwd);
      cwd = joinDir(cwd, ws[1]?.v);
      return null;
    }
    if (prog === 'popd') { cwd = dirStack.length ? dirStack.pop() : null; return null; }
    const values = ws.map((w) => w.v);
    // For matching, a quoted word with spaces is data (`git commit -m "npm install"` runs git), shown as ''.
    const shown = ws.map((w, i) => (w.q && (i > 0 || /\s/.test(w.v)) && (/\s/.test(w.v) || w.v === '') ? "''" : w.v));
    return {
      words: values,
      text: normalizeCommand(shown.join(' ')),
      cwd: unitCwd,
      redirs: io.redirs,
      heredoc: io.heredoc,
      herestring: io.herestring,
      // `cat fix.patch | patch -p1`: the files a `cat` feeds this command.
      fedBy: io.piped?.words[0] === 'cat' ? io.piped.words.slice(1).filter((w) => !w.startsWith('-')) : [],
      // `git diff HEAD~1 -- src/gen | git apply -R` (or `git show`): the paths that diff covers.
      diffPaths: io.piped?.words[0] === 'git' && (/^(diff|show|log|format-patch)$/.test(io.piped.words[1]) || (io.piped.words[1] === 'stash' && io.piped.words[2] === 'show')) && io.piped.words.includes('--') ? io.piped.words.slice(io.piped.words.indexOf('--') + 1) : [],
      prefix: prefixOf(values),
    };
  };

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.op === undefined) {
      const m = t.v.match(/^\u0002(\d+)\u0002$/);
      if (m) { heredoc = bodies[Number(m[1])] ?? ''; continue; }
      words.push(t);
      continue;
    }
    // `rm $(find src/gen -name '*.ts')`: the outer command gets what the inner one lists.
    if (t.op === 'sub') { const at = units.length; nested(t.body); const inner = listed(units.slice(at).at(-1)); words.push(...(inner.length ? inner.map((v) => ({ v, q: false })) : [{ v: '$(…)', q: true }])); continue; }
    // `bash <(echo "npm i")`: the file the shell reads is what the inner command prints.
    if (t.op === 'psub') { const at = units.length; nested(t.body); const u = units.slice(at).at(-1); words.push({ v: '<(…)', q: true, printed: u && /^(echo|printf)$/.test(u.words[0]) ? u.words.slice(1).filter((x) => !x.startsWith('-')).join(' ') : null }); continue; }
    if (t.op === 'redir') {
      const target = toks[i + 1];
      if (target && target.op === undefined) {
        i++;
        const hm = target.v.match(/^\u0002(\d+)\u0002$/);
        if (hm) heredoc = bodies[Number(hm[1])] ?? '';
        else if (t.r === '<<<') herestring = expand(target.v);
        else redirs.push({ op: t.r, target: expand(target.v) });
      }
      continue;
    }
    if (t.op === '(') { finish(';'); subshells.push(cwd); continue; }
    if (t.op === ')') { finish(';'); if (subshells.length) cwd = subshells.pop(); continue; }
    finish(t.op);
  }
  finish(';');
  return units;
}

function joinDir(cwd, to) {
  if (cwd === null || to === undefined || to === '' || to === '-' || to.startsWith('~') || to.startsWith('$')) return to?.startsWith('/') ? posix.normalize(to) : null;
  if (to.startsWith('/')) return posix.normalize(to);
  return posix.normalize(posix.join(cwd || '.', to)).replace(/^\.$/, '');
}

// `npm --prefix web …`, `make -C sub`, `pnpm --filter web …`, `npm -w web …`: the package it works in (a path or a
// workspace name). Not past `--`: `npm run deploy -- --dir dist` passes that to the script.
function prefixOf(words) {
  const until = words.indexOf('--');
  const ws = until < 0 ? words : words.slice(0, until);
  for (let i = 1; i < ws.length; i++) {
    const m = ws[i].match(/^(--prefix|--dir|--cwd|-C|--workspace|-w|--filter|-F)(?:=(.+))?$/);
    if (m && /^(npm|pnpm|yarn|bun|make|just|task|git)$/.test(ws[0]) && !(ws[0] === 'git' && m[1] !== '-C')) return m[2] ?? ws[i + 1] ?? null;
  }
  return null;
}

// ---------- the same command, however it is spelled ----------

// npm's own aliases for install (`npm i`, `npm ins`, `npm isntall`…) and test.
const NPM_INSTALL = /^npm (?:i|in|ins|inst|insta|instal|isnt|isnta|isntal|isntall|add|install-test|install-ci-test|it)(\s|$)/;
const ALIASES = [
  [NPM_INSTALL, 'npm install$1'],
  [/^npm (?:t|tst|test)(\s|$)/, 'npm test$1'],
  [/^git (?:-[Cc] \S+ |--no-pager |--git-dir=\S+ |--work-tree=\S+ )+/, 'git '], // `git -C . push`, `git -c x=y push` are `git push`
];
// Options before a package manager's subcommand: `npm --loglevel silent install` is `npm install`.
const PM_VALUE_FLAGS = /^(--prefix|--dir|--cwd|-C|--workspace|-w|--filter|-F|--loglevel|--registry|--userconfig|--cache|--reporter)$/;
function stripPmOptions(c) {
  const words = c.split(' ');
  if (!/^(npm|pnpm|yarn|bun)$/.test(words[0])) return c;
  let i = 1;
  while (i < words.length && words[i].startsWith('-')) i += PM_VALUE_FLAGS.test(words[i]) ? 2 : 1;
  return i > 1 && i < words.length ? [words[0], ...words.slice(i)].join(' ') : c;
}

export function normalizeCommand(cmd) {
  let c = String(cmd).trim().replace(/\s+/g, ' ');
  // A rule's own pattern may start with a wrapper or a prefix (`sudo npm install`, `NODE_ENV=x npm …`).
  for (let before = ''; before !== c;) {
    before = c;
    c = c.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '').replace(/^(?:sudo|doas|command|exec|nohup|time|env|with-env|corepack)\s+(?:-\S+\s+)*/, '');
  }
  // runners: `npx prisma` -> `prisma`, `npx -y npm@10 install` -> `npm install`, `npm exec -- prisma` -> `prisma`
  c = c.replace(/^(?:npx|bunx|pnpm (?:exec|dlx)|yarn dlx|npm exec|npm x)\s+(?:--?\S+\s+)*/, '').replace(/^(@?[^\s@/]+(?:\/[^\s@]+)?)@\S+/, '$1');
  c = c.replace(/^\S*\/(?=[\w.-]+(\s|$))/, ''); // /usr/bin/npm -> npm
  c = c.replace(/^python[\d.]*\s+-m\s+(?=pip\d*(\s|$))/, ''); // `python3 -m pip` is pip
  c = c.replace(/^(pip|python)[\d.]+(?=\s|$)/, '$1'); // pip3 is pip
  c = stripPmOptions(c);
  for (const [re, to] of ALIASES) c = c.replace(re, to);
  return c;
}
