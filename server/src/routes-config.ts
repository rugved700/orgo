import { Hono } from 'hono';
import { db, now } from './db.js';
import './db-config.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { getBotRow, listRoutines, listTasks } from './store.js';
import { BOX_ROOT, chromeProfilePattern, computerState, ensureComputer, linkLegacyBoxRoot } from './computer.js';
import { orgo } from './orgo.js';
import { runInBotQueue } from './agent/loop.js';
import { consolidateBot, historySize, maybeCompact, memoryConfig } from './agent/memory.js';
import { idleConfig, viewerCount } from './idle.js';
import { loadHistory } from './store.js';
import type { LibraryFile, Memory, Skill } from './types.js';

/**
 * Bot settings, skills, library, computer controls and memory maintenance.
 * Mounted next to routes.ts in index.ts; every path here needs a signed-in user.
 */
export const configApi = new Hono<AuthVars>();

for (const p of ['/bots/*', '/skills/*', '/computer/*']) configApi.use(p, requireUser);

const ownBot = async (userId: string, id: string) => {
  const b = await getBotRow(id);
  return b && b.user_id === userId ? b : null;
};

const toMemory = (m: any): Memory => ({ id: m.id, botId: m.bot_id, text: m.text, createdAt: m.created_at, source: m.source === 'learned' ? 'learned' : 'chat' });
const toSkill = (s: any): Skill => ({ id: s.id, botId: s.bot_id, name: s.name, description: s.description ?? '', body: s.body, createdAt: s.created_at, updatedAt: s.updated_at ?? s.created_at });
const listSkills = async (botId: string) => (await db.query<any>('SELECT * FROM skills WHERE bot_id=? ORDER BY created_at ASC', [botId])).map(toSkill);

// ---------- settings bundle ----------

configApi.get('/bots/:id/settings', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const memories = (await db.query<any>('SELECT * FROM memories WHERE bot_id=? ORDER BY created_at DESC', [b.id])).map(toMemory);
  const job = await db.queryOne<any>('SELECT last_consolidated_at, last_result FROM memory_jobs WHERE bot_id=?', [b.id]);
  const lastCompaction = await db.queryOne<any>('SELECT method, items_before, items_after, chars_before, chars_after, created_at FROM compactions WHERE bot_id=? ORDER BY id DESC LIMIT 1', [b.id]);
  return c.json({
    memories,
    skills: await listSkills(b.id),
    routines: await listRoutines(b.id),
    tasks: await listTasks(b.id),
    memory: {
      lastConsolidatedAt: job?.last_consolidated_at ?? null,
      historyChars: await historySize(b.id, await loadHistory(b.id)),
      compactAtChars: memoryConfig.compactChars,
      lastCompaction: lastCompaction ?? null,
    },
  });
});

// ---------- skills ----------

function cleanSkill(p: any, partial = false): { name?: string; description?: string; body?: string } | string {
  const out: { name?: string; description?: string; body?: string } = {};
  if (p.name !== undefined || !partial) {
    const name = String(p.name ?? '').trim();
    if (!name) return 'Give the skill a name';
    out.name = name.slice(0, 80);
  }
  if (p.body !== undefined || !partial) {
    const body = String(p.body ?? '').trim();
    if (!body) return 'Write the steps for this skill';
    out.body = body.slice(0, 20_000);
  }
  if (p.description !== undefined) out.description = String(p.description).trim().slice(0, 300);
  return out;
}

configApi.get('/bots/:id/skills', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ skills: await listSkills(b.id) }) : c.json({ error: 'not found' }, 404);
});

configApi.post('/bots/:id/skills', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const s = cleanSkill(await c.req.json().catch(() => ({})));
  if (typeof s === 'string') return c.json({ error: s }, 400);
  const id = newId('skl');
  await db.execute('INSERT INTO skills(id,bot_id,name,body,description,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', [id, b.id, s.name, s.body, s.description ?? '', now(), now()]);
  return c.json({ skill: toSkill(await db.queryOne<any>('SELECT * FROM skills WHERE id=?', [id])) });
});

const ownSkill = (userId: string, id: string) =>
  db.queryOne<any>('SELECT s.* FROM skills s JOIN bots b ON b.id=s.bot_id WHERE s.id=? AND b.user_id=?', [id, userId]);

configApi.patch('/skills/:id', async (c) => {
  const cur = await ownSkill(c.get('user').id, c.req.param('id'));
  if (!cur) return c.json({ error: 'not found' }, 404);
  const s = cleanSkill(await c.req.json().catch(() => ({})), true);
  if (typeof s === 'string') return c.json({ error: s }, 400);
  await db.execute('UPDATE skills SET name=?, body=?, description=?, updated_at=? WHERE id=?', [s.name ?? cur.name, s.body ?? cur.body, s.description ?? cur.description ?? '', now(), cur.id]);
  return c.json({ skill: toSkill(await db.queryOne<any>('SELECT * FROM skills WHERE id=?', [cur.id])) });
});

configApi.delete('/skills/:id', async (c) => {
  const cur = await ownSkill(c.get('user').id, c.req.param('id'));
  if (!cur) return c.json({ error: 'not found' }, 404);
  await db.execute('DELETE FROM skills WHERE id=?', [cur.id]);
  return c.json({ ok: true });
});

// ---------- memory maintenance ----------

/** Run consolidation now instead of waiting for the idle window. */
configApi.post('/bots/:id/memories/consolidate', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  try {
    return c.json(await consolidateBot(b.id));
  } catch (e: any) {
    return c.json({ error: e?.message ?? String(e) }, 502);
  }
});

/** Compact the stored history now (inside the bot's queue). `force` compacts even under the threshold. */
configApi.post('/bots/:id/compact', async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const force = c.req.query('force') === '1';
  const before = (await loadHistory(b.id)).length;
  const after = await runInBotQueue(b.id, async () => (await maybeCompact(b.id, await loadHistory(b.id), { force })).length);
  return c.json({ itemsBefore: before, itemsAfter: after, compacted: after !== before });
});

// ---------- library: files under BOX_ROOT/files/<botId> on the bot's computer ----------

const LIB_ROOT = `${BOX_ROOT}/files`;

function safeRel(p: string | undefined): string | null {
  const rel = (p ?? '').replace(/^\/+|\/+$/g, '');
  if (!rel) return '';
  if (rel.split('/').some((s) => !s || s === '.' || s === '..') || /[\0\n\r]/.test(rel)) return null;
  return rel;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Parse `ls -la --time-style=+%s` output. */
export function parseLs(out: string): LibraryFile[] {
  const files: LibraryFile[] = [];
  for (const line of out.split('\n')) {
    const m = line.match(/^([-dlcbps])\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    let name = m[4];
    if (m[1] === 'l') name = name.replace(/ -> .*$/, '');
    if (name === '.' || name === '..') continue;
    files.push({ name, size: Number(m[2]), modifiedAt: Number(m[3]) * 1000, isDir: m[1] === 'd' });
  }
  return files.sort((a, b) => Number(b.isDir) - Number(a.isDir) || b.modifiedAt - a.modifiedAt);
}

/** The bot's computer id if it is awake (or `wake` is set), plus the bot's leased screen if it has one. */
async function boxFor(userId: string, botId: string, wake: boolean): Promise<{ computerId: string; screenId?: string } | null> {
  const comp = await db.queryOne<any>('SELECT orgo_id, status FROM computers WHERE user_id=?', [userId]);
  let computerId: string | null = comp?.status === 'running' ? comp.orgo_id : null;
  if (!computerId && wake) computerId = await ensureComputer(userId);
  if (!computerId) return null;
  await linkLegacyBoxRoot(computerId);
  // Use the bot's own screen when it has one; never lease (and evict) a screen just to list files.
  const scr = await db.queryOne<any>('SELECT screen_id FROM screens WHERE bot_id=?', [botId]);
  return { computerId, screenId: scr?.screen_id };
}

configApi.get('/bots/:id/files', async (c) => {
  const user = c.get('user');
  const b = await ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rel = safeRel(c.req.query('path'));
  if (rel === null) return c.json({ error: 'bad path' }, 400);
  try {
    const box = await boxFor(user.id, b.id, c.req.query('wake') === '1');
    if (!box) return c.json({ status: 'asleep', path: rel, files: [] });
    const dir = `${LIB_ROOT}/${b.id}${rel ? `/${rel}` : ''}`;
    const r = await orgo.bash(box.computerId, box.screenId, `mkdir -p ${shq(`${LIB_ROOT}/${b.id}`)} && ls -la --time-style=+%s ${shq(dir)} 2>&1`, 30);
    if (r.exit_code !== 0) return c.json({ status: 'error', path: rel, files: [], error: (r.output ?? '').slice(0, 300) });
    return c.json({ status: 'ok', path: rel, files: parseLs(r.output ?? '') });
  } catch (e: any) {
    return c.json({ status: 'error', path: rel, files: [], error: String(e?.message ?? e).slice(0, 300) });
  }
});

configApi.post('/bots/:id/files/download', async (c) => {
  const user = c.get('user');
  const b = await ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { path } = await c.req.json<{ path: string }>().catch(() => ({ path: '' }));
  const rel = safeRel(path);
  if (!rel) return c.json({ error: 'bad path' }, 400);
  const box = await boxFor(user.id, b.id, true);
  if (!box) return c.json({ error: 'computer unavailable' }, 409);
  return c.json({ url: `/api/bots/${b.id}/files/raw?path=${encodeURIComponent(rel)}` });
});

configApi.get('/bots/:id/files/raw', async (c) => {
  const user = c.get('user');
  const b = await ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rel = safeRel(c.req.query('path'));
  if (!rel) return c.json({ error: 'bad path' }, 400);
  try {
    const box = await boxFor(user.id, b.id, true);
    if (!box) return c.json({ error: 'computer unavailable' }, 409);
    const bytes = await orgo.readFile(box.computerId, `${LIB_ROOT}/${b.id}/${rel}`);
    const filename = rel.split('/').pop() || 'file';
    return c.body(Buffer.from(bytes), 200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${filename.replace(/"/g, '')}"`,
      'Cache-Control': 'no-store',
    });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

configApi.get('/bots/:id/stream-url', async (c) => {
  const user = c.get('user');
  const b = await ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const viewOnly = c.req.query('mode') !== 'control';
  try {
    const box = await boxFor(user.id, b.id, true);
    if (!box) return c.json({ error: 'computer unavailable' }, 409);
    const url = await orgo.streamUrl(box.computerId, viewOnly);
    return c.json({ url });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

// ---------- computer: screens, reset, hibernation ----------

configApi.get('/computer/details', async (c) => {
  const userId = c.get('user').id;
  const leases = await db.query<any>('SELECT bot_id, screen_id, last_used_at FROM screens WHERE user_id=? ORDER BY last_used_at DESC', [userId]);
  return c.json({
    computer: await computerState(userId),
    screens: leases.map((l) => ({ botId: l.bot_id, screenId: l.screen_id, lastUsedAt: l.last_used_at })),
    hibernation: { idleMinutes: idleConfig.idleMin, viewers: viewerCount(userId), dryRun: idleConfig.dryRun },
  });
});

/** Give a bot a clean screen: close its windows (default screen) or destroy its extra screen so a fresh one is made next time. */
configApi.post('/bots/:id/screen/reset', async (c) => {
  const user = c.get('user');
  const b = await ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const lease = await db.queryOne<any>('SELECT screen_id FROM screens WHERE bot_id=?', [b.id]);
  if (!lease) return c.json({ ok: true, note: 'no screen yet' });
  const comp = await db.queryOne<any>("SELECT orgo_id FROM computers WHERE user_id=? AND status='running'", [user.id]);
  if (!comp?.orgo_id) return c.json({ error: 'Wake the computer first' }, 409);
  const profile = `${BOX_ROOT}/profiles/${b.id}`;
  try {
    await linkLegacyBoxRoot(comp.orgo_id);
    await orgo.bash(comp.orgo_id, undefined, `pkill -f ${shq(chromeProfilePattern(b.id))}; rm -f ${shq(profile)}/Singleton*; echo ok`, 30).catch(() => null);
    if (lease.screen_id !== 'default') {
      await orgo.deleteScreen(comp.orgo_id, lease.screen_id).catch((e) => console.warn('[computer] delete screen', e?.message));
      await db.execute('DELETE FROM screens WHERE bot_id=?', [b.id]);
    }
    console.log(`[computer] reset screen ${lease.screen_id} for bot ${b.id}`);
    hub.emit(user.id, { type: 'computer', state: await computerState(user.id) });
    return c.json({ ok: true, screenId: lease.screen_id });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});
