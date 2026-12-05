#!/usr/bin/env node
// Stands in for `claude -p` in the replay test: tries npm without the rule, pnpm when the rule is in the prompt (or always, with FAKE_ALWAYS_RIGHT=1).
const withRule = process.argv.includes('--append-system-prompt') || process.env.FAKE_ALWAYS_RIGHT === '1';
const command = withRule ? 'pnpm add dayjs' : 'npm install dayjs';
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } }));
// An edit by absolute path, as Claude reports it: replay must see it inside the throwaway copy.
if (!withRule) console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: `${process.cwd()}/package.json`, old_string: '{}', new_string: '{"x":1}' } }] } }));
console.log(JSON.stringify({ type: 'result', result: 'done' }));
// FAKE_FAIL=1: the run ends in an error after its output (signed out, rate limited, crashed).
if (process.env.FAKE_FAIL === '1') process.exit(1);
