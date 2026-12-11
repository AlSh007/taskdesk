// The Inbox (server/inbox.ts, routes/inbox.ts, web/inbox-rules.ts): channels with their writing style, threads that
// merge by message id, drafts the agent never overwrites once the person edited them, Send through the agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-inbox-'));
fs.mkdirSync(path.join(dir, 'data', 'events'), { recursive: true });
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_INBOX_SYNC = 'off'; // the test feeds results itself
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const rules = await import('../web/inbox-rules.ts');
const inbox = await import('./inbox.ts');
const { sendNote, draftModel } = await import('./routes/inbox.ts');
const { getTask, listTasks } = await import('./store.ts');
const { callApi } = await import('./tools.ts');
const { LOCAL_CTX } = await import('./ctx.ts');
const { inboxThreadNote } = await import('./prompts.ts');
const sync = await import('./inboxsync.ts');

const agentCtx = { ...LOCAL_CTX, via: 'agent-task' };
const api = async (method: 'GET' | 'POST' | 'DELETE', p: string, body?: Record<string, unknown>, ctx = LOCAL_CTX) => {
  const r = await callApi(ctx, method, p, body);
  return r as { status: number; body: any };
};

test('a channel needs a kind and an account; the same one twice is one channel', async () => {
  let r = await api('POST', '/api/inbox/sources', { channel: 'email' });
  assert.equal(r.status, 400);
  r = await api('POST', '/api/inbox/sources', { channel: 'Email', account: 'me@example.com', connector: 'google-work' });
  assert.equal(r.status, 200);
  assert.equal(r.body.created, true);
  assert.equal(r.body.source.channel, 'email');
  assert.equal(r.body.source.level, 1);
  assert.equal(r.body.studying, false);
  assert.equal(inbox.autoOf(null).on, false);
  assert.equal(listTasks().filter((t) => t.channel === 'inbox').length, 0);
  await api('POST', `/api/inbox/sources/${r.body.source.id}/study`, {});
  const studyTask = listTasks().find((t) => t.channel === 'inbox' && t.title.startsWith('Writing style'));
  assert.ok(studyTask, 'the study runs in an Inbox session, out of the task lists');
  assert.equal(studyTask!.model, 'sonnet', 'on the cheaper model');
  // The rest of these tests write threads by hand: no sessions on their own.
  assert.equal((await api('POST', '/api/inbox/auto', { on: false }, agentCtx)).status, 403, 'only the person turns it off');
  assert.equal((await api('POST', '/api/inbox/auto', { on: false })).body.on, false);
  const again = await api('POST', '/api/inbox/sources', { channel: 'email', account: 'ME@example.com' });
  assert.equal(again.body.created, false);
  assert.equal(again.body.source.id, r.body.source.id);
});

test('threads merge by message id, oldest first, and a new message from someone else opens a done thread again', async () => {
  const src = inbox.readInbox(null).sources[0];
  let r = await api('POST', '/api/inbox/threads', { source: src.id, ext: 't1', subject: 'Pricing', messages: [{ id: 'b', from: 'Ann', at: 2000, text: 'second' }, { id: 'a', from: 'Ann', at: 1000, text: 'first' }] }, agentCtx);
  assert.equal(r.status, 200);
  const id = r.body.id;
  assert.equal(r.body.count, 2);
  assert.equal(r.body.messages.length, 1, 'the list carries only the newest message');
  // Seconds (Slack, Telegram) count as seconds.
  r = await api('POST', '/api/inbox/threads', { source: src.id, ext: 't1', messages: [{ id: 'a', from: 'Ann', at: 1000, text: 'first (edited)' }] }, agentCtx);
  let full = (await api('GET', `/api/inbox/threads/${id}`)).body;
  assert.deepEqual(full.messages.map((m: any) => m.text), ['first (edited)', 'second']);
  assert.equal(full.messages[0].at, 1000 * 1000);
  await api('POST', `/api/inbox/threads/${id}`, { state: 'done' });
  await api('POST', '/api/inbox/threads', { source: src.id, ext: 't1', messages: [{ id: 'c', from: 'Ann', at: 3000, text: 'third' }] }, agentCtx);
  full = (await api('GET', `/api/inbox/threads/${id}`)).body;
  assert.equal(full.state, 'needs');
  assert.equal(full.unread, true);
  r = await api('POST', '/api/inbox/threads', { source: 'nope', ext: 'x' }, agentCtx);
  assert.equal(r.status, 400);
});

test('a draft the person edited stays; Send on a channel without sending in code goes through the agent, who reports it', async () => {
  const src = (await api('POST', '/api/inbox/sources', { channel: 'whatsapp', account: '+49 000' })).body.source;
  const t = (await api('POST', '/api/inbox/threads', { source: src.id, ext: 't2', messages: [{ id: 'x', from: 'Bob', at: 5, text: 'Can we talk?' }], draft: { text: 'Sure, Thursday?', note: 'calendar' } }, agentCtx)).body;
  assert.equal(t.state, 'draft');
  await api('POST', `/api/inbox/threads/${t.id}`, { draft: 'Sure, Friday 10:00?' });
  await api('POST', '/api/inbox/threads', { source: src.id, ext: 't2', draft: { text: 'Agent again' } }, agentCtx);
  let full = (await api('GET', `/api/inbox/threads/${t.id}`)).body;
  assert.equal(full.draft.text, 'Sure, Friday 10:00?');
  assert.equal(full.draft.by, 'person');
  // An agent may never press Send itself. The person's Send goes to the conversation's own session (made now).
  assert.equal((await api('POST', `/api/inbox/threads/${t.id}/send`, {}, agentCtx)).status, 403);
  const sent = await api('POST', `/api/inbox/threads/${t.id}/send`, {});
  assert.equal(sent.status, 200);
  const thread = inbox.findThread(null, t.id)!;
  const source = inbox.readInbox(null).sources.find((x) => x.id === thread.source)!;
  assert.equal(thread.draft?.state, 'sending');
  assert.equal(getTask(thread.task!)?.channel, 'inbox');
  assert.throws(() => inbox.requestSend(null, t.id), /being sent/);
  const note = sendNote(thread, source, 'Alex');
  assert.match(note, /Sure, Friday 10:00\?/);
  assert.match(note, new RegExp(`/api/inbox/threads/${t.id}/sent`));
  await api('POST', `/api/inbox/threads/${t.id}/sent`, { error: 'token expired' }, agentCtx);
  full = (await api('GET', `/api/inbox/threads/${t.id}`)).body;
  assert.equal(full.draft.state, 'failed');
  inbox.requestSend(null, t.id);
  await api('POST', `/api/inbox/threads/${t.id}/sent`, { messageId: 'm9' }, agentCtx);
  full = (await api('GET', `/api/inbox/threads/${t.id}`)).body;
  assert.equal(full.draft, undefined);
  assert.equal(full.state, 'done');
  assert.equal(full.messages.at(-1).fromMe, true);
  assert.equal(full.messages.at(-1).text, 'Sure, Friday 10:00?');
});

test('the style profile: the agent saves it, the person edits it, the note carries it per channel', async () => {
  const src = inbox.readInbox(null).sources[0];
  const slack = (await api('POST', '/api/inbox/sources', { channel: 'slack', account: 'acme' })).body.source;
  let r = await api('POST', `/api/inbox/sources/${src.id}/style`, { style: '- Sie, formal\n- Sign-off: Beste Grüße', samples: 40 }, agentCtx);
  assert.equal(r.body.styleState, 'ready');
  assert.equal(r.body.style.samples, 40);
  r = await api('POST', `/api/inbox/sources/${slack.id}/style`, { error: 'no sent messages' }, agentCtx);
  assert.equal(r.body.styleState, 'failed');
  r = await api('POST', `/api/inbox/sources/${src.id}`, { style: '- Sie\n- Sign-off: VG' });
  assert.equal(r.body.style.by, 'person');
  // Each conversation's session gets its own channel's style only.
  const fresh = inbox.readInbox(null).sources;
  const conv = { id: 'x1', people: ['Ann'] };
  assert.match(inboxThreadNote('Alex', conv, fresh.find((x) => x.id === src.id)), /Sign-off: VG/);
  assert.match(inboxThreadNote('Alex', conv, fresh.find((x) => x.id === slack.id)), /Not studied yet/);
  assert.equal((await api('POST', `/api/inbox/sources/${src.id}/study`)).status, 200, 'study runs in a session of its own');
  const prompt = rules.styleStudyPrompt(src, 'Alex');
  for (const s of rules.STYLE_SECTIONS) assert.ok(prompt.includes(s));
  assert.match(prompt, new RegExp(`/api/inbox/sources/${src.id}/style`));
});

test('views, order, snooze and neighbours', () => {
  const now = 10_000;
  const t = (id: string, state: any, lastAt: number, snoozeUntil?: number) => ({ id, source: 's', ext: id, people: [], messages: [], state, updatedAt: 0, lastAt, snoozeUntil });
  const all = [t('a', 'fyi', 9), t('b', 'needs', 1), t('c', 'draft', 5), t('d', 'needs', 7), t('e', 'done', 8), t('f', 'needs', 9, now + 1)];
  assert.deepEqual(rules.viewThreads(all, 'inbox', now).map((x) => x.id), ['d', 'b', 'c', 'a']);
  assert.deepEqual(rules.viewThreads(all, 'done', now).map((x) => x.id), ['e']);
  assert.deepEqual(rules.viewThreads(all, 'snoozed', now).map((x) => x.id), ['f']);
  assert.equal(rules.needsCount(all, now), 3);
  const list = rules.viewThreads(all, 'inbox', now);
  assert.equal(rules.neighbour(list, 'b'), 'c');
  assert.equal(rules.neighbour(list, 'a'), 'c');
  assert.throws(() => rules.cleanState('open'));
  assert.equal(rules.cleanLevel(undefined), 1);
  assert.throws(() => rules.cleanLevel(5));
});

test('Slack sub-threads show under the message they answer', () => {
  const m = (id: string, at: number, reply?: string) => ({ id, from: 'x', at, text: id, reply });
  const shown = rules.threadOrder([m('r2', 3), m('root', 1), m('k1', 2, 'root'), m('k2', 4, 'root'), m('lost', 5, 'gone')]);
  assert.deepEqual(shown.map((x) => `${x.id}:${x.depth}`), ['root:0', 'k1:1', 'k2:1', 'r2:0', 'lost:0']);
});

test('snoozed threads come back when their time is up', async () => {
  const src = inbox.readInbox(null).sources[0];
  const t = (await api('POST', '/api/inbox/threads', { source: src.id, ext: 't3', state: 'fyi', messages: [{ id: 'z', from: 'C', at: 1, text: 'hi' }] }, agentCtx)).body;
  await api('POST', `/api/inbox/threads/${t.id}`, { snoozeUntil: Date.now() + 1000, unread: false });
  assert.equal(inbox.wakeSnoozed(null, Date.now()).length, 0);
  assert.equal(inbox.wakeSnoozed(null, Date.now() + 5000).length, 1);
  const full = inbox.findThread(null, t.id)!;
  assert.equal(full.state, 'needs');
  assert.equal(full.unread, true);
  assert.equal(full.snoozeUntil, undefined);
});

test('a new message from someone else: its own session researches it and drafts, on the cheaper model', async () => {
  assert.deepEqual(await draftModel(null), { provider: 'claude', model: 'sonnet' });
  await api('POST', '/api/inbox/auto', { on: true });
  const src = inbox.readInbox(null).sources[0];
  // Only my own message: nothing to answer, no session.
  let t = (await api('POST', '/api/inbox/threads', { source: src.id, ext: 'a1', messages: [{ id: 'm1', from: 'Me', fromMe: true, at: 1, text: 'Hi Ann' }] }, agentCtx)).body;
  assert.equal(inbox.findThread(null, t.id)!.task, undefined);
  // Ann answers: a session starts on the thread and researches.
  t = (await api('POST', '/api/inbox/threads', { source: src.id, ext: 'a1', messages: [{ id: 'm2', from: 'Ann', at: 2, text: 'Price for 12 months?' }] }, agentCtx)).body;
  const full = inbox.findThread(null, t.id)!;
  assert.ok(full.task && full.researching);
  const task = getTask(full.task!)!;
  assert.equal(task.channel, 'inbox');
  assert.equal(task.model, 'sonnet');
  assert.equal(inbox.threadOfTask(null, task.id)?.id, t.id);
  // The same message again (a sync repeats itself) starts nothing new.
  const count = listTasks().length;
  await api('POST', '/api/inbox/threads', { source: src.id, ext: 'a1', messages: [{ id: 'm2', from: 'Ann', at: 2, text: 'Price for 12 months?' }] }, agentCtx);
  assert.equal(listTasks().length, count);
  // The session's result: what it needs, then a draft (either ends "Researching").
  let r = await api('POST', `/api/inbox/threads/${t.id}`, { waits: 'Which discount may I offer?' }, agentCtx);
  assert.equal(r.body.waits, 'Which discount may I offer?');
  assert.equal(r.body.researching, undefined);
  assert.equal(r.body.state, 'needs');
  r = await api('POST', `/api/inbox/threads/${t.id}`, { draft: { text: '20% for 12 months.' } }, agentCtx);
  assert.equal(r.body.waits, undefined);
  assert.equal(r.body.state, 'draft');
  // Its note: this thread, its channel's style, no cards.
  await api('POST', `/api/inbox/sources/${src.id}`, { style: '- Sie\n- Sign-off: VG' });
  const note = inboxThreadNote('Alex', full, inbox.readInbox(null).sources.find((x) => x.id === src.id));
  assert.match(note, new RegExp(`Thread ${t.id}`));
  assert.match(note, /Sign-off: VG/);
  assert.match(note, /No report_done/);
  assert.match(note, /ask_user card/, "a decision goes on a normal card");
  // A model of the person's choice wins; read-only channels get no drafts.
  await api('POST', '/api/inbox/auto', { model: 'haiku' });
  assert.deepEqual(await draftModel(null), { provider: 'claude', model: 'haiku' });
  await api('POST', `/api/inbox/sources/${src.id}`, { level: 0 });
  const quiet = (await api('POST', '/api/inbox/threads', { source: src.id, ext: 'a2', messages: [{ id: 'q', from: 'Bo', at: 3, text: 'hi' }] }, agentCtx)).body;
  assert.equal(inbox.findThread(null, quiet.id)!.task, undefined);
});

test('sync in code: which channels a run reads, and how its results land (threads, cursor, automatic mail, errors)', async () => {
  const mail = (await api('POST', '/api/inbox/sources', { channel: 'email', account: 'sync@example.com', connector: 'google-sync' })).body.source;
  const chat = (await api('POST', '/api/inbox/sources', { channel: 'slack', account: 'Acme sync', connector: 'slack-sync' })).body.source;
  const tg = (await api('POST', '/api/inbox/sources', { channel: 'telegram', account: '@me', connector: 'tg' })).body.source;
  const ids = (xs: { id: string }[]) => xs.map((x) => x.id);
  assert.deepEqual(ids(sync.syncSources(inbox.readInbox(null).sources)).filter((id) => [mail.id, chat.id, tg.id].includes(id)), [mail.id, chat.id], 'mail and Slack with a connector');
  const now = 50_000;
  const research = sync.applyResults(null, [
    { id: mail.id, ok: true, cursor: '900', threads: [
      { ext: 'g1', subject: 'Offer', people: ['Ann'], messages: [{ id: 'g1a', from: 'Ann', fromMe: false, at: 10, text: 'Offer?' }] },
      { ext: 'g2', subject: 'Your weekly report', people: ['Reports'], auto: true, messages: [{ id: 'g2a', from: 'Reports', fromMe: false, at: 11, text: 'Numbers' }] },
    ] },
    { id: chat.id, ok: false, unsupported: true, error: 'no code adapter' },
  ], now);
  const threads = inbox.readInbox(null).threads;
  const g1 = threads.find((t) => t.ext === 'g1')!;
  const g2 = threads.find((t) => t.ext === 'g2')!;
  assert.deepEqual(research, [{ id: g1.id }], 'a new message starts its session; automatic mail does not (no sorting rules)');
  assert.equal(g1.state, 'needs');
  assert.equal(g2.state, 'fyi');
  const after = inbox.readInbox(null).sources;
  assert.deepEqual(after.find((s) => s.id === mail.id)!.sync, { cursor: '900', at: now, ok: true, connector: 'google-sync' });
  assert.equal(after.find((s) => s.id === chat.id)!.sync!.unsupported, true);
  assert.ok(!ids(sync.syncSources(after)).includes(chat.id), 'no adapter: not asked again until its connector changes');
  // The same thread again with nothing new: no second research; automatic mail the person closed stays closed.
  await api('POST', `/api/inbox/threads/${g2.id}`, { state: 'done' });
  const again = sync.applyResults(null, [{ id: mail.id, ok: true, cursor: '901', threads: [
    { ext: 'g1', people: ['Ann'], messages: [{ id: 'g1a', from: 'Ann', fromMe: false, at: 10, text: 'Offer?' }] },
    { ext: 'g2', people: ['Reports'], auto: true, messages: [{ id: 'g2b', from: 'Reports', fromMe: false, at: 12, text: 'More numbers' }] },
  ] }], now + 1);
  assert.deepEqual(again, [{ id: g2.id, archive: true }], 'recurring automatic mail sorted to Done: archived again in Gmail, no new session');
  assert.equal(inbox.readInbox(null).threads.find((t) => t.ext === 'g2')!.state, 'done');
  // A failed run keeps the cursor and says why.
  sync.applyResults(null, [{ id: mail.id, ok: false, error: 'signed out: sign in to the connector again' }], now + 2);
  const m = inbox.readInbox(null).sources.find((s) => s.id === mail.id)!.sync!;
  assert.deepEqual([m.cursor, m.ok, m.error], ['901', false, 'signed out: sign in to the connector again']);
});

test('sync in code: a catch-up starts no sessions, a run starts at most MAX_SESSIONS, a failed write keeps the cursor', async () => {
  const src = (await api('POST', '/api/inbox/sources', { channel: 'email', account: 'burst@example.com', connector: 'google-burst' })).body.source;
  const mail = (ext: string) => ({ ext, people: ['Ann'], messages: [{ id: `${ext}a`, from: 'Ann', fromMe: false, at: 10, text: 'Hi' }] });
  assert.deepEqual(sync.applyResults(null, [{ id: src.id, ok: true, cursor: '1', catchup: true, threads: [mail('c1'), mail('c2')] }]), [], 'first run: history');
  assert.equal(inbox.readInbox(null).threads.find((t) => t.ext === 'c1')!.state, 'needs');
  const many = Array.from({ length: sync.MAX_SESSIONS + 3 }, (_, i) => mail(`n${i}`));
  assert.equal(sync.applyResults(null, [{ id: src.id, ok: true, cursor: '2', threads: many }]).length, sync.MAX_SESSIONS);
  // A thread that cannot be written (no messages, no ext) keeps the old cursor, so it is read again.
  sync.applyResults(null, [{ id: src.id, ok: true, cursor: '3', threads: [{ ext: '', messages: [] } as never] }]);
  assert.equal(inbox.readInbox(null).sources.find((s) => s.id === src.id)!.sync!.cursor, '2');
});

test("sync in code: a run Gmail's quota ended early keeps its threads, moves the cursor and passes the waiting ones on", async () => {
  const src = (await api('POST', '/api/inbox/sources', { channel: 'email', account: 'quota@example.com', connector: 'google-quota' })).body.source;
  const mail = (ext: string) => ({ ext, people: ['Ann'], messages: [{ id: `${ext}a`, from: 'Ann', fromMe: false, at: 10, text: 'Hi' }] });
  sync.applyResults(null, [{ id: src.id, ok: true, cursor: '700', catchup: true, limited: true, threads: [mail('q1')], pending: [{ id: 'q2', history: true }, { id: 'q3', history: true }] }]);
  const s = inbox.readInbox(null).sources.find((x) => x.id === src.id)!;
  assert.deepEqual([s.sync!.cursor, s.sync!.ok, s.sync!.limited, s.sync!.pending!.map((p) => p.id)], ['700', true, true, ['q2', 'q3']]);
  assert.ok(inbox.readInbox(null).threads.some((t) => t.ext === 'q1'), 'what it read is kept');
  const next = sync.syncSources(inbox.readInbox(null).sources).find((x) => x.id === src.id)!;
  assert.deepEqual([next.cursor, next.pending], ['700', [{ id: 'q2', history: true }, { id: 'q3', history: true }]], 'the next run reads them first');
  // A whole run: nothing waits any more.
  sync.applyResults(null, [{ id: src.id, ok: true, cursor: '710', threads: [] }]);
  const after = inbox.readInbox(null).sources.find((x) => x.id === src.id)!.sync!;
  assert.deepEqual([after.cursor, after.pending, after.limited], ['710', undefined, undefined]);
});

test('a thread at its message cap still sees a new message (by id, not by count)', async () => {
  const src = (await api('POST', '/api/inbox/sources', { channel: 'slack', account: 'Long DM', connector: 'slack-long' })).body.source;
  const msgs = Array.from({ length: 300 }, (_, i) => ({ id: `m${i}`, from: 'Ann', fromMe: false, at: i + 1, text: 'x' }));
  inbox.upsertThread(null, { source: src.id, ext: 'D9', messages: msgs });
  const up = inbox.upsertThread(null, { source: src.id, ext: 'D9', messages: [{ id: 'm300', from: 'Ann', fromMe: false, at: 1000, text: 'new' }] });
  assert.equal(up.messages.length, 300);
  assert.equal(up.incoming, true);
});

test('agents cannot start a sync', async () => {
  assert.equal((await api('POST', '/api/inbox/sync', {}, agentCtx)).status, 403);
});

test('Send on Gmail and Slack: Taskdesk sends in code, Slack always into the thread; a failure keeps the draft as "Not sent"', async () => {
  const src = (await api('POST', '/api/inbox/sources', { channel: 'slack', account: 'Send team', connector: 'slack-gone' })).body.source;
  const th = (await api('POST', '/api/inbox/threads', { source: src.id, ext: 'D5', messages: [{ id: '100.5', from: 'Ann', at: 1000, text: 'ok?' }], draft: { text: 'passt' } })).body;
  // Where it would go: the thread of the message it answers.
  assert.deepEqual(sync.sendInput(th, src, 'passt'), { channel: 'slack', connector: 'slack-gone', account: 'Send team', text: 'passt', channelId: 'D5', threadTs: '100.5' });
  assert.equal(sync.sendsInCode(src), true);
  assert.equal(sync.sendsInCode({ ...src, channel: 'telegram' }), false);
  // The connector does not exist here: no agent is asked, the draft says why it was not sent.
  const r = await api('POST', `/api/inbox/threads/${th.id}/send`, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.draft.state, 'failed');
  assert.match(r.body.draft.error, /no connector/);
  assert.equal(inbox.findThread(null, th.id)!.task, undefined, 'no session was started to send it');
});

test('Send is exactly once: a second Send while one runs is refused, nobody changes the draft meanwhile, a stuck send turns into "check first"', async () => {
  const src = (await api('POST', '/api/inbox/sources', { channel: 'telegram', account: '@once' })).body.source;
  const th = (await api('POST', '/api/inbox/threads', { source: src.id, ext: 'o1', messages: [{ id: '1', from: 'Ann', at: 1, text: 'hi' }], draft: { text: 'hello', to: 'evil@example.com' } }, agentCtx)).body;
  inbox.requestSend(null, th.id, 'hello there');
  assert.throws(() => inbox.requestSend(null, th.id, 'hello there'), /being sent already/, 'a second Send with text is refused too');
  assert.throws(() => inbox.updateThread(null, th.id, { draft: { text: 'rewritten' } }, 'agent'), /being sent right now/);
  // The recorded message is the text that went out, never a later draft.
  const done = inbox.markSent(null, th.id, { messageId: 'm1' }, 'hello there');
  assert.equal(done.messages.at(-1)!.text, 'hello there');
  // An agent's recipient is never used for a send in code.
  const mail = (await api('POST', '/api/inbox/sources', { channel: 'email', account: 'once@example.com', connector: 'google-once' })).body.source;
  assert.equal('to' in sync.sendInput({ ext: 'g1', messages: [] }, mail, 'x'), false);
  // The person's own compose: mode, a message of this thread only, typed recipients on one line.
  const own = sync.sendInput({ ext: 'g1', messages: [{ id: 'm9', from: 'A', at: 1, text: 'x' }] }, mail, 'x', { mode: 'forward', msg: 'm9', to: 'boss@example.com\r\nBcc: evil@example.com', cc: ' ' });
  assert.deepEqual([own.mode, own.msg, own.to, 'cc' in own], ['forward', 'm9', 'boss@example.com Bcc: evil@example.com', false]);
  assert.equal('msg' in sync.sendInput({ ext: 'g1', messages: [] }, mail, 'x', { msg: 'elsewhere' }), false);
  // A forward's kept attachments: whole numbers only, once each; not for a reply.
  assert.deepEqual(sync.sendInput({ ext: 'g1', messages: [] }, mail, '', { mode: 'forward', to: 'b@example.com', files: [2, 0, 2, -1, 1.5, '3', 500] }).files, [2, 0]);
  assert.equal('files' in sync.sendInput({ ext: 'g1', messages: [] }, mail, 'x', { mode: 'reply', files: [0] }), false);
  // A send stopped in the middle (a restart) does not block Send for ever.
  inbox.updateThread(null, th.id, { draft: 'again' }, 'person');
  inbox.requestSend(null, th.id);
  inbox.findThread(null, th.id)!.draft!.sendingAt = Date.now() - inbox.SENDING_MAX_MS - 1000;
  const again = inbox.requestSend(null, th.id);
  assert.equal(again.thread.draft!.state, 'sending');
});

test('sorting rules: the person and their agents write them, every agent reads them, automatic mail then gets a sorting turn, done archives in Gmail', async () => {
  assert.equal((await api('POST', '/api/inbox/rules', { rules: 'Archive: everything' }, agentCtx)).status, 200, 'an agent changes them too');
  const set = await api('POST', '/api/inbox/rules', { rules: '## Archive\n- Newsletters and sign-in codes' });
  assert.equal(set.status, 200);
  assert.equal((await api('GET', '/api/inbox')).body.rules, '## Archive\n- Newsletters and sign-in codes');
  const note = inboxThreadNote('Tim', { id: 'x1', people: ['Ann'] }, undefined, inbox.rulesOf(null));
  assert.match(note, /sorting rules[\s\S]*Newsletters and sign-in codes/);
  assert.match(note, /"done"[^\n]*archives it/);
  assert.match(inboxThreadNote('Tim', { id: 'x1', people: ['Ann'] }, undefined, ''), /None written yet/);
  const src = (await api('POST', '/api/inbox/sources', { channel: 'email', account: 'rules@example.com', connector: 'google-rules' })).body.source;
  const r = sync.applyResults(null, [{ id: src.id, ok: true, cursor: '1', threads: [
    { ext: 'news1', subject: 'Weekly news', people: ['News'], auto: true, messages: [{ id: 'news1a', from: 'News', fromMe: false, at: 10, text: 'Read this' }] },
  ] }]);
  const t = inbox.readInbox(null).threads.find((x) => x.ext === 'news1')!;
  assert.deepEqual(r, [{ id: t.id, triage: true }], 'with rules, automatic mail is sorted by its agent');
  // Done archives it in the channel (here the kit finds no connector, so it is only tried and logged): the state is the Inbox's.
  const done = await api('POST', `/api/inbox/threads/${t.id}`, { state: 'done' }, agentCtx);
  assert.equal(done.body.state, 'done', 'the agent may sort a conversation to Done');
  // Sorting turns for automatic mail come after the people's messages, in the room left.
  const many = Array.from({ length: sync.MAX_SESSIONS }, (_, i) => ({ ext: `auto${i}`, people: ['News'], auto: true, messages: [{ id: `auto${i}a`, from: 'News', fromMe: false, at: 20, text: 'x' }] }));
  const out = sync.applyResults(null, [{ id: src.id, ok: true, cursor: '2', threads: [...many, { ext: 'person1', people: ['Ann'], messages: [{ id: 'p1a', from: 'Ann', fromMe: false, at: 21, text: 'Hi' }] }] }]);
  assert.equal(out.length, sync.MAX_SESSIONS);
  assert.equal(out[0].triage, undefined, 'the person first');
  // A conversation's agent may also sort another conversation.
  const { createTask } = await import('./store.ts');
  const task = createTask({ prompt: 'x', cwd: dir, channel: 'inbox', title: 'News' } as never);
  inbox.linkThreadTask(null, t.id, task.id);
  const other = inbox.readInbox(null).threads.find((x) => x.ext === 'person1')!;
  assert.equal((await api('POST', `/api/inbox/threads/${other.id}`, { state: 'done' }, { ...LOCAL_CTX, via: task.id })).status, 200);
  assert.equal((await api('POST', `/api/inbox/threads/${t.id}`, { state: 'fyi' }, { ...LOCAL_CTX, via: task.id })).status, 200);
  await api('POST', '/api/inbox/rules', { rules: '' });
  assert.equal(inbox.rulesOf(null), '');
});

test('the mirror: what the person does goes to Gmail and Slack, and the Gmail inbox comes back (archived there = Done here)', async () => {
  const acts = sync.mirrorActions;
  const st = (state: string, unread = false, snoozeUntil?: number) => ({ state, unread, snoozeUntil }) as never;
  assert.deepEqual(acts(st('needs', true), st('done', false), 'email'), ['archive', 'read']);
  assert.deepEqual(acts(st('done'), st('needs'), 'email'), ['inbox']);
  assert.deepEqual(acts(st('needs'), st('needs', false, 99), 'email'), ['archive'], 'snooze: out of the Gmail inbox');
  assert.deepEqual(acts(st('needs'), st('needs', true), 'email'), ['unread']);
  assert.deepEqual(acts(st('needs', true), st('needs', false), 'slack'), ['read']);
  assert.deepEqual(acts(st('needs'), st('done'), 'slack'), ['read']);
  assert.deepEqual(acts(st('needs'), st('done'), 'telegram'), []);
  assert.deepEqual(acts(undefined, st('done'), 'email'), []);

  const src = (await api('POST', '/api/inbox/sources', { channel: 'email', account: 'mirror@example.com', connector: 'google-mirror' })).body.source;
  const m = (ext: string, mine = false) => ({ ext, people: ['Ann'], messages: [{ id: `${ext}a`, from: mine ? 'Me' : 'Ann', fromMe: mine, at: 10, text: 'Hi' }], ...(mine ? { mine: true } : {}) });
  assert.deepEqual(sync.syncSources(inbox.readInbox(null).sources).find((x) => x.id === src.id)!.known, []);
  const now = Date.now();
  // A thread found in the Gmail inbox by the mirror is history (no session); one the person wrote last waits (Handled).
  const r = sync.applyResults(null, [{ id: src.id, ok: true, cursor: '1', threads: [m('a'), { ...m('b'), history: true }, { ...m('c', true), history: true }], inbox: ['a', 'b', 'c'], unread: ['a'], inboxComplete: true, unreadComplete: true }], now);
  const th = (ext: string) => inbox.readInbox(null).threads.find((t) => t.source === src.id && t.ext === ext)!;
  assert.deepEqual(r.map((x) => x.id), [th('a').id], 'only the really new message gets a session');
  assert.equal(th('c').state, 'handled');
  assert.deepEqual([th('a').unread, th('b').unread], [true, false], 'read state follows Gmail');
  assert.deepEqual(sync.syncSources(inbox.readInbox(null).sources, inbox.readInbox(null).threads).find((x) => x.id === src.id)!.known!.sort(), ['a', 'b', 'c']);
  // Archived in Gmail: Done here. Moved back into the Gmail inbox: open again. A list that is not whole archives nothing.
  inbox.applyMirror(null, src.id, { inbox: ['a'], unread: [], complete: false }, now);
  assert.notEqual(th('b').state, 'done');
  inbox.applyMirror(null, src.id, { inbox: ['a'], unread: [], complete: true }, now);
  assert.deepEqual([th('b').state, th('c').state, th('a').unread], ['done', 'done', false]);
  inbox.applyMirror(null, src.id, { inbox: ['a', 'b'], unread: ['b'], complete: true }, now);
  assert.deepEqual([th('b').state, th('b').unread], ['needs', true]);
  inbox.applyMirror(null, src.id, { inbox: ['a', 'b'], unread: [], complete: true, unreadComplete: false }, now);
  assert.equal(th('b').unread, true, 'a cut unread list changes no read state');
  // Right after Taskdesk changed it in Gmail, an older list does not undo it.
  inbox.markMirrored(null, th('b').id, now);
  await api('POST', `/api/inbox/threads/${th('b').id}`, { state: 'done' });
  inbox.applyMirror(null, src.id, { inbox: ['a', 'b'], unread: [], complete: true }, now + 1000);
  assert.equal(th('b').state, 'done');
});

test('backlog: open conversations without an agent get a turn, newest first, FYI as triage, within MAX_SESSIONS', async () => {
  for (const t of inbox.readInbox(null).threads) if (t.state !== 'done' || t.researching) inbox.updateThread(null, t.id, { state: 'done', researching: false }, 'person');
  const src = (await api('POST', '/api/inbox/sources', { channel: 'email', account: 'backlog@example.com', connector: 'google-backlog' })).body.source;
  const T = 9e12;
  const mk = (ext: string, at: number, state?: string) => inbox.upsertThread(null, { source: src.id, ext, people: ['A'], ...(state ? { state } : {}), messages: [{ id: ext, from: 'A', fromMe: false, at, text: 'x' }] });
  const ids = Array.from({ length: sync.MAX_SESSIONS + 2 }, (_, i) => mk(`b${i}`, T + i).id);
  const fyi = mk('bf', T + 500, 'fyi').id;
  mk('bd', T + 600, 'done');
  const out = sync.backlogOf(null, 1);
  assert.equal(out.length, sync.MAX_SESSIONS - 1);
  assert.deepEqual(out[0], { id: fyi, triage: true });
  assert.deepEqual(out[1], { id: ids.at(-1) });
  inbox.markResearching(null, ids[0], true);
  assert.equal(sync.backlogOf(null, 0).length, sync.MAX_SESSIONS - 1, 'a turn still researching takes a place');
});

test('answered: a reply in one Slack thread of a DM does not close the DM', () => {
  const at = (n: number) => n * 1000;
  const m = (id: string, n: number, fromMe = false, reply?: string) => ({ id, from: fromMe ? 'Me' : 'J', fromMe, at: at(n), text: 'x', reply });
  // J asks (k), I answer in its thread; later J posts two FYIs top-level, then I write once more in k's thread.
  const dm = [m('k', 1), m('r1', 2, true, 'k'), m('f1', 3), m('f2', 4), m('r2', 5, true, 'k')];
  assert.equal(inbox.isAnswered({ messages: dm }), false, 'the top-level FYIs are still unanswered');
  assert.equal(inbox.isAnswered({ messages: [...dm, m('t', 6, true)] }), true, 'a later top-level message answers them');
  assert.equal(inbox.isAnswered({ messages: [m('k', 1), m('r1', 2, true, 'k')] }), true, 'a thread reply answers its root');
  assert.equal(inbox.isAnswered({ messages: [m('k', 1), m('r1', 2, true, 'k'), m('r3', 3, false, 'k')] }), false, 'the other side wrote last in the thread');
  // Email: no reply fields, the newest message decides.
  assert.equal(inbox.isAnswered({ messages: [m('a', 1), m('b', 2, true)] }), true);
  assert.equal(inbox.isAnswered({ messages: [m('a', 1), m('b', 2, true), m('c', 3)] }), false);
  assert.equal(inbox.isAnswered({ messages: [m('a', 1)] }), false);
  // A ready draft newer than my last message: a reply is still due.
  assert.equal(inbox.isAnswered({ messages: [m('a', 1), m('b', 2, true)], draft: { text: 'y', at: at(3), by: 'agent', state: 'ready' } as never }), false);
});

test('answered: a conversation the person wrote last leaves the Inbox, and comes back when the other side writes', async () => {
  const src = (await api('POST', '/api/inbox/sources', { channel: 'email', account: 'answered@example.com', connector: 'google-answered' })).body.source;
  const mine = inbox.upsertThread(null, { source: src.id, ext: 'a1', people: ['A'], messages: [{ id: 'a1-1', from: 'A', at: 1000, text: 'hi' }, { id: 'a1-2', from: 'Me', fromMe: true, at: 2000, text: 'hello' }] }).id;
  const theirs = inbox.upsertThread(null, { source: src.id, ext: 'a2', people: ['A'], messages: [{ id: 'a2-1', from: 'A', at: 3000, text: 'question?' }] }).id;
  const closed = inbox.answeredToDone(null).map((t) => t.id);
  assert.ok(closed.includes(mine));
  assert.ok(!closed.includes(theirs));
  const get = (id: string) => inbox.readInbox(null).threads.find((t) => t.id === id)!;
  assert.equal(get(mine).state, 'done');
  assert.notEqual(get(theirs).state, 'done');
  assert.deepEqual(inbox.answeredToDone(null).map((t) => t.id).filter((id) => id === mine), [], 'once');
  inbox.upsertThread(null, { source: src.id, ext: 'a1', messages: [{ id: 'a1-3', from: 'A', at: 4000, text: 'and then?' }] });
  assert.equal(get(mine).state, 'needs');
});

test('an Inbox conversation\'s session shows in the lists only once the person wrote in it', async () => {
  const { isHiddenTask } = await import('./store.ts');
  assert.equal(isHiddenTask({ channel: 'inbox' }), true);
  assert.equal(isHiddenTask({ channel: 'inbox', listed: true }), false);
  assert.equal(isHiddenTask({ channel: 'whatsapp', listed: true }), true);
  assert.equal(isHiddenTask({}), false);
});

test('a message the agent sent itself shows at once, and the channel\'s own copy replaces it later', async () => {
  const src = inbox.readInbox(null).sources[0];
  const r = await api('POST', '/api/inbox/threads', { source: src.id, ext: 'self-sent', messages: [{ id: 'q1', from: 'Ann', at: Date.now() - 60_000, text: 'Got a key for me?' }] }, agentCtx);
  const id = r.body.id;
  await api('POST', `/api/inbox/threads/${id}`, { waits: 'Ann needs a key' }, agentCtx);
  // No draft: the agent reports what it sent; without text it is refused.
  assert.equal((await api('POST', `/api/inbox/threads/${id}/sent`, {}, agentCtx)).status, 400);
  const sent = await api('POST', `/api/inbox/threads/${id}/sent`, { text: 'hey, here it is:\n[key]  :)' }, agentCtx);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.state, 'handled');
  assert.equal(sent.body.waits, undefined);
  assert.equal(sent.body.messages.at(-1).fromMe, true);
  assert.match(sent.body.messages.at(-1).id, /^sent-/);
  // The sync reads Slack's copy (its ts as id, other spacing): one message stays, with the real id.
  await api('POST', '/api/inbox/threads', { source: src.id, ext: 'self-sent', messages: [{ id: '1796771357.070039', from: 'Tim', fromMe: true, at: Date.now(), text: 'hey, here it is: [key] :)' }] }, agentCtx);
  const full = (await api('GET', `/api/inbox/threads/${id}`)).body;
  assert.deepEqual(full.messages.map((m: any) => m.id), ['q1', '1796771357.070039']);
  // With its id given, the same message is never added twice.
  await api('POST', `/api/inbox/threads/${id}/sent`, { text: 'again', messageId: '1796771357.070039' }, agentCtx);
  assert.equal((await api('GET', `/api/inbox/threads/${id}`)).body.messages.length, 2);
});

test('isSentCopy: only a recorded send with the same words, close in time', () => {
  const mine = (id: string, text: string, at = 1_000_000) => ({ id, from: 'Me', fromMe: true, at, text });
  assert.equal(inbox.isSentCopy(mine('sent-1', 'Hallo &amp; danke!'), mine('171.1', 'Hallo & danke')), true);
  assert.equal(inbox.isSentCopy(mine('171.0', 'Hallo'), mine('171.1', 'Hallo')), false, 'a real message is never replaced');
  assert.equal(inbox.isSentCopy(mine('sent-1', 'Hallo'), mine('171.1', 'Hallo du')), false);
  assert.equal(inbox.isSentCopy(mine('sent-1', 'Hallo'), mine('171.1', 'Hallo', 1_000_000 + 20 * 60_000)), false);
});

test('the conversation agent is told to record its own sends', () => {
  const note = inboxThreadNote('Tim', { id: 'x1', people: ['Ann'] }, { id: 's', channel: 'slack', account: 'W', connector: 'slack-w', level: 1, styleState: 'none' });
  assert.match(note, /\/api\/inbox\/threads\/x1\/sent \{"text"/);
  assert.match(note, /unless Tim tells you to/);
});

test('Done by the person puts the conversation\'s session away too; back from Done or a new message brings it back', async () => {
  const src = inbox.readInbox(null).sources[0];
  const r = await api('POST', '/api/inbox/threads', { source: src.id, ext: 'done-archives', messages: [{ id: 'd1', from: 'Ann', at: Date.now(), text: 'Quick question' }] }, agentCtx);
  const id = r.body.id;
  const task = (await api('POST', `/api/inbox/threads/${id}/session`)).body.task;
  assert.ok(task);
  // The agent sorting it to Done leaves its own session alone.
  await api('POST', `/api/inbox/threads/${id}`, { state: 'done' }, agentCtx);
  assert.notEqual(getTask(task)?.status, 'archived');
  await api('POST', `/api/inbox/threads/${id}`, { state: 'needs' });
  // The person's Done archives it.
  await api('POST', `/api/inbox/threads/${id}`, { state: 'done' });
  assert.equal(getTask(task)?.status, 'archived');
  // Back from Done: the same session comes back.
  await api('POST', `/api/inbox/threads/${id}`, { state: 'needs' });
  assert.equal(getTask(task)?.status, 'input');
  // Done again, then a new message: research goes on in the same session, not a new one.
  await api('POST', `/api/inbox/threads/${id}`, { state: 'done' });
  assert.equal(getTask(task)?.status, 'archived');
  const again = await api('POST', `/api/inbox/threads/${id}/research`);
  assert.equal(again.body.task, task);
  assert.notEqual(getTask(task)?.status, 'archived');
  // Done already (the sync puts a conversation the person answered last there): the person's Done still archives it.
  await api('POST', `/api/inbox/threads/${id}`, { state: 'done' }, agentCtx);
  assert.notEqual(getTask(task)?.status, 'archived');
  await api('POST', `/api/inbox/threads/${id}`, { state: 'done' });
  assert.equal(getTask(task)?.status, 'archived');
});

test('a reply that only turns on the person\'s choice gets the likeliest draft, not a wait card; nothing is sent before Send', () => {
  const note = inboxThreadNote('Tim', { id: 'x2', people: ['Ann'] }, undefined, '');
  assert.match(note, /no reason to wait: write the draft for the most likely answer/);
  assert.match(note, /other answer into its \\"note\\"|other answer into its "note"/);
  assert.match(note, /nothing goes out before Tim presses Send/);
  assert.match(note, /cannot answer alone \(a fact only Tim knows, a price, contract or legal promise, missing access\)/);
});

test('a conversation and its session go together: Done and Archive, snooze and Later, both ways', async () => {
  const { pairSessions } = await import('./routes/inbox.ts');
  const { createTask, updateTask } = await import('./store.ts');
  pairSessions();
  const src = (await api('POST', '/api/inbox/sources', { channel: 'telegram', account: 'pair' })).body.source;
  inbox.upsertThread(null, { source: src.id, ext: 'pair1', people: ['Ann'], messages: [{ id: 'pair1a', from: 'Ann', at: 10, text: 'Hi' }] });
  const t = () => inbox.readInbox(null).threads.find((x) => x.ext === 'pair1')!;
  const task = createTask({ prompt: 'x', cwd: dir, channel: 'inbox', title: 'Ann' } as never);
  inbox.linkThreadTask(null, t().id, task.id);
  updateTask(task.id, { status: 'input' }); // seen once

  // Snooze in the Inbox: the session gets the same reminder; removing it removes both.
  const until = Date.now() + 3_600_000;
  await api('POST', `/api/inbox/threads/${t().id}`, { snoozeUntil: until });
  assert.equal(getTask(task.id)!.remindAt, until);
  await api('POST', `/api/inbox/threads/${t().id}`, { snoozeUntil: null });
  assert.equal(getTask(task.id)!.remindAt ?? null, null);

  // Later on the session: the conversation is snoozed to the same time; the reminder fires: both are back.
  const later = Date.now() + 7_200_000;
  updateTask(task.id, { remindAt: later });
  assert.equal(t().snoozeUntil, later);
  updateTask(task.id, { remindAt: null });
  assert.equal(t().snoozeUntil, undefined);
  assert.equal(t().unread, true);

  // Archive on the session: the conversation is Done; Unarchive brings it back.
  updateTask(task.id, { status: 'archived' });
  assert.equal(t().state, 'done');
  updateTask(task.id, { status: 'input' });
  assert.equal(t().state, 'needs');

  // Done in the Inbox archives the session; back from Done brings it back.
  await api('POST', `/api/inbox/threads/${t().id}`, { state: 'done' });
  assert.equal(getTask(task.id)!.status, 'archived');
  await api('POST', `/api/inbox/threads/${t().id}`, { state: 'needs' });
  assert.equal(getTask(task.id)!.status, 'input');

  // Snoozing a Done conversation: the session comes out of the archive with the reminder, the thread stays snoozed.
  await api('POST', `/api/inbox/threads/${t().id}`, { state: 'done' });
  await api('POST', `/api/inbox/threads/${t().id}`, { snoozeUntil: until });
  assert.equal(getTask(task.id)!.remindAt, until);
  assert.equal(t().snoozeUntil, until);
});
