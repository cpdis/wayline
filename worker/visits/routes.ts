/**
 * The visit counter (supabase/migrations/*_visit_counts.sql).
 *
 *   POST /api/count  { step, ref?, roomId? }  adds one to today's total for that code and step.
 *   GET  /api/visits?days=30                  the totals, for the owner only.
 *
 * Nothing about the caller is stored or logged: no cookie, id, address or room.
 *
 * The owner is an account in OWNER_USER_IDS that also sends OWNER_PAGE_KEY, the last part of the
 * page's address. Both live only in Worker secrets, so neither the repository nor the browser code
 * names the address. For anyone else the second endpoint does not exist: this handler steps aside
 * and they get the answer any unknown /api path gives.
 */
import { readTextCapped } from '../../api/_body';
import { isValidRoomId } from '../../shared/roomId';
import {
  isVisitStep,
  OWNER_KEY_HEADER,
  OWNER_KEY_PATTERN,
  VISIT_RANGES,
  visitSource,
  type VisitCountRow,
  type VisitCounts,
  type VisitStep,
} from '../../shared/visits';
import type { Env } from '../env';
import { getAuthedUser, isUuid } from '../lib/auth';
import { BOT_USER_AGENT_RE } from '../lib/crawler';
import { checkRateLimit, guardApiRequest, isAllowedOrigin } from '../lib/guard';
import { adminRest, adminRpc } from '../lib/supabaseAdmin';
import { timingSafeEqualStrings } from '../room/access';
import { resolveRoomRef } from '../room/viewLinks';

const MAX_BODY_BYTES = 500;
const DAY_MS = 86_400_000;
/** PostgREST answers at most 1,000 rows at a time by default. */
const PAGE_ROWS = 1_000;
const MAX_PAGES = 20;

export interface VisitsDeps {
  getUserId: (request: Request, env: Env) => Promise<string | null>;
  add: (env: Env, source: string, step: VisitStep) => Promise<boolean>;
  read: (env: Env, sinceDay: string) => Promise<VisitCountRow[] | null>;
  /** True once per room: the first time someone other than its creator turns up. */
  claimSecondPerson: (env: Env, roomId: string) => Promise<boolean>;
  now: () => number;
}

async function readRows(env: Env, sinceDay: string): Promise<VisitCountRow[] | null> {
  const rows: VisitCountRow[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await adminRest(
      env,
      `visit_counts?select=day,source,step,total&day=gte.${sinceDay}` +
        `&order=day,source,step&limit=${PAGE_ROWS}&offset=${page * PAGE_ROWS}`
    );
    if (!res?.ok) return null;
    const batch = (await res.json()) as VisitCountRow[];
    rows.push(...batch);
    if (batch.length < PAGE_ROWS) break;
  }
  return rows;
}

const productionDeps: VisitsDeps = {
  getUserId: async (request, env) => (await getAuthedUser(request, env))?.userId ?? null,
  add: async (env, source, step) => {
    const res = await adminRpc(env, 'count_visit_step', { p_source: source, p_step: step });
    await res?.body?.cancel();
    return res?.ok ?? false;
  },
  read: readRows,
  claimSecondPerson: async (env, ref) => {
    const { roomId } = await resolveRoomRef(env, ref);
    const room = env.ROUTE_ROOMS.get(env.ROUTE_ROOMS.idFromName(roomId));
    const res = await room.fetch(new Request('https://room.internal/second-person', { method: 'POST' }));
    if (!res.ok) return false;
    return ((await res.json()) as { first?: unknown }).first === true;
  },
  now: () => Date.now(),
};

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

export function isOwner(env: Pick<Env, 'OWNER_USER_IDS'>, userId: string): boolean {
  return (env.OWNER_USER_IDS ?? '')
    .split(',')
    .map((id) => id.trim().toLowerCase())
    .some((id) => isUuid(id) && id === userId.toLowerCase());
}

async function handleCount(request: Request, env: Env, deps: VisitsDeps): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
  const denied = await guardApiRequest(request, 'count', 60);
  if (denied) return denied;

  let body = null as { step?: unknown; ref?: unknown; roomId?: unknown } | null;
  try {
    body = JSON.parse((await readTextCapped(request, MAX_BODY_BYTES)) ?? '') as typeof body;
  } catch {
    // Answered below.
  }
  const step = body?.step;
  if (!body || !isVisitStep(step)) return json({ error: 'Invalid request' }, 400);
  if (step === 'second_person' && !isValidRoomId(body.roomId)) return json({ error: 'Invalid request' }, 400);

  const done = new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  if (BOT_USER_AGENT_RE.test(request.headers.get('user-agent') ?? '')) return done;
  try {
    if (step === 'second_person' && !(await deps.claimSecondPerson(env, body.roomId as string))) return done;
    if (!(await deps.add(env, visitSource(body.ref), step))) console.warn('[visits] count not saved');
  } catch (err) {
    // A lost count must never show up as a failed request in someone's browser.
    console.warn('[visits] count not saved', err instanceof Error ? err.name : 'error');
  }
  return done;
}

async function handleRead(request: Request, env: Env, deps: VisitsDeps, url: URL): Promise<Response | null> {
  const expected = (env.OWNER_PAGE_KEY ?? '').trim();
  const key = request.headers.get(OWNER_KEY_HEADER) ?? '';
  if (request.method !== 'GET' || !OWNER_KEY_PATTERN.test(expected) || !OWNER_KEY_PATTERN.test(key)) return null;
  if (!isAllowedOrigin(request) || !(await checkRateLimit(request, 'visits', 60)).allowed) return null;
  if (!(await timingSafeEqualStrings(key, expected))) return null;
  const userId = await deps.getUserId(request, env);
  if (!userId || !isOwner(env, userId)) return null;

  const asked = Number(url.searchParams.get('days'));
  const days = VISIT_RANGES.find((d) => d === asked) ?? 30;
  const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const now = deps.now();
  const rows = await deps.read(env, isoDay(now - (days - 1) * DAY_MS)).catch(() => null);
  if (!rows) return json({ error: 'Could not load the numbers' }, 503);
  return json({ today: isoDay(now), days, rows } satisfies VisitCounts, 200);
}

export async function handleVisitsRequest(
  request: Request,
  env: Env,
  deps: VisitsDeps = productionDeps
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  if (path === '/api/count') return handleCount(request, env, deps);
  if (path === '/api/visits') return handleRead(request, env, deps, url);
  return null;
}
