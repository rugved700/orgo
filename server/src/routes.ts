import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { db, now } from './db.js';
import { env } from './env.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { createSession, destroySession, requireUser, userFromCookieHeader, type AuthVars } from './lib/auth.js';
import { allLive, appendRow, clearConversation, emitBot, getBot, getBotRow, getRow, listBots, listRoutines, listRows, listTasks, toRoutine, updateRow } from './store.js';
import { enqueue, interrupt, resolveApproval } from './agent/loop.js';
import { computerState, ensureComputer, refreshComputer, suspendComputer } from './computer.js';
import { orgo } from './orgo.js';
import { catalog, connectedToolkits, deleteConnection, disconnect, googleProfile, startConnect, startGoogleLogin, toolkitInfo } from './composio.js';
import { runRoutine, scheduleRoutine, unscheduleRoutine } from './routines.js';
import { deleteEventTrigger } from './triggers.js';
import { dispatchRoomMessage } from './agent/rooms.js';
import { voiceApi } from './voice.js';
import { getFilesClient, isObjectStorageConfigured } from './storage.js';
import { listGatewayModels } from './agent/llm.js';
import type { AvatarColor, AvatarShape, Toolkit } from './types.js';

export const api = new Hono<AuthVars>();

const SHAPES: AvatarShape[] = ['blob', 'pebble', 'bean', 'egg', 'squircle', 'tablet', 'capsule', 'cylinder', 'hex', 'gem', 'crystal', 'wedge', 'shield', 'dome', 'arch', 'cloud', 'teardrop', 'leaf', 'square', 'sparkle', 'clover', 'flower', 'heart', 'house', 'star'];
const COLORS: AvatarColor[] = ['black', 'brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray'];

function hashPick<T>(id: string, list: T[]): T {
  let h = 0x811c9dc5;
  for (const ch of id) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return list[h % list.length];
}

/** JSON that is safe to embed inside an inline <script>: `<` can't close the tag and line separators can't break the statement. */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

async function createBot(userId: string, b: { name: string; label?: string; description?: string; instructions?: string; avatarShape?: string; avatarColor?: string; mode?: string; isPrimary?: boolean }) {
  const id = newId('bot');
  const shape = SHAPES.includes(b.avatarShape as AvatarShape) ? b.avatarShape : hashPick(id, SHAPES.slice(0, 13));
  const color = COLORS.includes(b.avatarColor as AvatarColor) ? b.avatarColor : hashPick(id, COLORS.filter((c) => c !== 'black'));
  await db.execute(
    'INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [id, userId, b.name.trim().slice(0, 60) || 'New Bot', b.label ?? '', b.description ?? '', b.instructions ?? '', shape, color, b.mode === 'teammate' ? 'teammate' : 'personal', b.isPrimary ? 1 : 0, now(), now()],
  );
  hub.emit(userId, { type: 'roster' });
  return (await getBot(id))!;
}

function mayCreateAccount(email: string) {
  const e = email.trim().toLowerCase();
  if (!env.allowedEmails.length) return env.openSignup;
  return env.allowedEmails.some((a) => a === '*' || (a.startsWith('@') ? e.endsWith(a) : e === a));
}

async function findOrCreateUser(email: string, name?: string, preferId?: string) {
  const existing = await db.queryOne<any>('SELECT * FROM users WHERE lower(email)=lower(?)', [email]);
  if (existing) return { id: existing.id as string, isNew: false };
  if (!mayCreateAccount(email)) return null;
  const id = preferId ?? newId('usr');
  await db.execute('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)', [id, email, name ?? email.split('@')[0], now()]);
  await createBot(id, { name: 'Quinn', label: 'Chief of Staff', description: 'Your first stop for anything. Sends a short update at the times you pick and hands work to your other Bots.', avatarShape: 'blob', avatarColor: 'black', isPrimary: true });
  return { id, isNew: true };
}

// ---------- auth ----------

api.get('/auth/me', async (c) => {
  const user = await userFromCookieHeader(c.req.header('cookie'));
  return c.json({ user, devLogin: env.devLogin });
});

// Sign-in attempts are bound to the browser that started them (a short-lived cookie), so a callback URL
// can't be replayed in someone else's browser, and they expire after LOGIN_TTL_MS.
const LOGIN_COOKIE = 'login_attempt';
const LOGIN_TTL_MS = 15 * 60_000;

api.get('/auth/google/start', async (c) => {
  await db.execute('DELETE FROM login_attempts WHERE created_at < ?', [now() - LOGIN_TTL_MS]);
  const attemptId = newId('login');
  const provisional = newId('usr');
  const cb = `${env.serverUrl}/api/auth/google/callback?attempt=${attemptId}`;
  const { redirectUrl, connectedAccountId } = await startGoogleLogin(provisional, cb);
  if (!connectedAccountId) return c.redirect(`${env.appUrl}/?login=failed`);
  await db.execute('INSERT INTO login_attempts(id,provisional_user_id,connected_account_id,created_at) VALUES (?,?,?,?)', [attemptId, provisional, connectedAccountId, now()]);
  setCookie(c, LOGIN_COOKIE, attemptId, { httpOnly: true, secure: env.secureCookies, sameSite: 'Lax', path: '/api/auth/google', maxAge: LOGIN_TTL_MS / 1000 });
  return c.redirect(redirectUrl);
});

api.get('/auth/google/callback', async (c) => {
  const attemptId = c.req.query('attempt') ?? '';
  const boundTo = getCookie(c, LOGIN_COOKIE);
  deleteCookie(c, LOGIN_COOKIE, { path: '/api/auth/google' });
  const attempt = boundTo === attemptId ? await db.queryOne<any>('SELECT * FROM login_attempts WHERE id=?', [attemptId]) : null;
  // Only trust the connected account recorded when this attempt started, never one from the query string.
  const caId: string | undefined = attempt?.connected_account_id ?? undefined;
  const fresh = attempt && now() - attempt.created_at < LOGIN_TTL_MS;
  if (!attempt || !fresh || c.req.query('status') === 'failed' || !caId) return c.redirect(`${env.appUrl}/?login=failed`);
  const returned = c.req.query('connected_account_id');
  if (returned && returned !== caId) return c.redirect(`${env.appUrl}/?login=failed`);
  await db.execute('DELETE FROM login_attempts WHERE id=?', [attempt.id]);
  try {
    const profile = await googleProfile(caId, attempt.provisional_user_id);
    const found = await findOrCreateUser(profile.email, profile.name, attempt.provisional_user_id);
    if (!found) {
      console.warn('[auth] sign-up refused (not in ALLOWED_EMAILS)');
      await deleteConnection(caId);
      return c.redirect(`${env.appUrl}/?login=failed`);
    }
    const { id, isNew } = found;
    // Existing user: the Gmail connection made for sign-in belongs to a throwaway id; remove it.
    if (!isNew && id !== attempt.provisional_user_id) await deleteConnection(caId);
    await createSession(c, id);
    return c.redirect(`${env.appUrl}/`);
  } catch (e: any) {
    console.error('[auth] google callback', e);
    return c.redirect(`${env.appUrl}/?login=failed`);
  }
});

api.post('/auth/dev', async (c) => {
  if (!env.devLogin) return c.json({ error: 'disabled' }, 403);
  const { email, name } = await c.req.json<{ email: string; name?: string }>();
  if (!email?.includes('@')) return c.json({ error: 'email required' }, 400);
  const found = await findOrCreateUser(email, name);
  if (!found) return c.json({ error: 'This email is not allowed to sign up (ALLOWED_EMAILS).' }, 403);
  await createSession(c, found.id);
  return c.json({ ok: true });
});

api.post('/auth/logout', async (c) => { await destroySession(c); return c.json({ ok: true }); });

// everything below requires a session
api.use('/*', async (c, next) => {
  if (c.req.path.startsWith('/api/auth/') || c.req.path.startsWith('/api/apps/callback') || c.req.path === '/api/health') return next();
  return requireUser(c, next);
});

// ---------- events (SSE) ----------

api.get('/events', (c) => {
  const user = c.get('user');
  return streamSSE(c, async (stream) => {
    const queue: string[] = [];
    let wake: (() => void) | null = null;
    const unsub = hub.subscribe(user.id, (ev) => { queue.push(JSON.stringify(ev)); wake?.(); });
    stream.onAbort(() => { unsub(); wake?.(); });
    await stream.writeSSE({ data: JSON.stringify({ type: 'hello', serverTime: now() }) });
    while (!stream.aborted) {
      if (!queue.length) {
        await Promise.race([new Promise<void>((r) => (wake = r)), new Promise((r) => setTimeout(r, 20_000))]);
        wake = null;
        if (!queue.length) { await stream.writeSSE({ data: JSON.stringify({ type: 'ping' }) }); continue; }
      }
      while (queue.length) await stream.writeSSE({ data: queue.shift()! });
    }
    unsub();
  });
});

// ---------- bots ----------

const ownBot = async (userId: string, id: string) => {
  const b = await getBotRow(id);
  return b && b.user_id === userId ? b : null;
};

api.get('/bots', async (c) => c.json({ bots: await listBots(c.get('user').id), live: await allLive(c.get('user').id) }));

api.post('/bots', async (c) => {
  const body = await c.req.json();
  return c.json({ bot: await createBot(c.get('user').id, body) });
});

api.patch('/bots/:id', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const p = await c.req.json();
  const cols: Record<string, string> = { name: 'name', label: 'label', description: 'description', instructions: 'instructions', avatarShape: 'avatar_shape', avatarColor: 'avatar_color', mode: 'mode', effort: 'effort', pinned: 'pinned', voice: 'voice', voiceSpeed: 'voice_speed', voiceLanguage: 'voice_language' };
  for (const [k, col] of Object.entries(cols)) {
    if (p[k] !== undefined) await db.execute(`UPDATE bots SET ${col}=?, updated_at=? WHERE id=?`, [typeof p[k] === 'boolean' ? (p[k] ? 1 : 0) : p[k], now(), b.id]);
  }
  await emitBot(b.id);
  return c.json({ bot: await getBot(b.id) });
});

api.delete('/bots/:id', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  for (const r of await listRoutines(b.id)) await unscheduleRoutine(r.id);
  await db.execute('DELETE FROM screens WHERE bot_id=?', [b.id]);
  await db.execute('DELETE FROM bots WHERE id=?', [b.id]);
  hub.emit(c.get('user').id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/primary', async (c) => {
  const user = c.get('user');
  const b = await ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  await db.execute('UPDATE bots SET is_primary = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE user_id=?', [b.id, user.id]);
  hub.emit(user.id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/read', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  await db.execute('UPDATE bots SET unread=0 WHERE id=?', [b.id]);
  await emitBot(b.id);
  return c.json({ ok: true });
});

// ---------- conversation ----------

api.get('/bots/:id/rows', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const beforeSeq = c.req.query('beforeSeq') ? Number(c.req.query('beforeSeq')) : undefined;
  return c.json({ generation: b.generation, rows: await listRows(b.id, { beforeSeq, limit: Number(c.req.query('limit') ?? 200) }) });
});

api.post('/bots/:id/messages', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { text } = await c.req.json<{ text: string }>();
  if (!text?.trim()) return c.json({ error: 'empty' }, 400);
  const row = await appendRow(b.id, 'message', { type: 'message', role: 'user', text: text.trim() });
  // Group chats dispatch to their member Bots instead of running their own loop.
  if (b.kind === 'room') await dispatchRoomMessage(b.id, text.trim(), enqueue);
  // Any pending question card is answered by a free-text message.
  else enqueue(b.id, { type: 'user', text: text.trim() });
  return c.json({ row });
});

api.post('/bots/:id/interrupt', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  return c.json({ ok: true });
});

api.post('/bots/:id/fresh', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  await clearConversation(b.id);
  await emitBot(b.id);
  return c.json({ ok: true });
});

api.post('/approvals/:id', async (c) => {
  const { decision } = await c.req.json<{ decision: 'allow' | 'always' | 'deny' }>();
  try { await resolveApproval(c.get('user').id, c.req.param('id'), decision); } catch { return c.json({ error: 'not found' }, 404); }
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/answer', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = await getRow(b.id, Number(c.req.param('seq')));
  const { answer } = await c.req.json<{ answer: string }>();
  if (!row || row.body.type !== 'card' || row.body.card !== 'question') return c.json({ error: 'not a question' }, 400);
  await updateRow(b.id, row.seq, { ...row.body, status: 'answered', answer });
  await appendRow(b.id, 'message', { type: 'message', role: 'user', text: answer });
  enqueue(b.id, { type: 'user', text: `[Answer to "${row.body.question}"] ${answer}` });
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/dismiss', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = await getRow(b.id, Number(c.req.param('seq')));
  if (!row || row.body.type !== 'card') return c.json({ error: 'not a card' }, 400);
  const body: any = { ...row.body, status: row.body.card === 'connect' ? 'skipped' : 'dismissed' };
  await updateRow(b.id, row.seq, body);
  if (row.body.card === 'connect') enqueue(b.id, { type: 'system', text: `The user skipped connecting ${row.body.toolkitName}. Continue without it.` });
  return c.json({ ok: true });
});

// ---------- routines / tasks / memories ----------

api.get('/bots/:id/routines', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ routines: await listRoutines(b.id) }) : c.json({ error: 'not found' }, 404);
});

api.patch('/routines/:id', async (c) => {
  const r = await db.queryOne<any>('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?', [c.req.param('id'), c.get('user').id]);
  if (!r) return c.json({ error: 'not found' }, 404);
  const { enabled } = await c.req.json<{ enabled: boolean }>();
  await db.execute('UPDATE routines SET enabled=? WHERE id=?', [enabled ? 1 : 0, r.id]);
  const next = toRoutine(await db.queryOne<any>('SELECT * FROM routines WHERE id=?', [r.id]));
  await (enabled ? scheduleRoutine(next) : unscheduleRoutine(r.id));
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ routine: next });
});

api.post('/routines/:id/run', async (c) => {
  const r = await db.queryOne<any>('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?', [c.req.param('id'), c.get('user').id]);
  if (!r) return c.json({ error: 'not found' }, 404);
  await runRoutine(r.id);
  return c.json({ ok: true });
});

api.delete('/routines/:id', async (c) => {
  const r = await db.queryOne<any>('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?', [c.req.param('id'), c.get('user').id]);
  if (!r) return c.json({ error: 'not found' }, 404);
  await unscheduleRoutine(r.id);
  await deleteEventTrigger(r.id);
  await db.execute('DELETE FROM routines WHERE id=?', [r.id]);
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ ok: true });
});

api.get('/bots/:id/tasks', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ tasks: await listTasks(b.id) }) : c.json({ error: 'not found' }, 404);
});

api.get('/tasks', async (c) => {
  const rows = await db.query<any>('SELECT t.* FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id=? ORDER BY t.updated_at DESC LIMIT 200', [c.get('user').id]);
  return c.json({ tasks: rows.map((r) => ({ id: r.id, botId: r.bot_id, title: r.title, state: r.state, note: r.note, updatedAt: r.updated_at })) });
});

api.get('/bots/:id/memories', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rows = await db.query<any>('SELECT * FROM memories WHERE bot_id=? ORDER BY created_at DESC', [b.id]);
  return c.json({ memories: rows.map((m) => ({ id: m.id, botId: m.bot_id, text: m.text, createdAt: m.created_at })) });
});

api.delete('/memories/:id', async (c) => {
  await db.execute('DELETE FROM memories WHERE id=? AND bot_id IN (SELECT id FROM bots WHERE user_id=?)', [c.req.param('id'), c.get('user').id]);
  return c.json({ ok: true });
});

// ---------- computer ----------

api.get('/computer', async (c) => c.json({ computer: await refreshComputer(c.get('user').id) }));

api.post('/computer/ensure', async (c) => {
  const userId = c.get('user').id;
  ensureComputer(userId).catch((e) => console.warn('[computer] ensure failed', e.message));
  return c.json({ computer: await computerState(userId) });
});

api.post('/computer/suspend', async (c) => {
  await suspendComputer(c.get('user').id);
  return c.json({ computer: await computerState(c.get('user').id) });
});

api.get('/bots/:id/screenshot', async (c) => {
  const user = c.get('user');
  const b = await ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const comp = await db.queryOne<any>("SELECT orgo_id FROM computers WHERE user_id=? AND status='running'", [user.id]);
  const scr = await db.queryOne<any>('SELECT screen_id FROM screens WHERE bot_id=?', [b.id]);
  if (!comp?.orgo_id || !scr) return c.body(null, 204);
  try {
    const s = await orgo.screenshot(comp.orgo_id, scr.screen_id);
    const b64 = s.image.replace(/^data:[^,]+,/, '');
    return c.body(Buffer.from(b64, 'base64'), 200, { 'Content-Type': s.mime_type ?? 'image/jpeg', 'Cache-Control': 'no-store' });
  } catch {
    return c.body(null, 204);
  }
});

// ---------- apps (Composio marketplace) ----------

api.get('/apps', async (c) => {
  const user = c.get('user');
  const search = (c.req.query('search') ?? '').toLowerCase();
  const category = c.req.query('category') ?? '';
  const [all, connected] = await Promise.all([catalog(), connectedToolkits(user.id).catch(() => new Set<string>())]);
  let items: Toolkit[] = all.map((t) => ({ ...t, connected: connected.has(t.slug) }));
  if (search) items = items.filter((t) => t.name.toLowerCase().includes(search) || t.slug.includes(search) || t.description?.toLowerCase().includes(search));
  if (category) items = items.filter((t) => t.categories.some((x) => x.toLowerCase() === category.toLowerCase()));
  const categories = [...new Set(all.flatMap((t) => t.categories))].sort();
  const connectedApps = all.filter((t) => connected.has(t.slug)).map((t) => ({ ...t, connected: true }));
  return c.json({ apps: items.slice(0, Number(c.req.query('limit') ?? 120)), connected: [...connected], connectedApps, categories, total: items.length });
});

api.post('/apps/:slug/connect', async (c) => {
  const user = c.get('user');
  const slug = c.req.param('slug');
  const { botId, seq } = await c.req.json<{ botId?: string; seq?: number }>().catch(() => ({} as any));
  const cb = new URL(`${env.serverUrl}/api/apps/callback`);
  cb.searchParams.set('slug', slug);
  if (botId) cb.searchParams.set('bot', botId);
  if (seq) cb.searchParams.set('seq', String(seq));
  const r = await startConnect(user.id, slug, cb.toString());
  return c.json(r);
});

api.get('/apps/callback', async (c) => {
  const userId = (await userFromCookieHeader(c.req.header('cookie')))?.id ?? '';
  const slug = c.req.query('slug') ?? '';
  // This route is unauthenticated and reflects `slug` into the page, so accept only toolkit-slug shapes.
  if (!/^[a-z0-9_-]{1,64}$/i.test(slug)) return c.text('Invalid app.', 400);
  const botId = c.req.query('bot');
  const seq = Number(c.req.query('seq') ?? 0);
  const ok = c.req.query('status') !== 'failed';
  const userExists = await db.queryOne('SELECT 1 FROM users WHERE id=?', [userId]);
  if (userExists && ok) {
    const connected = await connectedToolkits(userId).catch(() => new Set<string>());
    if (connected.has(slug)) {
      hub.emit(userId, { type: 'connections' });
      // Resume the Bot only for the pending connect card that started this flow, so a replayed or
      // forged callback URL can't start extra (paid) turns.
      const row = botId && seq && (await ownBot(userId, botId)) ? await getRow(botId, seq) : null;
      if (botId && row?.body.type === 'card' && row.body.card === 'connect' && row.body.status === 'pending' && row.body.toolkit === slug) {
        const info = await toolkitInfo(slug);
        await updateRow(botId, row.seq, { ...row.body, status: 'connected' });
        enqueue(botId, { type: 'system', text: `The user connected ${info?.name ?? slug}. Continue with what you were doing.` });
      }
    }
  }
  // Data embedded in an inline <script> must not be able to close the tag, so escape `<` (and U+2028/2029).
  const payload = jsonForScript({ type: 'teammates-connected', slug, ok });
  const target = jsonForScript(new URL(env.appUrl).origin);
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  return c.html(`<!doctype html><meta charset="utf-8"><title>Connected</title><body style="font-family:system-ui;padding:40px;text-align:center">${ok ? 'Connected. You can close this window.' : 'Connection failed.'}<script>try{window.opener&&window.opener.postMessage(${payload},${target})}catch(e){};setTimeout(()=>window.close(),800)</script></body>`);
});

api.delete('/apps/:slug', async (c) => {
  await disconnect(c.get('user').id, c.req.param('slug'));
  hub.emit(c.get('user').id, { type: 'connections' });
  return c.json({ ok: true });
});

api.get('/policies', async (c) => c.json({ policies: await db.query('SELECT tool, mode FROM policies WHERE user_id=?', [c.get('user').id]) }));
api.delete('/policies/:tool', async (c) => {
  await db.execute('DELETE FROM policies WHERE user_id=? AND tool=?', [c.get('user').id, c.req.param('tool')]);
  return c.json({ ok: true });
});

// ---------- Neon Object Storage (uploads) ----------

api.get('/uploads', async (c) => {
  const rows = await db.query<any>('SELECT id, key, filename, content_type, size, created_at FROM uploads WHERE user_id=? ORDER BY created_at DESC LIMIT 100', [c.get('user').id]);
  return c.json({ configured: isObjectStorageConfigured(), uploads: rows });
});

api.post('/uploads', async (c) => {
  if (!isObjectStorageConfigured()) return c.json({ error: 'Object Storage not configured' }, 503);
  const user = c.get('user');
  const form = await c.req.formData().catch(() => null);
  const file = form?.get('file');
  if (!file || !(file instanceof File)) return c.json({ error: 'file field required (multipart/form-data)' }, 400);
  const id = newId('upl');
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'upload.bin';
  const key = `${user.id}/${id}-${safeName}`;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const contentType = file.type || 'application/octet-stream';
  const files = getFilesClient();
  await files.upload(key, bytes, { contentType });
  await db.execute(
    'INSERT INTO uploads(id, user_id, key, filename, content_type, size, created_at) VALUES (?,?,?,?,?,?,?)',
    [id, user.id, key, safeName, contentType, bytes.byteLength, now()],
  );
  const url = await files.url(key, { expiresIn: 3600 });
  return c.json({ id, key, filename: safeName, contentType, size: bytes.byteLength, url });
});

api.get('/uploads/:id/url', async (c) => {
  if (!isObjectStorageConfigured()) return c.json({ error: 'Object Storage not configured' }, 503);
  const row = await db.queryOne<any>('SELECT * FROM uploads WHERE id=? AND user_id=?', [c.req.param('id'), c.get('user').id]);
  if (!row) return c.json({ error: 'not found' }, 404);
  const url = await getFilesClient().url(row.key, { expiresIn: 3600 });
  return c.json({ id: row.id, key: row.key, filename: row.filename, url });
});

api.delete('/uploads/:id', async (c) => {
  if (!isObjectStorageConfigured()) return c.json({ error: 'Object Storage not configured' }, 503);
  const row = await db.queryOne<any>('SELECT * FROM uploads WHERE id=? AND user_id=?', [c.req.param('id'), c.get('user').id]);
  if (!row) return c.json({ error: 'not found' }, 404);
  await getFilesClient().delete(row.key);
  await db.execute('DELETE FROM uploads WHERE id=?', [row.id]);
  return c.json({ ok: true });
});

// ---------- Neon AI Gateway ----------

api.get('/ai-gateway/models', async (c) => {
  const res = await listGatewayModels();
  return c.json(res, res.configured && !res.error ? 200 : res.configured ? 502 : 503);
});

api.route('/voice', voiceApi);
