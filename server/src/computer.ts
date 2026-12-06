import { db, now } from './db.js';
import { env } from './env.js';
import { hub } from './lib/hub.js';
import { orgo, OrgoError } from './orgo.js';
import { getLive } from './store.js';
import type { ComputerState } from './types.js';

/**
 * One Orgo Linux computer per user (the "box"). Every bot gets its own Orgo screen
 * (separate X server) on that box, up to Orgo's 4-screen limit; past that, screens
 * are leased least-recently-used.
 */

const MAX_SCREENS = 4;
const inflight = new Map<string, Promise<string>>();

/** Per-bot Chrome profiles and Library files live under this directory on the box. */
export const BOX_ROOT = '/root/teammates';
/**
 * pgrep/pkill pattern for a bot's Chrome processes, whichever box root they were started under.
 * "profile[s]" keeps the pattern from matching the shell command that contains it.
 */
export const chromeProfilePattern = (botId: string) => `user-data-dir=.*/profile[s]/${botId}`;

const linkedBoxes = new Set<string>();
/**
 * Boxes created before the rename keep their data in /root/grokbot. Point BOX_ROOT at it once per box
 * (a symlink, so nothing moves and running Chrome profiles stay intact).
 */
export async function linkLegacyBoxRoot(computerId: string): Promise<void> {
  if (linkedBoxes.has(computerId)) return;
  try {
    await orgo.bash(computerId, undefined, `if [ -d /root/grokbot ] && [ ! -e ${BOX_ROOT} ]; then ln -s /root/grokbot ${BOX_ROOT}; fi; echo ok`, 30);
    linkedBoxes.add(computerId);
  } catch { /* retried on the next call */ }
}

async function rowFor(userId: string) {
  let r = await db.queryOne<any>('SELECT * FROM computers WHERE user_id=?', [userId]);
  if (!r) {
    await db.execute("INSERT INTO computers(user_id,status,updated_at) VALUES (?, 'absent', ?) ON CONFLICT(user_id) DO NOTHING", [userId, now()]);
    r = await db.queryOne<any>('SELECT * FROM computers WHERE user_id=?', [userId]);
  }
  return r;
}

async function setStatus(userId: string, status: ComputerState['status'], extra: { orgoId?: string; error?: string | null } = {}) {
  await db.execute('UPDATE computers SET status=?, orgo_id=COALESCE(?, orgo_id), error=?, updated_at=? WHERE user_id=?', [status, extra.orgoId ?? null, extra.error ?? null, now(), userId]);
  hub.emit(userId, { type: 'computer', state: await computerState(userId) });
}

export async function computerState(userId: string): Promise<ComputerState> {
  const r = await rowFor(userId);
  const screens = (await db.query<any>('SELECT bot_id, screen_id FROM screens WHERE user_id=?', [userId])).map((s) => ({ botId: s.bot_id, screenId: s.screen_id }));
  return { status: r.status, orgoId: r.orgo_id, error: r.error, screens };
}

let workspaceId = env.orgoWorkspaceId;
async function ensureWorkspace(): Promise<string> {
  if (workspaceId) return workspaceId;
  const ws = await orgo.workspaces();
  const list = Array.isArray(ws) ? ws : ws.workspaces ?? ws.projects ?? [];
  if (!list.length) throw new Error('No Orgo workspace available for this key');
  workspaceId = list[0].id;
  (env as any).orgoWorkspaceId = workspaceId;
  return workspaceId;
}

function mapStatus(s: string): ComputerState['status'] {
  if (s === 'running') return 'running';
  if (s === 'creating') return 'creating';
  if (s === 'suspended') return 'suspended';
  if (s === 'suspending') return 'suspending';
  if (s === 'resuming') return 'resuming';
  if (s === 'frozen' || s === 'stopped') return 'stopped';
  if (s === 'error') return 'error';
  return 'starting';
}

/** Make sure the user's box exists and is running. Returns the Orgo computer UUID. */
export function ensureComputer(userId: string): Promise<string> {
  const existing = inflight.get(userId);
  if (existing) return existing;
  const p = (async () => {
    await suspending.get(userId)?.catch(() => {});
    const r = await rowFor(userId);
    try {
      if (!r.orgo_id) {
        await ensureWorkspace();
        await setStatus(userId, 'creating');
        const user = await db.queryOne<any>('SELECT email FROM users WHERE id=?', [userId]);
        const name = `teammates-${(user?.email ?? userId).split('@')[0].replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 30)}-${userId.slice(-6)}`;
        const c = await orgo.createComputer(name, `teammates-box-${userId}`);
        await setStatus(userId, mapStatus(c.status), { orgoId: c.id });
        await prepareBox(c.id);
        await setStatus(userId, 'running', { orgoId: c.id });
        return c.id;
      }
      const c = await orgo.getComputer(r.orgo_id);
      if (c.status === 'running') {
        if (r.status !== 'running') await setStatus(userId, 'running');
        return c.id;
      }
      if (c.status === 'suspended' || c.status === 'suspending' || c.asleep) {
        const t0 = Date.now();
        console.log(`[computer] resume user=${userId} computer=${c.id} (was ${c.status}${c.asleep ? `, asleep in ${c.asleep.where}` : ''})`);
        await setStatus(userId, 'resuming');
        // Let an in-flight suspend settle first; resuming mid-suspend can be rejected.
        for (let i = 0; i < 40 && (await orgo.getComputer(c.id)).status === 'suspending'; i++) await new Promise((res) => setTimeout(res, 3000));
        await orgo.resume(c.id);
        await waitRunning(c.id);
        console.log(`[computer] resumed user=${userId} in ${Math.round((Date.now() - t0) / 1000)}s`);
      } else if (c.status === 'frozen' || c.status === 'stopped' || c.status === 'error') {
        await setStatus(userId, 'starting');
        await orgo.start(c.id);
        await waitRunning(c.id);
      } else {
        await setStatus(userId, mapStatus(c.status));
        await waitRunning(c.id);
      }
      await setStatus(userId, 'running');
      return c.id;
    } catch (e: any) {
      if (e instanceof OrgoError && e.status === 404) {
        // Computer was deleted out from under us: forget it so the next call recreates it.
        await db.execute("UPDATE computers SET orgo_id=NULL, status='absent' WHERE user_id=?", [userId]);
        await db.execute('DELETE FROM screens WHERE user_id=?', [userId]);
      }
      await setStatus(userId, 'error', { error: String(e?.message ?? e) });
      throw e;
    } finally {
      inflight.delete(userId);
    }
  })();
  inflight.set(userId, p);
  return p;
}

async function waitRunning(id: string, timeoutMs = 240_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const c = await orgo.getComputer(id);
    if (c.status === 'running') return;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error('Timed out waiting for the computer to start');
}

/** First-boot setup: a profile dir for per-bot Chrome sessions. */
async function prepareBox(id: string) {
  try {
    await orgo.bash(id, undefined, `mkdir -p ${BOX_ROOT}/profiles ${BOX_ROOT}/files && (which google-chrome || which chromium || which chromium-browser || which firefox) 2>/dev/null`, 60);
  } catch { /* non-fatal */ }
}

/** Get (or lease) this bot's screen on the box. */
export async function screenFor(userId: string, botId: string): Promise<{ computerId: string; screenId: string }> {
  const computerId = await ensureComputer(userId);
  await linkLegacyBoxRoot(computerId);
  const mine = await db.queryOne<any>('SELECT screen_id FROM screens WHERE bot_id=?', [botId]);
  if (mine) {
    try {
      await orgo.getScreen(computerId, mine.screen_id);
      await db.execute('UPDATE screens SET last_used_at=? WHERE bot_id=?', [now(), botId]);
      return { computerId, screenId: mine.screen_id };
    } catch {
      await db.execute('DELETE FROM screens WHERE bot_id=?', [botId]);
    }
  }
  // Primary bot uses the box's default screen.
  const bot = await db.queryOne<any>('SELECT is_primary FROM bots WHERE id=?', [botId]);
  const leased = await db.query<any>('SELECT bot_id, screen_id, last_used_at FROM screens WHERE user_id=? ORDER BY last_used_at ASC', [userId]);
  const taken = new Set(leased.map((l) => l.screen_id));
  let screenId: string | null = null;
  if (bot?.is_primary && !taken.has('default')) screenId = 'default';
  if (!screenId) {
    const existing = await orgo.listScreens(computerId);
    const free = existing.find((s) => !taken.has(s.id) && (s.id !== 'default' || !leased.length));
    if (free) screenId = free.id;
    else if (existing.length < MAX_SCREENS) screenId = (await orgo.createScreen(computerId)).id;
    else {
      // Evict the least-recently-used idle bot's lease (never one mid-turn), and close its browser
      // so the next bot doesn't inherit another bot's windows. Its Chrome profile stays on disk.
      const victim = leased.find((l) => !getLive(l.bot_id).isRunning && l.screen_id !== 'default') ?? leased.find((l) => l.screen_id !== 'default') ?? leased[0];
      await db.execute('DELETE FROM screens WHERE bot_id=?', [victim.bot_id]);
      screenId = victim.screen_id;
      try { await orgo.bash(computerId, screenId!, `pkill -f "${chromeProfilePattern(victim.bot_id)}" || true`, 20); } catch { /* best effort */ }
    }
  }
  await db.execute(
    'INSERT INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?) ON CONFLICT(bot_id) DO UPDATE SET user_id=excluded.user_id, screen_id=excluded.screen_id, last_used_at=excluded.last_used_at',
    [botId, userId, screenId, now()],
  );
  if (screenId !== 'default') await prepareScreen(computerId, screenId!);
  hub.emit(userId, { type: 'computer', state: await computerState(userId) });
  return { computerId, screenId: screenId! };
}

/** Orgo's extra screens start as a bare X display (black); give them the normal desktop and wallpaper. */
async function prepareScreen(computerId: string, screenId: string) {
  try {
    const display = `:${screenId.replace('screen-', '')}`;
    // xfwm4's compositor paints over the root window, so run a desktop (wallpaper) on this display.
    // xfdesktop is single-instance per D-Bus session, hence a private session per screen.
    const pid = `/tmp/teammates-desktop-${display.slice(1)}.pid`;
    const legacyPid = `/tmp/grokbot-desktop-${display.slice(1)}.pid`; // desktops started before the rename
    await orgo.bash(
      computerId,
      screenId,
      `export DISPLAY=${display}; if { [ -f ${pid} ] && kill -0 $(cat ${pid}); } 2>/dev/null || { [ -f ${legacyPid} ] && kill -0 $(cat ${legacyPid}); } 2>/dev/null; then echo running; else ` +
        `(setsid nohup dbus-run-session -- xfdesktop --disable-wm-check >/tmp/teammates-desktop-${display.slice(1)}.log 2>&1 < /dev/null & echo $! > ${pid}); sleep 2; echo started; fi`,
      30,
    );
  } catch { /* cosmetic; ignore */ }
}

const suspending = new Map<string, Promise<void>>();

export function suspendComputer(userId: string, reason = 'manual'): Promise<void> {
  const existing = suspending.get(userId);
  if (existing) return existing;
  const p = (async () => {
    const r = await rowFor(userId);
    if (!r.orgo_id) return;
    console.log(`[computer] suspend user=${userId} computer=${r.orgo_id} reason=${reason}`);
    await setStatus(userId, 'suspending');
    try {
      await orgo.suspend(r.orgo_id);
      await setStatus(userId, 'suspended');
      console.log(`[computer] suspended user=${userId}`);
    } catch (e: any) {
      console.warn(`[computer] suspend failed user=${userId}: ${e?.message ?? e}`);
      await setStatus(userId, 'running', { error: String(e?.message ?? e) });
      throw e;
    }
  })();
  suspending.set(userId, p);
  p.finally(() => suspending.delete(userId)).catch(() => {});
  return p;
}

/** Refresh status from Orgo (cheap; used when the UI opens). */
export async function refreshComputer(userId: string): Promise<ComputerState> {
  const r = await rowFor(userId);
  if (r.orgo_id) {
    try {
      const c = await orgo.getComputer(r.orgo_id);
      const s = mapStatus(c.asleep ? 'suspended' : c.status);
      if (s !== r.status) await setStatus(userId, s);
    } catch (e: any) {
      if (e instanceof OrgoError && e.status === 404) {
        await db.execute("UPDATE computers SET orgo_id=NULL, status='absent' WHERE user_id=?", [userId]);
        await db.execute('DELETE FROM screens WHERE user_id=?', [userId]);
      }
    }
  }
  return computerState(userId);
}
