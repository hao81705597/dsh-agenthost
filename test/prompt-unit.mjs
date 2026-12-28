// Unit checks for prompt assembly against the real DSH message shapes.
// Run: node test/prompt-unit.mjs
import { buildPrompt, lastUserIndex, reusableSession } from '../lib/model-adapter.js';

let failed = 0;
function check(name, actual, predicate) {
  const ok = predicate(actual);
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) console.log(JSON.stringify(actual));
}
const text = (t) => [{ type: 'text', text: t }];
const human = (id, t) => ({ id, role: 'user', content: text(t), source: { kind: 'user', rpcId: 'r', clientTimeZone: 'Asia/Shanghai' } });
const assistant = (id, t) => ({ id, role: 'assistant', content: text(t), source: { kind: 'model' } });
const reminder = (kind, t) => ({ role: 'user', content: text(t), source: { kind } });
const system = { role: 'system', content: text('SYSTEM PROMPT') };

// Turn 23 shape: human question, then caveman instructions + time reminder.
const turn23 = {
  messages: [
    system,
    human('u1', 'AgentHost 多 Agent 协作这插件新增模型倍率和账号情况'),
    reminder('dsh-caveman-mode', 'Caveman mode: caveman ... every response ...'),
    reminder('time-context', 'Time sampled ... 2026-12-27T12:00:22+08:00'),
  ],
};
const p1 = buildPrompt(turn23, false);
check('reminder after human is not the prompt', p1, (s) => s === 'AgentHost 多 Agent 协作这插件新增模型倍率和账号情况');
check('lastUserIndex picks human', lastUserIndex(turn23.messages), (n) => n === 1);

// Fresh session with earlier history: reminders must not be replayed; order stays chronological.
const turn24 = {
  messages: [
    system,
    human('u1', 'first question'),
    assistant('a1', 'first answer'),
    reminder('time-context', 'TIME REMINDER LEAK'),
    human('u2', 'second question'),
    reminder('dsh-caveman-mode', 'CAVEMAN LEAK'),
    reminder('skill-catalog', 'SKILL CATALOG LEAK'),
  ],
};
const p2 = buildPrompt(turn24, true);
check('history keeps human and assistant text', p2, (s) => s.includes('User: first question') && s.includes('Assistant: first answer'));
check('history excludes injected reminders', p2, (s) => !s.includes('LEAK'));
check('history is chronological', p2, (s) => s.indexOf('User: first question') < s.indexOf('Assistant: first answer') && s.indexOf('Assistant: first answer') < s.indexOf('Current user message:'));
check('current message is last human turn', p2, (s) => s.endsWith('Current user message:\nsecond question'));
check('history excluded when not fresh', buildPrompt(turn24, false), (s) => s === 'second question');

// Compaction checkpoint stays replayable.
const compacted = { messages: [system, { id: 'c1', role: 'user', content: text('<compacted-summary>old stuff</compacted-summary>'), source: { kind: 'compact-checkpoint' } }, human('u3', 'next')] };
check('compaction checkpoint replayed', buildPrompt(compacted, true), (s) => s.includes('old stuff') && s.endsWith('Current user message:\nnext'));

// Auxiliary one-shot without source or session: plain text passthrough.
check('one-shot without source', buildPrompt({ messages: [{ role: 'user', content: text('summarize this') }] }, false), (s) => s === 'summarize this');
check('empty request throws', (() => { try { buildPrompt({ messages: [system] }, false); return 'no-throw'; } catch (e) { return e.message; } })(), (s) => s.includes('当前请求没有可发送的文本内容'));

// Newest-first budget: long history keeps recent turns and drops the oldest.
const recent = [];
for (let i = 0; i < 6; i += 1) recent.push(assistant(`a${i + 2}`, `RECENT${i} ` + 'y'.repeat(3500)));
const long = { messages: [system, human('old', 'OLD ' + 'x'.repeat(5000)), ...recent, human('now', 'question')] };
check('budget favors recent turns', buildPrompt(long, true), (s) => s.includes('RECENT5') && s.includes('RECENT4') && !s.includes('OLD ') && !s.includes('... [truncated 1') && s.endsWith('Current user message:\nquestion'));
const tiny = { messages: [system, human('a', 'A'.repeat(500)), assistant('b', 'B'.repeat(3500)), assistant('c', 'C'.repeat(3500)), assistant('d', 'D'.repeat(3500)), assistant('e', 'E'.repeat(3500)), assistant('f', 'F'.repeat(3500)), human('now', 'question')] };
check('budget exhaustion never yields negative clip', buildPrompt(tiny, true), (s) => !/truncated -\d/.test(s));

// Session reuse: only the turn right before the current one, with no other human turn in between.
const convo = [system, human('u1', 'one'), assistant('a1', 'ans1'), human('u2', 'two'), assistant('a2', 'ans2'), reminder('time-context', 'tick'), human('u3', 'three')];
check('reuse after previous answered turn', reusableSession(convo, 6, 'u2'), (v) => v === true);
check('no reuse when another human turn intervened', reusableSession(convo, 6, 'u1'), (v) => v === false);
check('no reuse when answered turn is gone', reusableSession(convo, 6, 'u-gone'), (v) => v === false);
check('no reuse when mapping points at current turn', reusableSession(convo, 6, 'u3'), (v) => v === false);
check('no reuse without human turn', reusableSession([system, reminder('time-context', 'tick')], -1, 'u1'), (v) => v === false);
check('reuse when only reminders sit between', reusableSession([system, human('u1', 'one'), assistant('a1', 'ans'), reminder('time-context', 'tick'), human('u2', 'two')], 4, 'u1'), (v) => v === true);

console.log(failed ? `FAILED ${failed}` : 'ALL PASS');
process.exit(failed ? 1 : 0);
