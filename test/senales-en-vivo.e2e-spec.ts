import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Site } from '@teamblind/axeda-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RoleKey } from '../src/auth/permissions.js';
import { Clock } from '../src/common/clock.js';
import { LiveEvents } from '../src/modules/live/live-events.service.js';
import {
  acceptPrivacy,
  as,
  backdateAssignments,
  createTenants,
  createUser,
  FRONTEND,
  startApp,
  type Tenants,
  type TestApp,
  type TestUser,
} from './helpers.js';

/**
 * Señales en vivo (ADR 0033): la conexión de cada pantalla abierta recibe "qué cambió" de las sedes que ve,
 * sin datos, después del commit. Sede A1 (Guadalajara): 08:00 a 17:00 en CDMX.
 */

let t: TestApp;
let x: Tenants;
let base: string;
let ana: TestUser;
let siteN1: Site;
let businessAdmin: TestUser;
const streams: LiveStream[] = [];

const SITE = { latitude: 20.676667, longitude: -103.347222 };
const NEAR = { latitude: 20.6768, longitude: -103.3474, accuracyM: 12 };

interface LiveMessage {
  event: string;
  data: unknown;
}

interface LiveStream {
  status: number;
  messages: LiveMessage[];
  /** Espera hasta 2 s un mensaje que cumpla `pred`. */
  next(pred: (m: LiveMessage) => boolean): Promise<LiveMessage>;
  close(): void;
}

/** Abre una conexión SSE como lo haría `EventSource` y separa los mensajes. */
function open(path: string, user?: TestUser): Promise<LiveStream> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Accept: 'text/event-stream', Origin: FRONTEND };
    if (user) headers['Cookie'] = user.cookie;
    const req = http.get(`${base}${path}`, { headers }, (res) => {
      const messages: LiveMessage[] = [];
      const waiters: { pred: (m: LiveMessage) => boolean; done: (m: LiveMessage) => void }[] = [];
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let cut: number;
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          let event = 'message';
          const data: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) data.push(line.slice(6));
          }
          if (data.length === 0) continue;
          const m = { event, data: JSON.parse(data.join('\n')) as unknown };
          messages.push(m);
          const ready = waiters.filter((w) => w.pred(m));
          for (const w of ready) {
            waiters.splice(waiters.indexOf(w), 1);
            w.done(m);
          }
        }
      });
      const stream: LiveStream = {
        status: res.statusCode ?? 0,
        messages,
        next: (pred) => {
          const found = messages.find(pred);
          if (found) return Promise.resolve(found);
          return new Promise((done, fail) => {
            const timer = setTimeout(() => fail(new Error('No llegó la señal')), 2_000);
            waiters.push({
              pred,
              done: (m) => {
                clearTimeout(timer);
                done(m);
              },
            });
          });
        },
        close: () => req.destroy(),
      };
      streams.push(stream);
      resolve(stream);
    });
    req.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
    });
  });
}

const change = (topic: string, siteId: string) => (m: LiveMessage) =>
  m.event === 'change' &&
  (m.data as { topic: string; siteId: string }).topic === topic &&
  (m.data as { siteId: string }).siteId === siteId;

const changes = (s: LiveStream) => s.messages.filter((m) => m.event === 'change').map((m) => m.data);

/** Da tiempo a que salga lo que estuviera por salir (las señales van después del commit). */
const settle = () => new Promise((r) => setTimeout(r, 150));

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
  const clock = t.app.get(Clock);
  // Martes 8 de diciembre de 2026, 08:05 en CDMX.
  clock.now = () => new Date('2026-12-08T14:05:00Z');
  const { axeda } = t.auth;
  const assign = (u: TestUser, key: RoleKey, scope: { type: 'site' | 'business'; id: string }) =>
    axeda.assignments.assign(x.owner.actor, { userId: u.userId, roleId: x.roleId(key), scope });
  ana = await createUser(t, 'Ana', { ip: '10.33.0.1' });
  await assign(ana, 'worker', { type: 'site', id: x.siteA1.id });
  const business = await axeda.businesses.create(x.owner.actor, x.companyA.id, {
    slug: 'norte',
    name: 'Norte',
  });
  siteN1 = await axeda.sites.create(x.owner.actor, x.companyA.id, {
    slug: 'chi',
    name: 'Chihuahua',
    businessId: business.id,
  });
  businessAdmin = await createUser(t, 'businessAdmin', { ip: '10.33.0.2' });
  await assign(businessAdmin, 'business-admin', { type: 'business', id: business.id });
  await backdateAssignments([x.workerA1, x.leaderA1, ana, businessAdmin]);
  await as(t, x.adminA)
    .put(`/api/v1/sites/${x.siteA1.id}`, { ...SITE, radiusM: 300, shiftStart: '08:00', shiftEnd: '17:00' })
    .expect(200);
  await as(t, x.adminA).put(`/api/v1/sites/${siteN1.id}`, SITE).expect(200);
  await acceptPrivacy(t, x.siteA1.id, x.leaderA1, ana);

  const server = t.server;
  if (!server.listening) await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  for (const s of streams) s.close();
  await t?.close();
});

describe('Conexión', () => {
  it('sin sesión no hay señales; otra sede u otra compañía tampoco', async () => {
    expect((await open(`/api/v1/sites/${x.siteA1.id}/events`)).status).toBe(401);
    expect((await open(`/api/v1/sites/${x.siteA2.id}/events`, x.leaderA1)).status).toBe(403);
    expect((await open(`/api/v1/companies/${x.companyA.id}/events`, x.adminB)).status).toBe(403);
    // El trabajador no ve las pantallas del líder.
    expect((await open(`/api/v1/sites/${x.siteA1.id}/events`, ana)).status).toBe(403);
  });

  it('lo primero es hello con el epoch y las versiones', async () => {
    const s = await open(`/api/v1/sites/${x.siteA1.id}/events`, x.leaderA1);
    expect(s.status).toBe(200);
    const hello = await s.next((m) => m.event === 'hello');
    expect(hello.data).toEqual({ epoch: t.app.get(LiveEvents).epoch, versions: expect.any(Object) });
    s.close();
  });
});

describe('Señales', () => {
  it('el código del día, la entrada y su aviso llegan a quien ve la sede, y a nadie más', async () => {
    const leader = await open(`/api/v1/sites/${x.siteA1.id}/events`, x.leaderA1);
    const admin = await open(`/api/v1/companies/${x.companyA.id}/events`, x.adminA);
    const business = await open(`/api/v1/businesses/${businessOf(siteN1)}/events`, businessAdmin);
    const other = await open(`/api/v1/companies/${x.companyB.id}/events`, x.adminB);
    for (const s of [leader, admin, business, other]) await s.next((m) => m.event === 'hello');

    const code = (await as(t, x.leaderA1).post(`/api/v1/sites/${x.siteA1.id}/daily-code`).expect(201)).body
      .code as string;
    await leader.next(change('dailyCode', x.siteA1.id));
    await admin.next(change('dailyCode', x.siteA1.id));

    // Lejos de la sede: la entrada queda por revisar y nace su aviso.
    await as(t, ana)
      .post(`/api/v1/sites/${x.siteA1.id}/attendance/check-in`, {
        code,
        location: { latitude: 19.4326, longitude: -99.1332, accuracyM: 10 },
      })
      .expect(201);
    await leader.next(change('attendance', x.siteA1.id));
    await leader.next(change('notices', x.siteA1.id));
    await admin.next(change('notices', x.siteA1.id));

    await settle();
    expect(changes(other)).toEqual([]);
    // El administrador del negocio solo ve las sedes de su negocio.
    expect(changes(business)).toEqual([]);
    // Las señales no llevan datos de la persona: solo qué cambió.
    for (const m of changes(leader))
      expect(Object.keys(m as object).toSorted()).toEqual(['siteId', 'topic', 'version']);
  });

  it('las versiones suben y al reconectar llegan en hello', async () => {
    const before = await open(`/api/v1/sites/${x.siteA1.id}/events`, x.leaderA1);
    const hello = (await before.next((m) => m.event === 'hello')).data as {
      versions: Record<string, Record<string, number>>;
    };
    const notices = hello.versions[x.siteA1.id]?.['notices'] ?? 0;
    const list = await as(t, x.leaderA1).get(`/api/v1/sites/${x.siteA1.id}/notices`).expect(200);
    const id = (list.body.items as { id: string }[])[0]!.id;
    await as(t, x.leaderA1).post(`/api/v1/sites/${x.siteA1.id}/notices/${id}/read`).expect(200);
    const read = await before.next(change('notices', x.siteA1.id));
    expect((read.data as { version: number }).version).toBe(notices + 1);
    before.close();

    const again = await open(`/api/v1/sites/${x.siteA1.id}/events`, x.leaderA1);
    const next = (await again.next((m) => m.event === 'hello')).data as typeof hello;
    expect(next.versions[x.siteA1.id]?.['notices']).toBe(notices + 1);
  });

  it('una petición que falla no manda señal', async () => {
    const leader = await open(`/api/v1/sites/${x.siteA1.id}/events`, x.leaderA1);
    await leader.next((m) => m.event === 'hello');
    // Código incorrecto: la entrada se rechaza (y Ana ya entró hoy).
    await as(t, ana)
      .post(`/api/v1/sites/${x.siteA1.id}/attendance/check-in`, { code: '000000', location: NEAR })
      .expect((res) => expect(res.status).toBeGreaterThanOrEqual(400));
    await settle();
    expect(changes(leader)).toEqual([]);
  });

  it('el negocio recibe las señales de sus sedes', async () => {
    const business = await open(`/api/v1/businesses/${businessOf(siteN1)}/events`, businessAdmin);
    await business.next((m) => m.event === 'hello');
    await as(t, businessAdmin).post(`/api/v1/sites/${siteN1.id}/daily-code`).expect(201);
    await business.next(change('dailyCode', siteN1.id));
  });

  it('autorizar y cerrar horas extra avisan a quien ve la sede', async () => {
    const admin = await open(`/api/v1/sites/${x.siteA1.id}/events`, x.adminA);
    const hello = await admin.next((m) => m.event === 'hello');
    const before = (hello.data as { versions: Record<string, { attendance?: number }> }).versions[
      x.siteA1.id
    ];
    const auth = await as(t, x.leaderA1)
      .post(`/api/v1/sites/${x.siteA1.id}/overtime`, {
        userId: ana.userId,
        until: null,
        reason: 'Inventario de fin de año',
      })
      .expect(201);
    const authorized = await admin.next(change('attendance', x.siteA1.id));
    expect((authorized.data as { version: number }).version).toBe((before?.attendance ?? 0) + 1);
    await as(t, x.leaderA1)
      .post(`/api/v1/sites/${x.siteA1.id}/overtime/${(auth.body as { id: string }).id}/close`)
      .expect(200);
    await admin.next(
      (m) =>
        change('attendance', x.siteA1.id)(m) &&
        (m.data as { version: number }).version > (authorized.data as { version: number }).version,
    );
  });
});

function businessOf(site: Site): string {
  if (!site.businessId) throw new Error('Sede sin negocio');
  return site.businessId;
}
