import { Sandbox } from '@e2b/desktop';
import { env } from './env.js';

export class OrgoError extends Error {
  constructor(public status: number, public code: string | undefined, message: string, public body?: unknown) {
    super(message);
  }
}

export interface OrgoComputer {
  id: string;
  instance_id?: string;
  status: string;
  name: string;
  resolution?: string;
  vnc_password?: string | null;
  asleep?: { where: 'host' | 'storage'; waking?: { expected_seconds?: number } } | null;
}

export interface OrgoScreen { id: string; display: string; width: number; height: number; default: boolean }

const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000; // 1 hour; idle watcher pauses/kills inactive sandboxes
const sandboxes = new Map<string, Sandbox>();
const streamsStarted = new Set<string>();

function isNotFound(e: any, id?: string): boolean {
  if (id && /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id)) return true; // legacy Orgo UUID
  const msg = String(e?.message ?? e ?? '').toLowerCase();
  return e?.status === 404 || msg.includes('not found') || msg.includes('404') || msg.includes('does not exist') || msg.includes('invalid sandbox id');
}

async function getSandbox(id: string): Promise<Sandbox> {
  const cached = sandboxes.get(id);
  if (cached) {
    try {
      if (await cached.isRunning()) return cached;
    } catch { /* reconnect below */ }
    sandboxes.delete(id);
  }
  try {
    const sb = await Sandbox.connect(id, { apiKey: env.e2bApiKey });
    sandboxes.set(id, sb);
    return sb;
  } catch (e: any) {
    if (isNotFound(e, id)) throw new OrgoError(404, 'not_found', `E2B sandbox ${id} not found`, e);
    throw new OrgoError(e?.status ?? 502, e?.code, `E2B connect ${id}: ${e?.message ?? e}`, e);
  }
}

export const orgo = {
  workspaces: async (): Promise<any> => ({ workspaces: [{ id: 'e2b-default', name: 'E2B Desktop' }] }),

  createComputer: async (name: string, _idempotencyKey: string): Promise<OrgoComputer> => {
    const [w, h] = env.orgoResolution.split('x').map(Number);
    const resolution: [number, number] = w > 0 && h > 0 ? [w, h] : [1280, 800];
    const sb = await Sandbox.create({
      apiKey: env.e2bApiKey,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      resolution,
      metadata: { name },
    });
    sandboxes.set(sb.sandboxId, sb);
    try {
      await sb.stream.start();
      streamsStarted.add(sb.sandboxId);
    } catch (e: any) {
      console.warn('[e2b] stream.start warning:', e?.message ?? e);
    }
    return { id: sb.sandboxId, status: 'running', name, resolution: `${resolution[0]}x${resolution[1]}x24` };
  },

  getComputer: async (id: string): Promise<OrgoComputer> => {
    try {
      const info = await Sandbox.getInfo(id, { apiKey: env.e2bApiKey });
      const st = info.state === 'paused' ? 'suspended' : info.state === 'running' ? 'running' : String(info.state);
      return { id: info.sandboxId, status: st, name: info.metadata?.name ?? info.sandboxId, asleep: info.state === 'paused' ? { where: 'storage' } : null };
    } catch (e: any) {
      if (isNotFound(e, id)) throw new OrgoError(404, 'not_found', `E2B sandbox ${id} not found`, e);
      throw new OrgoError(e?.status ?? 502, e?.code, `E2B getInfo ${id}: ${e?.message ?? e}`, e);
    }
  },

  start: async (id: string) => {
    await getSandbox(id);
    return { ok: true };
  },

  resume: async (id: string) => {
    await getSandbox(id);
    return { ok: true };
  },

  suspend: async (id: string) => {
    const sb = await getSandbox(id).catch(() => null);
    if (!sb) return { ok: true };
    streamsStarted.delete(id);
    sandboxes.delete(id);
    try {
      await sb.betaPause();
    } catch {
      await sb.kill().catch(() => {});
    }
    return { ok: true };
  },

  vncTarget: async (id: string): Promise<{ url: string; headers?: Record<string, string> }> => {
    const sb = await getSandbox(id);
    if (!streamsStarted.has(id)) {
      try {
        await sb.stream.start();
      } catch (e: any) {
        if (!String(e?.message ?? '').toLowerCase().includes('already')) throw e;
      }
      streamsStarted.add(id);
    }
    const headers = sb.trafficAccessToken ? { 'e2b-traffic-access-token': sb.trafficAccessToken } : undefined;
    return { url: `wss://${sb.getHost(6080)}/websockify`, headers };
  },

  streamUrl: async (id: string, viewOnly: boolean): Promise<string> => {
    const sb = await getSandbox(id);
    const buildUrl = () => {
      let authKey: string | undefined;
      try { authKey = sb.stream.getAuthKey(); } catch { /* requireAuth is false by default */ }
      return sb.stream.getUrl({ autoConnect: true, viewOnly, resize: 'scale', ...(authKey ? { authKey } : {}) });
    };
    try {
      return buildUrl();
    } catch {
      try {
        await sb.stream.start();
      } catch (e: any) {
        if (String(e?.message ?? '').toLowerCase().includes('already')) {
          await sb.stream.stop().catch(() => {});
          await sb.stream.start();
        } else {
          throw e;
        }
      }
      streamsStarted.add(id);
      return buildUrl();
    }
  },

  listScreens: async (_id: string): Promise<OrgoScreen[]> => [
    { id: 'default', display: ':0', width: 1280, height: 800, default: true },
  ],
  createScreen: async (_id: string): Promise<OrgoScreen> => ({ id: 'default', display: ':0', width: 1280, height: 800, default: true }),
  getScreen: async (_id: string, _screen: string): Promise<OrgoScreen> => ({ id: 'default', display: ':0', width: 1280, height: 800, default: true }),
  deleteScreen: async (_id: string, _screen: string): Promise<void> => {},

  screenshot: async (id: string, _screen?: string) => {
    const sb = await getSandbox(id);
    const bytes = await sb.screenshot('bytes');
    const b64 = Buffer.from(bytes).toString('base64');
    return { image: b64, mime_type: 'image/png', width: 1280, height: 800 };
  },

  click: async (id: string, _screen: string | undefined, b: { x: number; y: number; button?: string; double?: boolean }) => {
    const sb = await getSandbox(id);
    if (b.double) await sb.doubleClick(b.x, b.y);
    else if (b.button === 'right') await sb.rightClick(b.x, b.y);
    else if (b.button === 'middle') await sb.middleClick(b.x, b.y);
    else await sb.leftClick(b.x, b.y);
  },

  move: async (id: string, _screen: string | undefined, b: { x: number; y: number }) => {
    const sb = await getSandbox(id);
    await sb.moveMouse(b.x, b.y);
  },

  drag: async (id: string, _screen: string | undefined, b: { start_x: number; start_y: number; end_x: number; end_y: number }) => {
    const sb = await getSandbox(id);
    await sb.drag([b.start_x, b.start_y], [b.end_x, b.end_y]);
  },

  type: async (id: string, _screen: string | undefined, text: string) => {
    const sb = await getSandbox(id);
    await sb.write(text);
  },

  key: async (id: string, _screen: string | undefined, key: string) => {
    const sb = await getSandbox(id);
    const parts = key.includes('+') ? key.split('+').map((k) => k.trim()).filter(Boolean) : [key];
    await sb.press(parts.length === 1 ? parts[0] : parts);
  },

  scroll: async (id: string, _screen: string | undefined, b: { x: number; y: number; direction: 'up' | 'down'; amount: number }) => {
    const sb = await getSandbox(id);
    await sb.moveMouse(b.x, b.y);
    await sb.scroll(b.direction, Math.max(1, Math.round(b.amount || 3)));
  },

  bash: async (id: string, _screen: string | undefined, command: string, timeout = 120): Promise<{ success: boolean; output: string; exit_code: number }> => {
    const sb = await getSandbox(id);
    try {
      const res = await sb.commands.run(command, { timeoutMs: timeout * 1000, envs: { DISPLAY: sb.display || ':0' } });
      const output = [res.stdout, res.stderr].filter(Boolean).join('\n');
      return { success: res.exitCode === 0, output, exit_code: res.exitCode };
    } catch (e: any) {
      // CommandExitError in e2b includes exitCode, stdout, stderr
      if (typeof e?.exitCode === 'number') {
        const output = [e.stdout, e.stderr].filter(Boolean).join('\n') || String(e.message ?? '');
        return { success: false, output, exit_code: e.exitCode };
      }
      throw e;
    }
  },

  readFile: async (id: string, filePath: string): Promise<Uint8Array> => {
    const sb = await getSandbox(id);
    return sb.files.read(filePath, { format: 'bytes' });
  },

  exportFile: async (_id: string, _path: string) => ({ url: '' }),
};
