import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { getLive } from '../store.js';

/**
 * Subagents.
 * A subagent is a hidden child bot: same owner and look as its parent, its own context and
 * its own computer screen, hidden from the sidebar. It receives its goal as a bot-to-bot
 * message and reports back to the parent with send_to_bot when done.
 */

export function initSubagents() {
  // Columns `parent_bot_id` and `hidden` are initialized in db.ts (`initDb()`).
}

export async function createSubagent(parentId: string, goal: string, label?: string) {
  const p = await db.queryOne<any>('SELECT * FROM bots WHERE id=?', [parentId]);
  if (!p) throw new Error('parent not found');
  const activeRow = await db.queryOne<{ n: number }>('SELECT COUNT(*)::int AS n FROM bots WHERE parent_bot_id=? AND hidden=1', [parentId]);
  if ((activeRow?.n ?? 0) >= 4) throw new Error('This Bot already has 4 subagents; stop one first.');
  const id = newId('sub');
  const name = `${p.name} · ${(label || goal).replace(/\s+/g, ' ').slice(0, 32)}`;
  const instructions =
    `You are a subagent of ${p.name}, working on one delegated goal:\n${goal}\n\n` +
    `Work independently with your own tools and computer. When you finish (or get blocked), call send_to_bot with bot_name "${p.name}" and a concise result, then stop. Do not message the user directly.` +
    (p.instructions ? `\n\nYour parent's standing instructions:\n${p.instructions}` : '');
  await db.execute(
    `INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,is_primary,effort,parent_bot_id,hidden,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,0,?,?,1,?,?)`,
    [id, p.user_id, name, 'Subagent', `Subagent of ${p.name}`, instructions, p.avatar_shape, p.avatar_color, p.mode, p.effort, parentId, now(), now()],
  );
  return { id, name, parentName: p.name as string, userId: p.user_id as string };
}

export async function listSubagents(parentId: string) {
  const subs = await db.query<any>('SELECT id, name, created_at FROM bots WHERE parent_bot_id=? AND hidden=1 ORDER BY created_at', [parentId]);
  return Promise.all(
    subs.map(async (s) => {
      const last = await db.queryOne<any>("SELECT body FROM rows WHERE bot_id=? AND kind='message' ORDER BY seq DESC LIMIT 1", [s.id]);
      const live = getLive(s.id);
      return {
        id: s.id,
        name: s.name,
        running: live.isRunning,
        activity: live.activity?.kind ?? null,
        lastMessage: last ? String(JSON.parse(last.body).text ?? '').slice(0, 300) : null,
        startedAt: s.created_at,
      };
    }),
  );
}

export async function deleteSubagent(parentId: string, subId: string): Promise<boolean> {
  const s = await db.queryOne<any>('SELECT user_id FROM bots WHERE id=? AND parent_bot_id=?', [subId, parentId]);
  if (!s) return false;
  await db.execute('DELETE FROM screens WHERE bot_id=?', [subId]);
  await db.execute('DELETE FROM bots WHERE id=?', [subId]);
  return true;
}
