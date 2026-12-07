import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { appendHistory, appendRow, emitBot, getBotRow, getRow, loadHistory, setLive, updateRow } from '../store.js';
import type { MessageBody, ToolCallBody } from '../types.js';
import { composioTools, toolkitInfo } from '../composio.js';
import { systemPrompt } from './prompt.js';
import { repairHistory } from './history.js';
import { maybeCompact, noteUsage } from './memory.js';
import { streamChatCompletion, toChatMessages, toChatTools } from './llm.js';
import { activityFor, functionSchemas, humanizeSlug, policyFor, runComposioTool, toolMap, type ToolCtx, type ToolResult } from './tools.js';

export type Trigger =
  | { type: 'user'; text: string }
  | { type: 'routine'; routineId: string; name: string; prompt: string }
  | { type: 'bot'; fromBotId: string; fromName: string; text: string; depth: number }
  | { type: 'system'; text: string }
  | { type: 'resume' };

interface PendingState {
  /** function_call items still to process, in order. */
  calls: { call_id: string; name: string; arguments: string; rowSeq: number }[];
  /** outputs already produced for this batch. */
  outputs: any[];
  approvalId: string;
  depth: number;
}

const MAX_STEPS = 60;
const KEEP_IMAGES = 3;

// ---------- per-bot serial queue ----------

const queues = new Map<string, Promise<void>>();
const aborts = new Map<string, AbortController>();

export function enqueue(botId: string, trigger: Trigger) {
  const prev = queues.get(botId) ?? Promise.resolve();
  const next = prev.then(() => runTurn(botId, trigger)).catch((e) => console.error('[agent] turn failed', botId, e));
  queues.set(botId, next);
  next.finally(() => { if (queues.get(botId) === next) queues.delete(botId); });
}

export function interrupt(botId: string) {
  aborts.get(botId)?.abort();
}

/** Run a job in the bot's serial queue, after any running turn (e.g. a manual compaction). */
export function runInBotQueue<T>(botId: string, job: () => Promise<T>): Promise<T> {
  const prev = queues.get(botId) ?? Promise.resolve();
  const result = prev.then(job);
  const next = result.then(() => {}, () => {});
  queues.set(botId, next);
  next.finally(() => { if (queues.get(botId) === next) queues.delete(botId); });
  return result;
}

export const isBotBusy = (botId: string) => queues.has(botId);

async function enqueueBotMessage(fromBotId: string, toBotId: string, text: string, depth: number) {
  const from = await getBotRow(fromBotId);
  await appendRow(toBotId, 'message', { type: 'message', role: 'user', text, from: { kind: 'bot', id: fromBotId, name: from.name } });
  enqueue(toBotId, { type: 'bot', fromBotId, fromName: from.name, text, depth });
}

// ---------- history helpers ----------

/** Keep only the most recent screenshots inline; older ones become a short caption. */
function pruneImages(items: any[]): any[] {
  let seen = 0;
  const out = [...items];
  for (let i = out.length - 1; i >= 0; i--) {
    const it = out[i];
    const content = it?.type === 'function_call_output' ? it.output : it?.role === 'user' ? it.content : null;
    if (!Array.isArray(content)) continue;
    if (!content.some((c: any) => c?.type === 'input_image')) continue;
    seen++;
    if (seen > KEEP_IMAGES) {
      const replaced = content.map((c: any) => (c?.type === 'input_image' ? { type: 'input_text', text: '[older screenshot omitted]' } : c));
      out[i] = it.type === 'function_call_output' ? { ...it, output: replaced } : { ...it, content: replaced };
    }
  }
  return out;
}

function triggerItem(t: Trigger): any | null {
  switch (t.type) {
    case 'user': return { role: 'user', content: t.text };
    case 'routine': return { role: 'user', content: `[Routine "${t.name}" is running now. Do this:]\n${t.prompt}` };
    case 'bot': return { role: 'user', content: `[Message from ${t.fromName}, another Bot on the team. Reply to them with send_to_bot if they asked you something.]\n${t.text}` };
    case 'system': return { role: 'user', content: `[System notice] ${t.text}` };
    case 'resume': return null;
  }
}

// ---------- the turn ----------

async function runTurn(botId: string, trigger: Trigger) {
  const bot = await getBotRow(botId);
  if (!bot) return;
  const userId: string = bot.user_id;
  const ctrl = new AbortController();
  aborts.set(botId, ctrl);
  let depth = trigger.type === 'bot' ? trigger.depth : 0;

  const ctx: ToolCtx = { userId, botId, enqueueBotMessage, depth };
  await setLive(botId, { isRunning: true, activity: { kind: 'thinking', since: now() }, awaiting: null, startedAt: now() });

  try {
    // A new user message supersedes any pending approval: deny it.
    const pendingRow = await db.queryOne<any>('SELECT state FROM pending_turns WHERE bot_id=?', [botId]);
    if (pendingRow && trigger.type !== 'resume') {
      const st = JSON.parse(pendingRow.state) as PendingState;
      await finishPending(ctx, st, 'denied-by-new-message');
    }
    if (trigger.type === 'resume') {
      if (!pendingRow) return;
      const st = JSON.parse(pendingRow.state) as PendingState;
      depth = st.depth;
      const paused = await processCalls(ctx, st);
      if (paused) return;
    } else {
      const item = triggerItem(trigger);
      if (item) await appendHistory(botId, [item]);
    }

    const tools = [
      ...functionSchemas(),
      ...(await composioTools(userId)),
    ];

    let nudges = 0;
    for (let step = 0; step < MAX_STEPS; step++) {
      if (ctrl.signal.aborted) throw new Error('interrupted');
      const result = await callModel(ctx, tools, ctrl.signal);
      await appendHistory(botId, result.output);
      const calls = result.output.filter((o: any) => o.type === 'function_call');
      if (!calls.length) {
        const msgText = String(result.output.find((o: any) => o.role === 'assistant')?.content ?? '').trim();
        const looksIncomplete = (!msgText && step > 0) || (msgText.length < 300 && /\b(let me|i'll|i will|now i'll|going to)\b/i.test(msgText));
        if (looksIncomplete && nudges < 3 && step < MAX_STEPS - 1) {
          nudges++;
          await appendHistory(botId, [{ role: 'user', content: 'Continue with the next tool call now. Do not stop to narrate.' }]);
          continue;
        }
        break;
      }

      const st: PendingState = {
        calls: await Promise.all(
          calls.map(async (c: any) => {
            const act = activityFor(c.name);
            const row = await appendRow(botId, 'tool-call', { type: 'tool-call', callId: c.call_id, name: c.name, label: act.label, status: 'running', args: safeParse(c.arguments) } satisfies ToolCallBody);
            return { call_id: c.call_id, name: c.name, arguments: c.arguments, rowSeq: row.seq };
          }),
        ),
        outputs: [],
        approvalId: '',
        depth,
      };
      const paused = await processCalls(ctx, st);
      if (paused) return;
      if (st.outputs.some((o: any) => o.__endTurn)) break;
    }
  } catch (e: any) {
    const msg = ctrl.signal.aborted ? 'Stopped.' : `Something went wrong: ${e?.message ?? e}`;
    await appendRow(botId, 'notice', { type: 'notice', text: msg, tone: ctrl.signal.aborted ? 'info' : 'error' });
    if (!ctrl.signal.aborted) console.error('[agent]', e);
  } finally {
    aborts.delete(botId);
    const stillPending = await db.queryOne('SELECT 1 FROM pending_turns WHERE bot_id=?', [botId]);
    if (!stillPending) await setLive(botId, { isRunning: false, activity: null, awaiting: null, startedAt: null });
    await emitBot(botId);
  }
}

/** Run function calls in order. Returns true if the turn paused for approval. */
async function processCalls(ctx: ToolCtx, st: PendingState): Promise<boolean> {
  const { botId, userId } = ctx;
  while (st.calls.length) {
    const c = st.calls[0];
    const args = safeParse(c.arguments) ?? {};
    const row = await getRow(botId, c.rowSeq);
    const body = (row?.body ?? {}) as ToolCallBody;

    // Was this call just approved/denied?
    const ap = st.approvalId ? await db.queryOne<any>('SELECT * FROM approvals WHERE id=?', [st.approvalId]) : null;
    let decision = (await policyFor(userId, c.name, args)).decision;
    if (ap && ap.call_id === c.call_id) {
      if (ap.status === 'pending') return true;
      decision = ap.status === 'denied' ? 'block' : 'allow';
      st.approvalId = '';
    } else if (decision === 'ask') {
      const pol = await policyFor(userId, c.name, args);
      const approvalId = newId('apr');
      const tk = pol.toolkit ? await toolkitInfo(pol.toolkit) : undefined;
      const botRow = await getBotRow(botId);
      const card = await appendRow(botId, 'card', {
        type: 'card', card: 'approval', approvalId, title: `Allow ${botRow.name} to ${pol.title.split(': ')[1] ?? pol.title}?`,
        detail: describeArgs(args), tool: pol.key, toolkit: pol.toolkit, toolkitName: tk?.name, logo: tk?.logo, args, status: 'pending',
      });
      await db.execute('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES (?,?,?,?,?,?,?)', [approvalId, botId, card.seq, c.call_id, pol.key, 'pending', now()]);
      await updateRow(botId, c.rowSeq, { ...body, status: 'awaiting-approval' });
      st.approvalId = approvalId;
      await db.execute(
        'INSERT INTO pending_turns(bot_id,state) VALUES (?,?) ON CONFLICT(bot_id) DO UPDATE SET state=excluded.state',
        [botId, JSON.stringify(st)],
      );
      await setLive(botId, { isRunning: false, activity: { kind: 'waiting_for_you', since: now() }, awaiting: { reason: humanizeSlug(pol.key), since: now() } });
      hub.emit(userId, { type: 'tasks', botId });
      return true;
    }

    let res: ToolResult;
    if (decision === 'block') {
      res = { output: 'The user declined this action. Do not retry it. Find another way, or tell the user what you could not do.', summary: 'Not allowed' };
      await updateRow(botId, c.rowSeq, { ...body, status: 'denied', summary: 'Not allowed' });
    } else {
      const act = activityFor(c.name);
      const pol = await policyFor(userId, c.name, args);
      const detail = c.name === 'send_to_bot' ? String(args.bot_name ?? '') : !toolMap.has(c.name) && pol.toolkit ? (await toolkitInfo(pol.toolkit))?.name ?? pol.toolkit : undefined;
      await setLive(botId, { isRunning: true, activity: { kind: c.name === 'send_to_bot' ? 'messaging_named' : act.kind, detail, since: now() }, awaiting: null });
      try {
        const impl = toolMap.get(c.name);
        res = impl ? await impl.impl(args, { ...ctx, depth: st.depth }) : await runComposioTool(ctx, c.name, args);
        await updateRow(botId, c.rowSeq, { ...body, status: 'done', summary: res.summary });
      } catch (e: any) {
        res = { output: `Tool error: ${e?.message ?? e}` };
        await updateRow(botId, c.rowSeq, { ...body, status: 'error', summary: String(e?.message ?? e).slice(0, 200) });
      }
    }
    const out: any = { type: 'function_call_output', call_id: c.call_id, output: res.output };
    st.outputs.push(res.endTurn ? { ...out, __endTurn: true } : out);
    st.calls.shift();
  }
  // Batch complete: persist outputs (strip internal markers).
  await appendHistory(botId, st.outputs.map(({ __endTurn, ...o }: any) => o));
  await db.execute('DELETE FROM pending_turns WHERE bot_id=?', [botId]);
  await setLive(botId, { isRunning: true, activity: { kind: 'thinking', since: now() }, awaiting: null });
  return false;
}

/** When a new message arrives while an approval is pending, close the batch with denials. */
async function finishPending(ctx: ToolCtx, st: PendingState, _reason: string) {
  const { botId } = ctx;
  if (st.approvalId) {
    const ap = await db.queryOne<any>('SELECT * FROM approvals WHERE id=?', [st.approvalId]);
    if (ap?.status === 'pending') {
      await db.execute("UPDATE approvals SET status='expired', resolved_at=? WHERE id=?", [now(), ap.id]);
      const card = await getRow(botId, ap.row_seq);
      if (card && card.body.type === 'card' && card.body.card === 'approval') await updateRow(botId, ap.row_seq, { ...card.body, status: 'expired' });
    }
  }
  for (const c of st.calls) {
    st.outputs.push({ type: 'function_call_output', call_id: c.call_id, output: 'Skipped: the user sent a new message before approving this. Do not retry unless they ask.' });
    const row = await getRow(botId, c.rowSeq);
    if (row) await updateRow(botId, c.rowSeq, { ...(row.body as ToolCallBody), status: 'denied', summary: 'Skipped' });
  }
  await appendHistory(botId, st.outputs.map(({ __endTurn, ...o }: any) => o));
  await db.execute('DELETE FROM pending_turns WHERE bot_id=?', [botId]);
}

// ---------- model call with streaming into a message row ----------

function stripThoughtChannels(raw: string): string {
  return raw
    .replace(/<\|channel>thought[\s\S]*?<channel\|>/g, '')
    .replace(/<\|channel>thought[\s\S]*$/g, '')
    .trimStart();
}

async function callModel(ctx: ToolCtx, tools: any[], signal: AbortSignal): Promise<{ output: any[] }> {
  const { botId, userId } = ctx;
  // Runs inside the bot's serial queue, so compaction can't race a turn.
  const rawHistory = await loadHistory(botId);
  const history = await maybeCompact(botId, rawHistory).catch(() => rawHistory);
  // The model is only called when no approval is pending, so every orphaned call can be repaired.
  const messages = toChatMessages(await systemPrompt(userId, botId), pruneImages(repairHistory(history)));
  let chatTools = toChatTools(tools);

  let streamRes: Awaited<ReturnType<typeof streamChatCompletion>>;
  try {
    streamRes = await streamChatCompletion(messages, chatTools, { signal });
  } catch (e: any) {
    // If a Composio tool schema is rejected, retry with only our own tools.
    if (e?.status === 400 && tools.length > functionSchemas().length) {
      console.warn('[agent] 400 with composio tools, retrying without:', e?.message);
      chatTools = toChatTools(functionSchemas());
      streamRes = await streamChatCompletion(messages, chatTools, { signal });
    } else throw e;
  }

  let msgSeq: number | null = null;
  let rawText = '';
  let lastFlush = 0;
  let promptTokens = 0;
  const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();

  const flush = async (streaming: boolean, visible: string) => {
    const b: MessageBody = { type: 'message', role: 'assistant', text: visible, streaming };
    if (msgSeq === null) msgSeq = (await appendRow(botId, 'message', b)).seq;
    else await updateRow(botId, msgSeq, b);
    lastFlush = Date.now();
  };

  for await (const chunk of streamRes.stream as AsyncIterable<any>) {
    if (chunk.usage?.prompt_tokens) promptTokens = chunk.usage.prompt_tokens;
    const delta = chunk.choices?.[0]?.delta;
    if (!delta) continue;

    if (delta.content) {
      rawText += delta.content;
      const visible = stripThoughtChannels(rawText);
      if (visible) {
        if (msgSeq === null) await setLive(botId, { activity: { kind: 'working', since: now() } });
        if (msgSeq === null || Date.now() - lastFlush > 120) await flush(true, visible);
      }
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        const cur = toolCalls.get(idx) ?? { id: tc.id ?? newId('call'), name: '', arguments: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.arguments += tc.function.arguments;
        toolCalls.set(idx, cur);
      }
    }
  }

  const text = stripThoughtChannels(rawText).trim();
  if (msgSeq !== null) {
    await updateRow(botId, msgSeq, { type: 'message', role: 'assistant', text, streaming: false });
    await db.execute('UPDATE bots SET unread = unread + 1 WHERE id=?', [botId]);
  }
  if (promptTokens) await noteUsage(botId, promptTokens, history.length);

  const output: any[] = [];
  if (text) output.push({ role: 'assistant', content: text });
  for (const [, tc] of [...toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
    output.push({ type: 'function_call', call_id: tc.id, name: tc.name, arguments: tc.arguments || '{}' });
  }
  return { output };
}

// ---------- misc ----------

function safeParse(s: string) {
  try { return JSON.parse(s); } catch { return undefined; }
}

function describeArgs(args: any): string {
  if (!args || typeof args !== 'object') return '';
  const inner = Array.isArray(args.tools) ? args.tools.map((t: any) => t.arguments ?? t.args ?? t) : [args];
  const flat = inner.map((a: any) => Object.entries(a ?? {}).filter(([, v]) => typeof v !== 'object' || v === null).slice(0, 6).map(([k, v]) => `${k}: ${String(v).slice(0, 160)}`).join('\n'));
  return flat.join('\n\n').slice(0, 1200);
}

/** Resolve an approval card from the UI. */
export async function resolveApproval(userId: string, approvalId: string, decision: 'allow' | 'always' | 'deny') {
  const ap = await db.queryOne<any>('SELECT a.*, b.user_id FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE a.id=?', [approvalId]);
  if (!ap || ap.user_id !== userId) throw new Error('not found');
  if (ap.status !== 'pending') return;
  const status = decision === 'deny' ? 'denied' : decision === 'always' ? 'always' : 'allowed';
  await db.execute('UPDATE approvals SET status=?, resolved_at=? WHERE id=?', [status, now(), approvalId]);
  if (decision === 'always') {
    await db.execute(
      "INSERT INTO policies(user_id,tool,mode) VALUES (?,?,'always_allow') ON CONFLICT(user_id,tool) DO UPDATE SET mode='always_allow'",
      [userId, ap.tool],
    );
  }
  const card = await getRow(ap.bot_id, ap.row_seq);
  if (card && card.body.type === 'card' && card.body.card === 'approval') await updateRow(ap.bot_id, ap.row_seq, { ...card.body, status });
  enqueue(ap.bot_id, { type: 'resume' });
}
