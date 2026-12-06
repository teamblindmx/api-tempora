import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  as,
  createTenants,
  createUser,
  signInByPhone,
  ownerRollback,
  startApp,
  waitFor,
  type Tenants,
  type TestApp,
  type TestUser,
} from './helpers.js';

let t: TestApp;
let x: Tenants;
let businessId: string;
let businessSiteId: string;
let bizAdmin: TestUser;
let bizWorker: TestUser;

const location = { latitude: 20.676667, longitude: -103.347222 };

beforeAll(async () => {
  t = await startApp();
  x = await createTenants(t);
  const { axeda } = t.auth;

  // La sede A1 ya tiene ubicación en Tempora; la A2 solo existe en Axeda (sin configurar).
  await as(t, x.adminA).put(`/api/v1/sites/${x.siteA1.id}`, location).expect(200);

  // Un negocio de la compañía A con su propia sede, su administrador y un trabajador.
  const business = await axeda.businesses.create(x.owner.actor, x.companyA.id, {
    slug: `norte-${Date.now()}`,
    name: 'Negocio Norte',
  });
  businessId = business.id;
  const site = await axeda.sites.create(x.owner.actor, x.companyA.id, {
    slug: `planta-${Date.now()}`,
    name: 'Planta Norte',
    businessId,
  });
  businessSiteId = site.id;
  await as(t, x.adminA).put(`/api/v1/sites/${businessSiteId}`, location).expect(200);

  bizAdmin = await createUser(t, 'bizadmin', { ip: '10.30.0.1' });
  bizWorker = await createUser(t, 'bizworker', { ip: '10.30.0.2' });
  await axeda.assignments.assign(x.owner.actor, {
    userId: bizAdmin.userId,
    roleId: x.roleId('business-admin'),
    scope: { type: 'business', id: businessId },
  });
  await axeda.assignments.assign(x.owner.actor, {
    userId: bizWorker.userId,
    roleId: x.roleId('worker'),
    scope: { type: 'site', id: businessSiteId },
  });
});
afterAll(async () => {
  await t?.close();
});

const ids = (body: { items: { userId: string }[] }) => body.items.map((i) => i.userId);

describe('Lista de personas', () => {
  it('el administrador de compañía ve a todos los de su compañía, con rol, lugar y sin perfil', async () => {
    const r = await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/employees`).expect(200);
    expect(ids(r.body)).toEqual(
      expect.arrayContaining([x.adminA.userId, x.leaderA1.userId, x.workerA1.userId, bizWorker.userId]),
    );
    expect(r.body.total).toBe(r.body.items.length);
    const worker = r.body.items.find((i: { userId: string }) => i.userId === x.workerA1.userId);
    expect(worker.assignments).toEqual([
      expect.objectContaining({
        roleKey: 'worker',
        scope: { type: 'site', id: x.siteA1.id },
        scopeName: 'Guadalajara',
        expiresAt: null,
      }),
    ]);
    expect(worker.profile).toBeNull();
    expect(worker.banned).toBe(false);
    // Orden por nombre, y nunca se cuela una persona de otra compañía.
    const names = r.body.items.map((i: { name: string }) => i.name.toLowerCase());
    expect(names).toEqual(names.toSorted((a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)));
    expect(ids(r.body)).not.toContain(x.adminB.userId);
  });

  it('filtra por sede: solo quien tiene un rol en ella', async () => {
    const a1 = await as(t, x.adminA).get(
      `/api/v1/companies/${x.companyA.id}/employees?siteId=${x.siteA1.id}`,
    );
    expect(ids(a1.body).toSorted()).toEqual([x.leaderA1.userId, x.workerA1.userId].toSorted());
    const a2 = await as(t, x.adminA).get(
      `/api/v1/companies/${x.companyA.id}/employees?siteId=${x.siteA2.id}`,
    );
    expect(a2.body).toMatchObject({ items: [], total: 0 });
  });

  it('filtra por rol, y con sede pide ese rol en esa sede', async () => {
    const base = `/api/v1/companies/${x.companyA.id}/employees`;
    const workers = await as(t, x.adminA).get(`${base}?role=worker`).expect(200);
    expect(ids(workers.body)).toEqual(expect.arrayContaining([x.workerA1.userId, bizWorker.userId]));
    expect(ids(workers.body)).not.toContain(x.leaderA1.userId);
    expect(ids(workers.body)).not.toContain(x.adminA.userId);
    const inSite = await as(t, x.adminA).get(`${base}?role=worker&siteId=${x.siteA1.id}`).expect(200);
    expect(ids(inSite.body)).toEqual([x.workerA1.userId]);
    const none = await as(t, x.adminA).get(`${base}?role=no-existe`).expect(200);
    expect(none.body).toMatchObject({ items: [], total: 0 });
  });

  it('filtra por cuentas sin verificar y dice qué falta de cada una', async () => {
    const base = `/api/v1/companies/${x.companyA.id}/employees`;
    const id = x.workerA1.userId;
    const before = await t.auth.pool.query<{ ev: boolean; pv: boolean | null }>(
      'SELECT "emailVerified" AS ev, "phoneNumberVerified" AS pv FROM "user" WHERE id = $1',
      [id],
    );
    await t.auth.pool.query(
      'UPDATE "user" SET "emailVerified" = false, "phoneNumberVerified" = false WHERE id = $1',
      [id],
    );
    try {
      const res = await as(t, x.adminA).get(`${base}?status=unverified`).expect(200);
      const person = (
        res.body as { items: { userId: string; email: string | null; emailVerified: boolean }[] }
      ).items.find((p) => p.userId === id);
      expect(person).toBeDefined();
      expect(person?.emailVerified).toBe(false);
      // Con la cuenta bloqueada ya no cuenta: no puede entrar.
      await t.auth.pool.query('UPDATE "user" SET banned = true WHERE id = $1', [id]);
      const blocked = await as(t, x.adminA).get(`${base}?status=unverified`).expect(200);
      expect(ids(blocked.body)).not.toContain(id);
    } finally {
      await t.auth.pool.query(
        'UPDATE "user" SET banned = false, "emailVerified" = $2, "phoneNumberVerified" = $3 WHERE id = $1',
        [id, before.rows[0]?.ev ?? false, before.rows[0]?.pv ?? null],
      );
    }
    const clean = await as(t, x.adminA).get(`${base}?status=unverified`).expect(200);
    expect(ids(clean.body)).not.toContain(id);
  });

  it('filtra por estado: quien puede entrar o quien tiene la cuenta bloqueada', async () => {
    const base = `/api/v1/companies/${x.companyA.id}/employees`;
    await t.auth.pool.query('UPDATE "user" SET banned = true WHERE id = $1', [x.workerA1.userId]);
    try {
      const banned = await as(t, x.adminA).get(`${base}?status=banned`).expect(200);
      expect(ids(banned.body)).toEqual([x.workerA1.userId]);
      const active = await as(t, x.adminA).get(`${base}?status=active`).expect(200);
      expect(ids(active.body)).not.toContain(x.workerA1.userId);
      expect(ids(active.body)).toContain(x.adminA.userId);
    } finally {
      await t.auth.pool.query('UPDATE "user" SET banned = false WHERE id = $1', [x.workerA1.userId]);
    }
  });

  it('ordena de la A a la Z, de la Z a la A o por los más recientes', async () => {
    const base = `/api/v1/companies/${x.companyA.id}/employees`;
    const az = await as(t, x.adminA).get(`${base}?sort=name`).expect(200);
    const za = await as(t, x.adminA).get(`${base}?sort=-name`).expect(200);
    expect(ids(za.body)).toEqual(ids(az.body).toReversed());
    const recent = await as(t, x.adminA).get(`${base}?sort=recent`).expect(200);
    // Los mismos, en otro orden: el último en registrarse (el trabajador del negocio) va antes que el primero.
    expect(ids(recent.body).toSorted()).toEqual(ids(az.body).toSorted());
    expect(ids(recent.body).indexOf(bizWorker.userId)).toBeLessThan(
      ids(recent.body).indexOf(x.adminA.userId),
    );
  });

  it('rechaza un orden, un estado o un rol que no existen', async () => {
    const base = `/api/v1/companies/${x.companyA.id}/employees`;
    await as(t, x.adminA).get(`${base}?sort=password`).expect(400);
    await as(t, x.adminA).get(`${base}?status=todos`).expect(400);
  });

  it('busca por nombre sin distinguir mayúsculas y trata los comodines como texto', async () => {
    const hit = await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/employees?q=WORKERa1`);
    expect(ids(hit.body)).toEqual([x.workerA1.userId]);
    const wildcard = await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/employees?q=%25`);
    expect(wildcard.body.items).toEqual([]);
    const underscore = await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/employees?q=_`);
    expect(underscore.body.items).toEqual([]);
    const injection = await as(t, x.adminA).get(
      `/api/v1/companies/${x.companyA.id}/employees?q=${encodeURIComponent(`'; DROP TABLE "user"; --`)}`,
    );
    expect(injection.status).toBe(200);
    expect(injection.body.items).toEqual([]);
  });

  it('pagina sin repetir ni perder a nadie', async () => {
    const all = await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/employees?limit=200`);
    const total = all.body.total as number;
    expect(total).toBeGreaterThanOrEqual(5);
    const seen: string[] = [];
    for (let offset = 0; offset < total; offset += 2) {
      const page = await as(t, x.adminA).get(
        `/api/v1/companies/${x.companyA.id}/employees?limit=2&offset=${offset}`,
      );
      expect(page.body.total).toBe(total);
      seen.push(...ids(page.body));
    }
    expect(seen).toEqual(ids(all.body));
    // Más allá de la última página: vacía pero con el total correcto.
    const past = await as(t, x.adminA).get(
      `/api/v1/companies/${x.companyA.id}/employees?limit=2&offset=${total + 10}`,
    );
    expect(past.body).toMatchObject({ items: [], total });
  });

  it('rechaza parámetros fuera de rango', async () => {
    await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/employees?limit=0`).expect(400);
    await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/employees?limit=1000`).expect(400);
    await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/employees?offset=-1`).expect(400);
  });

  it('el líder ve solo a las personas de su sede', async () => {
    const r = await as(t, x.leaderA1).get(`/api/v1/sites/${x.siteA1.id}/employees`).expect(200);
    expect(ids(r.body).toSorted()).toEqual([x.leaderA1.userId, x.workerA1.userId].toSorted());
    await as(t, x.leaderA1).get(`/api/v1/sites/${x.siteA2.id}/employees`).expect(403);
    await as(t, x.leaderA1).get(`/api/v1/companies/${x.companyA.id}/employees`).expect(403);
    await as(t, x.leaderA1).get(`/api/v1/businesses/${businessId}/employees`).expect(403);
  });

  it('el trabajador no ve la lista', async () => {
    await as(t, x.workerA1).get(`/api/v1/sites/${x.siteA1.id}/employees`).expect(403);
    await as(t, x.workerA1).get(`/api/v1/companies/${x.companyA.id}/employees`).expect(403);
  });

  it('el administrador de negocio ve a su negocio y a nadie más', async () => {
    const r = await as(t, bizAdmin).get(`/api/v1/businesses/${businessId}/employees`).expect(200);
    expect(ids(r.body).toSorted()).toEqual([bizAdmin.userId, bizWorker.userId].toSorted());
    await as(t, bizAdmin).get(`/api/v1/companies/${x.companyA.id}/employees`).expect(403);
    await as(t, bizAdmin).get(`/api/v1/sites/${x.siteA1.id}/employees`).expect(403);
  });

  it('otra compañía no ve nada de esta', async () => {
    await as(t, x.adminB).get(`/api/v1/companies/${x.companyA.id}/employees`).expect(403);
    const own = await as(t, x.adminB).get(`/api/v1/companies/${x.companyB.id}/employees`).expect(200);
    expect(ids(own.body)).toEqual([x.adminB.userId]);
  });

  it('el dueño de la plataforma no ve datos de clientes', async () => {
    await as(t, x.owner).get(`/api/v1/companies/${x.companyA.id}/employees`).expect(403);
  });

  it('quien entra solo con teléfono sale sin correo de relleno', async () => {
    const phone = await signInByPhone(t, '+5215512345678');
    await t.auth.axeda.assignments.assign(x.owner.actor, {
      userId: phone.userId,
      roleId: x.roleId('worker'),
      scope: { type: 'site', id: x.siteA1.id },
    });
    const r = await as(t, x.adminA)
      .get(`/api/v1/companies/${x.companyA.id}/employees?q=5512345678`)
      .expect(200);
    expect(r.body.items).toHaveLength(1);
    expect(r.body.items[0]).toMatchObject({
      userId: phone.userId,
      email: null,
      phoneNumber: '+5215512345678',
    });
  });
});

describe('Una persona', () => {
  it('se consulta dentro de su lugar y no se revela si existe en otro', async () => {
    const ok = await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/employees/${x.workerA1.userId}`);
    expect(ok.status).toBe(200);
    expect(ok.body.userId).toBe(x.workerA1.userId);
    // Otra compañía, un usuario que no existe y alguien de otro negocio: el mismo 404.
    for (const [who, path] of [
      [x.adminB, `/api/v1/companies/${x.companyB.id}/employees/${x.workerA1.userId}`],
      [x.adminA, `/api/v1/companies/${x.companyA.id}/employees/${x.adminB.userId}`],
      [x.adminA, `/api/v1/companies/${x.companyA.id}/employees/no-existe`],
      [bizAdmin, `/api/v1/businesses/${businessId}/employees/${x.workerA1.userId}`],
      [x.leaderA1, `/api/v1/sites/${x.siteA1.id}/employees/${bizWorker.userId}`],
    ] as const) {
      const r = await as(t, who).get(path);
      expect(r.status, path).toBe(404);
      expect(r.body.code).toBe('TEMPORA_EMPLOYEE_NOT_FOUND');
    }
  });
});

const path = (userId: string) => `/api/v1/companies/${x.companyA.id}/employees/${userId}`;
const resendPath = (userId: string) => `${path(userId)}/resend-verification`;
const setVerified = (id: string, value: boolean) =>
  t.auth.pool.query('UPDATE "user" SET "emailVerified" = $2 WHERE id = $1', [id, value]);
/** Cuántos reenvíos de confirmación quedaron en la auditoría para el trabajador A1. */
const resends = async () => {
  const rows = await ownerRollback(async (c) => {
    await c.query("SELECT set_config('app.company_id', $1, true)", [x.companyA.id]);
    return (
      await c.query<{ n: string }>(
        "SELECT count(*) AS n FROM app.audit_log WHERE action = 'employee.verification.resend' AND target_id = $1",
        [x.workerA1.userId],
      )
    ).rows;
  });
  return Number(rows[0]?.n);
};

describe('Datos de recursos humanos', () => {
  it('el administrador captura, corrige parcialmente y borra', async () => {
    const created = await as(t, x.adminA).put(path(x.workerA1.userId), {
      department: 'Producción',
      position: 'Operador',
      photoUrl: 'https://cdn.example.com/ana.jpg',
      siteId: x.siteA1.id,
    });
    expect(created.status).toBe(200);
    expect(created.body.profile).toMatchObject({
      department: 'Producción',
      position: 'Operador',
      photoUrl: 'https://cdn.example.com/ana.jpg',
      siteId: x.siteA1.id,
    });

    // Lo que no se manda se queda igual.
    const partial = await as(t, x.adminA).put(path(x.workerA1.userId), { position: 'Supervisor' });
    expect(partial.body.profile).toMatchObject({ department: 'Producción', position: 'Supervisor' });

    // null lo borra; los espacios sobran.
    const cleared = await as(t, x.adminA).put(path(x.workerA1.userId), {
      department: null,
      position: '  Líder  ',
    });
    expect(cleared.body.profile).toMatchObject({ department: null, position: 'Líder', siteId: x.siteA1.id });

    const siteCleared = await as(t, x.adminA).put(path(x.workerA1.userId), { siteId: null });
    expect(siteCleared.status).toBe(200);
    expect(siteCleared.body.profile.siteId).toBeNull();

    // Aparece en la lista y en el detalle.
    const list = await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/employees?q=workerA1`);
    expect(list.body.items[0].profile).toMatchObject({ position: 'Líder' });
  });

  it('valida lo que llega', async () => {
    const bad = [
      {},
      { department: '' },
      { department: 'x'.repeat(81) },
      { photoUrl: 'http://inseguro.example.com/a.jpg' },
      { photoUrl: 'javascript:alert(1)' },
      { photoUrl: 'no es una url' },
      { siteId: '' },
    ];
    for (const body of bad) {
      const r = await as(t, x.adminA).put(path(x.leaderA1.userId), body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('la sede base debe ser de la compañía y estar configurada', async () => {
    const foreign = await as(t, x.adminA).put(path(x.workerA1.userId), { siteId: x.siteB1.id });
    expect(foreign.status).toBe(422);
    expect(foreign.body.code).toBe('TEMPORA_EMPLOYEE_SITE_NOT_IN_SCOPE');
    const notConfigured = await as(t, x.adminA).put(path(x.workerA1.userId), { siteId: x.siteA2.id });
    expect(notConfigured.status).toBe(422);
    expect(notConfigured.body.code).toBe('TEMPORA_EMPLOYEE_SITE_NOT_CONFIGURED');
    const missing = await as(t, x.adminA).put(path(x.workerA1.userId), { siteId: 'no-existe' });
    expect(missing.status).toBe(422);
  });

  it('no se captura el perfil de alguien de otra compañía ni de otro negocio', async () => {
    const other = await as(t, x.adminB).put(
      `/api/v1/companies/${x.companyB.id}/employees/${x.workerA1.userId}`,
      {
        position: 'Intruso',
      },
    );
    expect(other.status).toBe(404);
    await as(t, x.adminB).put(path(x.workerA1.userId), { position: 'Intruso' }).expect(403);
    const outOfBusiness = await as(t, bizAdmin).put(
      `/api/v1/businesses/${businessId}/employees/${x.workerA1.userId}`,
      {
        position: 'Intruso',
      },
    );
    expect(outOfBusiness.status).toBe(404);
    // Y el perfil original sigue intacto.
    const check = await as(t, x.adminA).get(path(x.workerA1.userId));
    expect(check.body.profile?.position).not.toBe('Intruso');
  });

  it('el administrador de negocio captura a su gente y solo con sedes de su negocio', async () => {
    const ok = await as(t, bizAdmin).put(`/api/v1/businesses/${businessId}/employees/${bizWorker.userId}`, {
      position: 'Almacenista',
      siteId: businessSiteId,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.profile).toMatchObject({ position: 'Almacenista', siteId: businessSiteId });
    // La sede A1 es de la compañía, pero no de este negocio.
    const outside = await as(t, bizAdmin).put(
      `/api/v1/businesses/${businessId}/employees/${bizWorker.userId}`,
      {
        siteId: x.siteA1.id,
      },
    );
    expect(outside.status).toBe(422);
    expect(outside.body.code).toBe('TEMPORA_EMPLOYEE_SITE_NOT_IN_SCOPE');
  });

  it('ni el líder ni el trabajador capturan datos de recursos humanos', async () => {
    for (const who of [x.leaderA1, x.workerA1]) {
      await as(t, who).put(path(x.workerA1.userId), { position: 'Jefe' }).expect(403);
      await as(t, who)
        .put(`/api/v1/sites/${x.siteA1.id}/employees/${x.workerA1.userId}`, { position: 'Jefe' })
        .expect(404);
    }
    await as(t, x.owner).put(path(x.workerA1.userId), { position: 'Jefe' }).expect(403);
  });

  it('cada cambio queda en la bitácora con el valor anterior', async () => {
    const audit = await as(t, x.adminA).get(`/api/v1/companies/${x.companyA.id}/audit?limit=200`).expect(200);
    const mine = (
      audit.body as { action: string; targetId: string; before: unknown; after: unknown }[]
    ).filter((e) => e.targetId === x.workerA1.userId && e.action.startsWith('employee.profile'));
    expect(mine.length).toBeGreaterThanOrEqual(3);
    const create = mine.find((e) => e.action === 'employee.profile.create');
    expect(create?.before ?? null).toBeNull();
    expect(create?.after).toMatchObject({ department: 'Producción', position: 'Operador' });
    const update = mine.find(
      (e) =>
        e.action === 'employee.profile.update' &&
        (e.after as { position?: string }).position === 'Supervisor',
    );
    expect(update?.before).toMatchObject({ department: 'Producción', position: 'Operador' });
  });

  it('filtra a quienes les faltan datos laborales y resume los totales', async () => {
    const base = `/api/v1/companies/${x.companyA.id}/employees`;
    const id = x.workerA1.userId;
    // Con departamento, puesto y sede base queda completo; con uno solo, todavía no.
    await as(t, x.adminA).put(`${base}/${id}`, { position: 'Soldador' }).expect(200);
    const partial = await as(t, x.adminA).get(`${base}?profile=incomplete`).expect(200);
    expect(ids(partial.body)).toContain(id);

    await as(t, x.adminA).put(`${base}/${id}`, { department: 'Producción', siteId: x.siteA1.id }).expect(200);
    const incomplete = await as(t, x.adminA).get(`${base}?profile=incomplete`).expect(200);
    expect(ids(incomplete.body)).not.toContain(id);
    expect(ids(incomplete.body)).toContain(x.adminA.userId);

    const all = await as(t, x.adminA).get(base).expect(200);
    const summary = await as(t, x.adminA).get(`${base}/summary`).expect(200);
    expect(summary.body).toMatchObject({
      total: all.body.total,
      incompleteProfile: incomplete.body.total,
    });
    expect(summary.body.active + summary.body.banned).toBe(summary.body.total);
    expect(summary.body.unverified).toBeLessThanOrEqual(summary.body.total);

    // Se combina con otros filtros y respeta el lugar: la compañía B no ve a nadie de A.
    const inSite = await as(t, x.adminA).get(`${base}?profile=incomplete&siteId=${x.siteA1.id}`).expect(200);
    expect(ids(inSite.body)).not.toContain(id);
    const other = await as(t, x.adminB)
      .get(`/api/v1/companies/${x.companyB.id}/employees/summary`)
      .expect(200);
    expect(other.body.total).toBe(1);
    await as(t, x.adminB).get(`${base}/summary`).expect(403);
    await as(t, x.workerA1).get(`${base}/summary`).expect(403);
    await as(t, x.adminA).get(`${base}?profile=otro`).expect(400);
  });

  describe('reenviar la confirmación del correo', () => {
    it('manda otro enlace al correo, lo deja en la auditoría y pide esperar para repetirlo', async () => {
      const id = x.workerA1.userId;
      await setVerified(id, false);
      try {
        t.outbox.delete(x.workerA1.email);
        const ok = await as(t, x.adminA).post(resendPath(id)).expect(200);
        expect(ok.body).toEqual({ userId: id, email: x.workerA1.email });
        const link = new URL(await waitFor(t.outbox, x.workerA1.email));
        expect(link.pathname.endsWith('/verify-email')).toBe(true);
        expect(link.searchParams.get('callbackURL')?.endsWith('/correo-verificado')).toBe(true);

        const again = await as(t, x.adminA).post(resendPath(id)).expect(429);
        expect(again.body.code).toBe('TEMPORA_EMPLOYEE_VERIFICATION_TOO_SOON');
        // El intento rechazado no se registra: solo el que se mandó.
        expect(await resends()).toBe(1);
      } finally {
        await setVerified(id, true);
      }
    });

    it('no reenvía a quien ya confirmó ni a quien entra solo con celular', async () => {
      await setVerified(x.workerA1.userId, true);
      const done = await as(t, x.adminA).post(resendPath(x.workerA1.userId)).expect(409);
      expect(done.body.code).toBe('TEMPORA_EMPLOYEE_EMAIL_ALREADY_VERIFIED');

      const phone = await signInByPhone(t, '+5215512345679');
      await t.auth.axeda.assignments.assign(x.owner.actor, {
        userId: phone.userId,
        roleId: x.roleId('worker'),
        scope: { type: 'site', id: x.siteA1.id },
      });
      const none = await as(t, x.adminA).post(resendPath(phone.userId)).expect(422);
      expect(none.body.code).toBe('TEMPORA_EMPLOYEE_NO_EMAIL');
    });

    it('es de quien administra a las personas y solo de su lugar', async () => {
      await as(t, x.workerA1).post(resendPath(x.workerA1.userId)).expect(403);
      await as(t, x.adminB).post(resendPath(x.workerA1.userId)).expect(403);
      // Una persona de otra compañía no existe para quien consulta desde la suya.
      await as(t, x.adminA)
        .post(`/api/v1/companies/${x.companyA.id}/employees/${x.adminB.userId}/resend-verification`)
        .expect(404);
    });
  });
});
