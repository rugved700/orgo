import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { appendRow } from '../store.js';

/**
 * Group chats ("rooms").
 * A room is a bot row with kind='room' and a members list. It never runs its own agent loop:
 * a user message is dispatched to the members who should answer (@mentioned ones, else all,
 * capped), each member runs its normal loop with the group context and replies into the room
 * with post_to_group.
 */

const MAX_RESPONDERS = 3;

export function initRooms() {
  // Columns `kind` and `members` are initialized in db.ts (`initDb()`).
}

export async function isRoom(botId: string): Promise<boolean> {
  return (await db.queryOne<any>('SELECT kind FROM bots WHERE id=?', [botId]))?.kind === 'room';
}

export async function roomMembers(roomId: string): Promise<{ id: string; name: string }[]> {
  const r = await db.queryOne<any>('SELECT members FROM bots WHERE id=?', [roomId]);
  const ids: string[] = r?.members ? JSON.parse(r.members) : [];
  if (!ids.length) return [];
  const rows = await db.query<any>(`SELECT id, name FROM bots WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

export async function createRoom(userId: string, name: string, memberIds: string[]): Promise<string> {
  const id = newId('room');
  await db.execute(
    `INSERT INTO bots(id,user_id,name,label,description,avatar_shape,avatar_color,kind,members,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,'room',?,?,?)`,
    [id, userId, name.slice(0, 60), 'Group', `Group chat with ${memberIds.length} Bots`, 'cloud', 'gray', JSON.stringify(memberIds), now(), now()],
  );
  hub.emit(userId, { type: 'roster' });
  return id;
}

/** Called instead of the agent loop when the user posts in a room. */
export async function dispatchRoomMessage(roomId: string, text: string, enqueue: (botId: string, t: any) => void) {
  const room = await db.queryOne<any>('SELECT * FROM bots WHERE id=?', [roomId]);
  const members = await roomMembers(roomId);
  if (!members.length) {
    await appendRow(roomId, 'notice', { type: 'notice', text: 'This group has no Bots yet.', tone: 'warn' });
    return;
  }
  const lower = text.toLowerCase();
  const mentioned = members.filter((m) => lower.includes(`@${m.name.toLowerCase()}`));
  const responders = (mentioned.length ? mentioned : members).slice(0, MAX_RESPONDERS);
  const recent = (await db.query<any>("SELECT body FROM rows WHERE bot_id=? AND generation=? AND kind='message' ORDER BY seq DESC LIMIT 12", [roomId, room.generation]))
    .reverse()
    .map((r) => {
      const b = JSON.parse(r.body);
      return `${b.from?.name ?? (b.role === 'user' ? 'User' : 'Bot')}: ${String(b.text).slice(0, 600)}`;
    })
    .join('\n');
  for (const m of responders) {
    enqueue(m.id, {
      type: 'system',
      text:
        `[Group chat "${room.name}"] Members: ${members.map((x) => x.name).join(', ')}. ` +
        `${mentioned.length ? 'You were @mentioned.' : 'The user addressed the whole group.'}\n` +
        `Recent group messages:\n${recent}\n\n` +
        `Reply to the group by calling post_to_group with group_name "${room.name}" (use your tools first if the request needs real work). ` +
        `Keep it short and don't repeat what other Bots already said. If you have nothing to add, call stay_silent. Do not write a normal reply.`,
    });
  }
}

export async function postToRoom(fromBotId: string, roomName: string, text: string): Promise<string> {
  const from = await db.queryOne<any>('SELECT id, user_id, name FROM bots WHERE id=?', [fromBotId]);
  const room = await db.queryOne<any>("SELECT * FROM bots WHERE user_id=? AND kind='room' AND lower(name)=lower(?)", [from.user_id, roomName.trim()]);
  if (!room) return `No group named "${roomName}".`;
  const members: string[] = room.members ? JSON.parse(room.members) : [];
  if (!members.includes(fromBotId)) return `You're not a member of "${room.name}".`;
  await appendRow(room.id, 'message', { type: 'message', role: 'assistant', text, from: { kind: 'bot', id: from.id, name: from.name } });
  await db.execute('UPDATE bots SET unread = unread + 1 WHERE id=?', [room.id]);
  return 'Posted to the group.';
}
