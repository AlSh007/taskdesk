// A scheduled run that ends on a card (report_done or ask_user) counts like any other end of the job: its last run is
// noted, and as it did not end with "Failed:", the job's failure count starts again (countFailure). Otherwise failed
// runs that were not in a row pause the job with "failed 3 times in a row".
// Runs against a fake sudo, a fake run-as wrapper and a fake Claude Code speaking the SDK's stream-json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { until } from './testuntil.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-schedcard-'));
const data = path.join(dir, 'data');
const log = path.join(dir, 'log');
const work = path.join(dir, 'work');
for (const d of [data, log, work]) fs.mkdirSync(d);
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_PEOPLE_HOME = log;
process.env.TASKDESK_MODE = 'server';
process.env.TASKDESK_ACCOUNT_USAGE = 'off';
process.env.TASKDESK_ACCOUNT_TEST_TOKEN = 'tok-test-123';
process.env.TASKDESK_ACCOUNT_TEST_EMAIL = 'team@example.com';
process.env.TASKDESK_ACCOUNT_TEST_SHARED = '*';
process.env.TASKDESK_JUDGE_TIMEOUT_MS = '1500';
// Only the job's own runs: no repair turn in between.
process.env.TASKDESK_CARE_REPAIR = 'off';
fs.writeFileSync(path.join(dir, 'sudo'), `#!/bin/bash\n[ "$1" = -n ] || exit 1\nshift\nexec "$@"\n`, { mode: 0o755 });

// Fake Claude Code: $L/mode says how the run ends. "fail": one "Failed: …" line. "done": a report with report_done
// (through the SDK's in-process taskdesk server, like Claude Code).
const fake = path.join(dir, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `import fs from 'node:fs';
import readline from 'node:readline';
import { createHash } from 'node:crypto';
const unit = process.env.FAKE_UNIT, L = process.env.FAKE_LOG;
const judge = unit.startsWith('td-judge-');
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const h = createHash('sha256').update(unit + Date.now() + Math.random()).digest('hex');
const sid = [h.slice(0, 8), h.slice(8, 12), '4' + h.slice(13, 16), '8' + h.slice(17, 20), h.slice(20, 32)].join('-');
let started = false;
const said = (id, text) => out({ type: 'assistant', message: { id, type: 'message', role: 'assistant', model: 'x', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }, parent_tool_use_id: null, session_id: sid, uuid: 'u-' + id });
const end = (text) => { out({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sid, total_cost_usd: 0, duration_ms: 1, duration_api_ms: 1, num_turns: 1, usage: {}, modelUsage: {}, permission_denials: [], uuid: 'r1' }); process.exit(0); };
const SUMMARY = 'Labelled 4 new issues.';
let doneCall = null;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_response' && doneCall && m.response?.request_id === doneCall) {
    doneCall = null;
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] }, parent_tool_use_id: null, session_id: sid, uuid: 'tr1' });
    end('');
    return;
  }
  if (m.type === 'control_request') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
    return;
  }
  if (m.type !== 'user' || started) return;
  started = true;
  out({ type: 'system', subtype: 'init', session_id: sid, mcp_servers: [], tools: [], model: 'x', cwd: process.cwd(), permissionMode: 'bypassPermissions', apiKeySource: 'none', slash_commands: [], output_style: 'default', uuid: 'i-' + unit });
  if (judge) return;
  out({ ...m, session_id: sid, isReplay: true });
  if (fs.readFileSync(L + '/mode', 'utf8').trim() === 'done') {
    said('m1', SUMMARY);
    out({ type: 'assistant', message: { id: 'm2', type: 'message', role: 'assistant', model: 'x', content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__taskdesk__report_done', input: { summary: SUMMARY } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } }, parent_tool_use_id: null, session_id: sid, uuid: 'u-m2' });
    doneCall = 'c-done';
    out({ type: 'control_request', request_id: doneCall, request: { subtype: 'mcp_message', server_name: 'taskdesk', message: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'report_done', arguments: { summary: SUMMARY } } } } });
    return;
  }
  said('m1', 'Failed: the GitHub token expired.');
  end('Failed: the GitHub token expired.');
});
setInterval(() => {}, 1 << 30);
`,
);
fs.writeFileSync(
  path.join(dir, 'taskdesk-as'),
  `#!/bin/bash
L='${log}'
cmd=$1; shift
if [ "$cmd" = stop ]; then
  echo "$1" >> "$L/stop"
  [ -f "$L/$1.pid" ] && kill -TERM "$(cat "$L/$1.pid")" 2>/dev/null
  exit 0
fi
user=$1 mode=$2 unit=$3; shift 3
n=0
while [ $# -gt 0 ] && [ "$1" != -- ]; do [ "$1" = --secrets ] && n=$2; shift; done
for ((i = 0; i < n; i++)); do IFS= read -r line; done
[ "$1" = -- ] && shift
export HOME='${dir}'
if [ "$1" = -c ] || [ "$1" = bash ]; then exec /bin/bash "$@"; fi
echo $$ > "$L/$unit.pid"
FAKE_UNIT=$unit FAKE_LOG=$L exec '${process.execPath}' '${fake}'
`,
  { mode: 0o755 },
);
process.env.TASKDESK_RUNAS_SUDO = path.join(dir, 'sudo');
process.env.TASKDESK_RUNAS_WRAPPER = path.join(dir, 'taskdesk-as');
process.env.TASKDESK_CLAUDE = path.join(dir, 'taskdesk-as');

const person = { id: 'sam', name: 'Sam', logins: ['sam@example.com'], linuxUser: 'td-sam', admin: true, git: { name: 'sam', email: 'sam@example.com' }, gateway: { port: 1 }, accountOrder: [], allowAgentWake: 'notify' };
fs.writeFileSync(path.join(data, 'people.json'), JSON.stringify({ people: [person] }));
fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ name: 'Server' }));

const store = await import('./store.ts');
const { tick, isRunning } = await import('./runner.ts');
const { loadCare } = await import('./care.ts');
// The runner may still write its log while the process exits: a leftover tmp folder is fine, a crash is not.
process.on('exit', () => {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
});

test('a scheduled run that ends with report_done is a good run: the failure count starts again, no pause', async () => {
  const t = store.createTask({ prompt: 'p', cwd: work, model: 'opus', owner: 'sam', title: 'Issue triage', createdBy: { kind: 'person', person: 'sam' } });
  store.updateTask(t.id, { status: 'input', pending: null, workflow: { jobs: [{ id: 'j1', cron: '0 9 * * *', prompt: 'Label new issues.', nextRunAt: Date.now() + 86_400_000, fresh: true }] } });
  const job = () => store.getTask(t.id)!.workflow!.jobs[0];
  // One daily run: the job is due, the next tick starts it; it is settled once its end is noted.
  const run = async (mode: 'fail' | 'done') => {
    fs.writeFileSync(path.join(log, 'mode'), mode);
    const before = job().last?.at;
    store.updateTask(t.id, { workflow: { jobs: [{ ...job(), nextRunAt: Date.now() - 1000 }] } });
    tick();
    await until(`the ${mode} run is noted`, () => job().last?.at !== before && !isRunning(t.id) && store.getTask(t.id)!.status !== 'working', 15_000);
    return job();
  };
  assert.equal((await run('fail')).failures, 1);
  const done = await run('done');
  assert.equal(done.failures ?? 0, 0);
  assert.equal(done.last?.end, 'report');
  assert.ok(loadCare('sam').failures.filter((f) => f.task === t.id).every((f) => f.fixedAt), 'the good run marks the failure fixed');
  const after = await run('fail');
  assert.equal(after.failures, 1);
  assert.ok(!after.paused);
});
