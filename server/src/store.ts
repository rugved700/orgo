import { db, now, withTransaction, type DbClient } from './db.js';
import { hub } from './lib/hub.js';
import type { Bot, LiveState, Row, RowBody, RowKind, Routine, Task } from './types.js';
import { Cron } from 'croner';

// ---------- bots ----------

export async function toBot(r: any): Promise<Bot> {
  const last = await db.queryOne<any>(
    "SELECT body, created_at FROM rows WHERE bot_id=? AND generation=? AND kind IN ('message','card','event') ORDER BY seq DESC LIMIT 1",
    [r.id, r.generation],
  );
  let lastPreview: string | null = null;
  if (last) {
    const b = JSON.parse(last.body) as RowBody;
    lastPreview =
      b.type === 'message' ? b.text : b.type === 'card' ? (b.card === 'approval' ? `Waiting for you: ${b.title}` : b.card === 'question' ? b.question : b.card === 'connect' ? `Connect ${b.toolkitName}` : 'Draft') : b.type === 'event' ? b.text : null;
  }
  return {
    id: r.id,
    name: r.name,
    label: r.label,
    description: r.description,
    instructions: r.instructions,
    avatarShape: r.avatar_shape,
    avatarColor: r.avatar_color,
    mode: r.mode,
    isPrimary: !!r.is_primary,
    kind: r.kind === 'room' ? 'room' : 'agent',
    pinned: !!r.pinned,
    effort: r.effort,
    voice: r.voice ?? 'luna',
    voiceSpeed: r.voice_speed ?? 1,
    voiceLanguage: r.voice_language ?? 'auto',
    generation: r.generation,
    unread: r.unread,
    lastPreview: lastPreview ? lastPreview.slice(0, 140) : null,
    lastActivityAt: last?.created_at ?? r.updated_at,
    createdAt: r.created_at,
  };
}

export const getBotRow = (id: string) => db.queryOne<any>('SELECT * FROM bots WHERE id=?', [id]);
export async function getBot(id: string): Promise<Bot | null> {
  const r = await getBotRow(id);
  return r ? toBot(r) : null;
}
export async function listBots(userId: string): Promise<Bot[]> {
  const rows = await db.query<any>('SELECT * FROM bots WHERE user_id=? AND COALESCE(hidden,0)=0 ORDER BY is_primary DESC, created_at ASC', [userId]);
  return Promise.all(rows.map(toBot));
}

export async function emitBot(botId: string) {
  const r = await getBotRow(botId);
  if (r) hub.emit(r.user_id, { type: 'bot', bot: await toBot(r) });
}

// ---------- rows ----------

function toRow(r: any): Row {
  return { botId: r.bot_id, generation: r.generation, seq: r.seq, updatedSeq: r.updated_seq, kind: r.kind, body: JSON.parse(r.body), createdAt: r.created_at };
}

async function bumpRev(tx: DbClient, botId: string): Promise<number> {
  const row = await tx.queryOne<{ rev: number }>('UPDATE bots SET rev = rev + 1, updated_at=? WHERE id=? RETURNING rev', [now(), botId]);
  return row!.rev;
}

/** Append a new row. Returns its seq. */
export async function appendRow(botId: string, kind: RowKind, body: RowBody): Promise<Row> {
  const { userId, row } = await withTransaction(async (tx) => {
    const b = await tx.queryOne<any>('SELECT user_id, generation, next_seq FROM bots WHERE id=? FOR UPDATE', [botId]);
    const seq = b.next_seq;
    await tx.execute('UPDATE bots SET next_seq = next_seq + 1 WHERE id=?', [botId]);
    const rev = await bumpRev(tx, botId);
    const t = now();
    await tx.execute(
      'INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)',
      [botId, b.generation, seq, rev, kind, JSON.stringify(body), t],
    );
    return { userId: b.user_id as string, row: { botId, generation: b.generation, seq, updatedSeq: rev, kind, body, createdAt: t } as Row };
  });
  hub.emit(userId, { type: 'rows', botId, generation: row.generation, rows: [row] });
  return row;
}

/** Rewrite an existing row's body (e.g. streaming text, card status). */
export async function updateRow(botId: string, seq: number, body: RowBody): Promise<Row | null> {
  const res = await withTransaction(async (tx) => {
    const b = await tx.queryOne<any>('SELECT user_id, generation FROM bots WHERE id=? FOR UPDATE', [botId]);
    const existing = await tx.queryOne<any>('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq=?', [botId, b.generation, seq]);
    if (!existing) return null;
    const rev = await bumpRev(tx, botId);
    await tx.execute('UPDATE rows SET body=?, updated_seq=? WHERE bot_id=? AND generation=? AND seq=?', [JSON.stringify(body), rev, botId, b.generation, seq]);
    return { userId: b.user_id as string, row: { ...toRow(existing), body, updatedSeq: rev } as Row };
  });
  if (!res) return null;
  hub.emit(res.userId, { type: 'rows', botId, generation: res.row.generation, rows: [res.row] });
  return res.row;
}

export async function getRow(botId: string, seq: number): Promise<Row | null> {
  const b = await getBotRow(botId);
  const r = await db.queryOne<any>('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq=?', [botId, b.generation, seq]);
  return r ? toRow(r) : null;
}

export async function listRows(botId: string, opts: { beforeSeq?: number; limit?: number; afterRev?: number } = {}): Promise<Row[]> {
  const b = await getBotRow(botId);
  if (!b) return [];
  if (opts.afterRev !== undefined) {
    const rows = await db.query<any>('SELECT * FROM rows WHERE bot_id=? AND generation=? AND updated_seq>? ORDER BY seq ASC', [botId, b.generation, opts.afterRev]);
    return rows.map(toRow);
  }
  const limit = Math.min(opts.limit ?? 200, 500);
  const rows = opts.beforeSeq
    ? await db.query<any>('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq<? ORDER BY seq DESC LIMIT ?', [botId, b.generation, opts.beforeSeq, limit])
    : await db.query<any>('SELECT * FROM rows WHERE bot_id=? AND generation=? ORDER BY seq DESC LIMIT ?', [botId, b.generation, limit]);
  return rows.reverse().map(toRow);
}

export async function clearConversation(botId: string) {
  const b = await getBotRow(botId);
  await db.execute('UPDATE bots SET generation = generation + 1, next_seq = 1 WHERE id=?', [botId]);
  await db.execute('DELETE FROM pending_turns WHERE bot_id=?', [botId]);
  hub.emit(b.user_id, { type: 'cleared', botId, generation: b.generation + 1 });
}

// ---------- LLM history (Responses API input items) ----------

export async function loadHistory(botId: string): Promise<any[]> {
  const b = await getBotRow(botId);
  const rows = await db.query<any>('SELECT item FROM llm_items WHERE bot_id=? AND generation=? ORDER BY idx ASC', [botId, b.generation]);
  return rows.map((r) => JSON.parse(r.item));
}

export async function appendHistory(botId: string, items: any[]) {
  if (!items.length) return;
  const b = await getBotRow(botId);
  await withTransaction(async (tx) => {
    const maxRow = await tx.queryOne<{ m: number | null }>('SELECT MAX(idx) AS m FROM llm_items WHERE bot_id=? AND generation=?', [botId, b.generation]);
    const start = (maxRow?.m ?? -1) + 1;
    for (let i = 0; i < items.length; i++) {
      await tx.execute('INSERT INTO llm_items(bot_id,generation,idx,item) VALUES (?,?,?,?)', [botId, b.generation, start + i, JSON.stringify(items[i])]);
    }
  });
}

// ---------- live state ----------

const live = new Map<string, LiveState>();

export function getLive(botId: string): LiveState {
  return live.get(botId) ?? { botId, isRunning: false, activity: null, awaiting: null, startedAt: null };
}

export async function setLive(botId: string, patch: Partial<LiveState>) {
  const next = { ...getLive(botId), ...patch, botId };
  live.set(botId, next);
  const b = await getBotRow(botId);
  if (b) hub.emit(b.user_id, { type: 'live', state: next });
}

export async function allLive(userId: string): Promise<LiveState[]> {
  const bots = await listBots(userId);
  return bots.map((b) => getLive(b.id));
}

// ---------- routines / tasks ----------

export function describeCron(expr: string): string {
  const p = expr.trim().split(/\s+/);
  if (p.length !== 5) return expr;
  const [m, h, dom, mon, dow] = p;
  const time = /^\d+$/.test(m) && /^\d+$/.test(h) ? new Date(2000, 0, 1, +h, +m).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : null;
  if (time && dom === '*' && mon === '*' && dow === '*') return `Every day at ${time}`;
  if (time && dom === '*' && mon === '*' && dow === '1-5') return `Weekdays at ${time}`;
  if (time && dom === '*' && mon === '*' && /^[0-6]$/.test(dow)) return `Every ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][+dow]} at ${time}`;
  if (m === '0' && h === '*') return 'Every hour';
  if (/^\*\/\d+$/.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') return `Every ${m.slice(2)} minutes`;
  if (m === '0' && /^\*\/\d+$/.test(h) && dom === '*' && mon === '*' && dow === '*') return `Every ${h.slice(2)} hours`;
  return expr;
}

function describeEventSlug(schedule: string) {
  const words = schedule.slice(6).split('_');
  const app = words.shift() ?? '';
  return `When ${app.charAt(0) + app.slice(1).toLowerCase()}: ${words.join(' ').toLowerCase()}`;
}

export function toRoutine(r: any): Routine {
  let nextRunAt: number | null = null;
  try {
    nextRunAt = r.enabled ? new Cron(r.schedule, { timezone: r.timezone, paused: true }).nextRun()?.getTime() ?? null : null;
  } catch { /* invalid cron */ }
  return {
    id: r.id, botId: r.bot_id, name: r.name, prompt: r.prompt, schedule: r.schedule, timezone: r.timezone,
    enabled: !!r.enabled, nextRunAt, lastRunAt: r.last_run_at, description: r.schedule.startsWith('event:') ? describeEventSlug(r.schedule) : describeCron(r.schedule),
  };
}

export async function listRoutines(botId: string): Promise<Routine[]> {
  const rows = await db.query<any>('SELECT * FROM routines WHERE bot_id=? ORDER BY created_at', [botId]);
  return rows.map(toRoutine);
}

export const toTask = (r: any): Task => ({ id: r.id, botId: r.bot_id, title: r.title, state: r.state, note: r.note, updatedAt: r.updated_at });
export async function listTasks(botId: string): Promise<Task[]> {
  const rows = await db.query<any>('SELECT * FROM tasks WHERE bot_id=? ORDER BY updated_at DESC', [botId]);
  return rows.map(toTask);
}
