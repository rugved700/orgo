import { Hono } from 'hono';
import { db, now } from './db.js';
import { hub } from './lib/hub.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { appendRow } from './store.js';
import { roomMembers } from './agent/rooms.js';

/** /api/rooms: group chat membership. A room is a bot row with kind='room'. */
export const roomsApi = new Hono<AuthVars>();
roomsApi.use('*', requireUser);

const ownRoom = (userId: string, id: string) =>
  db.queryOne<any>("SELECT * FROM bots WHERE id=? AND user_id=? AND kind='room'", [id, userId]);

roomsApi.get('/:id/members', async (c) => {
  const room = await ownRoom(c.get('user').id, c.req.param('id'));
  if (!room) return c.json({ error: 'not found' }, 404);
  const rawMembers = await roomMembers(room.id);
  const members = await Promise.all(
    rawMembers.map(async (m) => {
      const b = await db.queryOne<any>('SELECT id, name, label, avatar_shape, avatar_color FROM bots WHERE id=?', [m.id]);
      return { id: b.id, name: b.name, label: b.label, avatarShape: b.avatar_shape, avatarColor: b.avatar_color };
    }),
  );
  return c.json({ members });
});

/** Create a group from the UI: { name, botIds[] }. */
roomsApi.post('/', async (c) => {
  const user = c.get('user');
  const { name, botIds } = await c.req.json<{ name: string; botIds: string[] }>();
  const valid: string[] = [];
  for (const id of botIds ?? []) {
    if (await db.queryOne("SELECT 1 FROM bots WHERE id=? AND user_id=? AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0", [id, user.id])) {
      valid.push(id);
    }
  }
  if (!name?.trim() || valid.length < 2) return c.json({ error: 'A group needs a name and at least 2 Bots.' }, 400);
  const { createRoom } = await import('./agent/rooms.js');
  const id = await createRoom(user.id, name.trim(), [...new Set(valid)]);
  return c.json({ id });
});

roomsApi.put('/:id/members', async (c) => {
  const user = c.get('user');
  const room = await ownRoom(user.id, c.req.param('id'));
  if (!room) return c.json({ error: 'not found' }, 404);
  const { botIds } = await c.req.json<{ botIds: string[] }>();
  const before = new Set((await roomMembers(room.id)).map((m) => m.id));
  const checked: string[] = [];
  for (const id of botIds ?? []) {
    if (await db.queryOne("SELECT 1 FROM bots WHERE id=? AND user_id=? AND COALESCE(kind,'agent')<>'room'", [id, user.id])) {
      checked.push(id);
    }
  }
  const next = [...new Set(checked)];
  await db.execute('UPDATE bots SET members=?, description=?, updated_at=? WHERE id=?', [JSON.stringify(next), `Group chat with ${next.length} Bots`, now(), room.id]);
  const name = async (id: string) => (await db.queryOne<any>('SELECT name FROM bots WHERE id=?', [id]))?.name ?? id;
  const added = await Promise.all(next.filter((id) => !before.has(id)).map(name));
  const removed = await Promise.all([...before].filter((id) => !next.includes(id)).map(name));
  if (added.length || removed.length) {
    await appendRow(room.id, 'event', { type: 'event', event: 'bot-message', text: [added.length ? `${added.join(', ')} joined` : '', removed.length ? `${removed.join(', ')} left` : ''].filter(Boolean).join(' · ') });
  }
  hub.emit(user.id, { type: 'roster' });
  return c.json({ ok: true, members: next });
});
