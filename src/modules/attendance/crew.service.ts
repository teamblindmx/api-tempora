import { HttpStatus, Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { Prisma } from '../../../generated/prisma/client.js';
import { Clock } from '../../common/clock.js';
import { TenantDb } from '../../database/tenant-db.service.js';
import type { TransactionClient } from '../../database/prisma-client.js';
import type { RequestContext } from '../../tenancy/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import { fail, siteOrFail } from './attendance.records.js';
import { ATTENDANCE_ERRORS } from './attendance.schemas.js';
import { type Person, PeopleDirectory } from './people.js';

const unknownPerson = (userId: string): Person => ({ userId, name: '', phoneNumber: null, email: null });

interface CrewRow {
  id: string;
  siteId: string;
  name: string;
  restDays: number[];
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

const toDto = (c: CrewRow) => ({
  id: c.id,
  siteId: c.siteId,
  name: c.name,
  restDays: c.restDays,
  createdBy: c.createdBy,
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
});

const byName = (a: Person, b: Person) =>
  a.name.localeCompare(b.name, 'es') || a.userId.localeCompare(b.userId);

const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

/**
 * Cuadrillas (regla 16, ADR 0020): grupos de trabajadores de una sede con sus propios días de
 * descanso. Quien está en una descansa los días de su cuadrilla; quien no, los de la sede. Una persona
 * está a lo más en una cuadrilla por sede. Todo cambio queda en la auditoría.
 */
@Injectable()
export class CrewService {
  constructor(
    private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly people: PeopleDirectory,
    private readonly cls: ClsService<RequestContext>,
    private readonly clock: Clock,
  ) {}

  private context() {
    const siteId = this.cls.get('siteId');
    const actorId = this.cls.get('actor')?.userId;
    if (!siteId || !actorId) throw new Error('Esta operación necesita una ruta de sede y una sesión');
    return { siteId, actorId };
  }

  private exists(): never {
    fail(HttpStatus.CONFLICT, ATTENDANCE_ERRORS.crewExists, 'Ya hay una cuadrilla con ese nombre en la sede');
  }

  private async findOrFail(tx: TransactionClient, companyId: string, siteId: string, id: string) {
    const c = await tx.crew.findFirst({ where: { id, companyId, siteId } });
    if (!c) fail(HttpStatus.NOT_FOUND, ATTENDANCE_ERRORS.crewNotFound, 'No existe esa cuadrilla');
    return c;
  }

  /** Las cuadrillas de la sede con su gente, y quién no está en ninguna. */
  async list() {
    const { siteId } = this.context();
    const now = this.clock.now();
    const [roster, data] = await Promise.all([
      this.people.siteRoster(siteId, now),
      this.db.run(async (tx, companyId) => {
        const site = await siteOrFail(tx, companyId, siteId);
        const crews = await tx.crew.findMany({
          where: { companyId, siteId },
          include: { members: { select: { userId: true } } },
          orderBy: { name: 'asc' },
        });
        return { site, crews };
      }),
    ]);
    const inCrew = new Set(data.crews.flatMap((c) => c.members.map((m) => m.userId)));
    const people = await this.people.people([...inCrew]);
    return {
      siteId,
      siteRestDays: data.site.restDays,
      items: data.crews.map(({ members, ...c }) => ({
        crew: toDto(c),
        members: members.map((m) => people.get(m.userId) ?? unknownPerson(m.userId)).toSorted(byName),
      })),
      withoutCrew: roster.filter((p) => !inCrew.has(p.userId)),
    };
  }

  async create(input: { name: string; restDays: number[] }) {
    const { siteId, actorId } = this.context();
    const now = this.clock.now();
    try {
      return await this.db.run(async (tx, companyId) => {
        await siteOrFail(tx, companyId, siteId);
        const c = await tx.crew.create({
          data: {
            companyId,
            siteId,
            name: input.name,
            restDays: input.restDays,
            createdBy: actorId,
            createdAt: now,
          },
        });
        await this.audit.record(tx, companyId, {
          action: 'crew.create',
          targetType: 'crew',
          targetId: c.id,
          after: { siteId, name: c.name, restDays: c.restDays },
        });
        return toDto(c);
      });
    } catch (e) {
      if (isUnique(e)) this.exists();
      throw e;
    }
  }

  async update(id: string, input: { name: string; restDays: number[] }) {
    const { siteId } = this.context();
    try {
      return await this.db.run(async (tx, companyId) => {
        const before = await this.findOrFail(tx, companyId, siteId, id);
        const c = await tx.crew.update({
          where: { id },
          data: { name: input.name, restDays: input.restDays },
        });
        await this.audit.record(tx, companyId, {
          action: 'crew.update',
          targetType: 'crew',
          targetId: id,
          before: { name: before.name, restDays: before.restDays },
          after: { name: c.name, restDays: c.restDays },
        });
        return toDto(c);
      });
    } catch (e) {
      if (isUnique(e)) this.exists();
      throw e;
    }
  }

  /** Borra una cuadrilla vacía. */
  remove(id: string) {
    const { siteId } = this.context();
    return this.db.run(async (tx, companyId) => {
      const c = await this.findOrFail(tx, companyId, siteId, id);
      const members = await tx.crewMember.count({ where: { companyId, crewId: id } });
      if (members > 0) {
        fail(
          HttpStatus.CONFLICT,
          ATTENDANCE_ERRORS.crewNotEmpty,
          'La cuadrilla tiene gente: quítala o muévela a otra antes de borrarla',
        );
      }
      await tx.crew.delete({ where: { id } });
      await this.audit.record(tx, companyId, {
        action: 'crew.delete',
        targetType: 'crew',
        targetId: id,
        before: { siteId, name: c.name, restDays: c.restDays },
      });
    });
  }

  /** Pone a alguien de la sede en la cuadrilla (si estaba en otra de la sede, lo mueve). */
  async addMember(crewId: string, userId: string) {
    const { siteId, actorId } = this.context();
    const now = this.clock.now();
    if (userId === actorId) {
      fail(
        HttpStatus.FORBIDDEN,
        ATTENDANCE_ERRORS.manualSelf,
        'No puedes cambiar tus propios días de descanso',
      );
    }
    const roster = await this.people.siteRoster(siteId, now);
    if (!roster.some((p) => p.userId === userId)) {
      fail(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ATTENDANCE_ERRORS.notSiteEmployee,
        'Esa persona no está asignada a esta sede',
      );
    }
    return this.db.run(async (tx, companyId) => {
      const crew = await this.findOrFail(tx, companyId, siteId, crewId);
      const current = await tx.crewMember.findFirst({ where: { companyId, siteId, userId } });
      const data = { crewId, addedBy: actorId, addedAt: now };
      const m = current
        ? await tx.crewMember.update({ where: { id: current.id }, data })
        : await tx.crewMember.create({ data: { companyId, siteId, userId, ...data } });
      if (current?.crewId !== crewId) {
        await this.audit.record(tx, companyId, {
          action: current ? 'crew.member.move' : 'crew.member.add',
          targetType: 'crew',
          targetId: crewId,
          before: current ? { crewId: current.crewId } : undefined,
          after: { userId, crewId, crewName: crew.name, restDays: crew.restDays },
        });
      }
      return {
        crewId,
        siteId,
        userId,
        addedBy: m.addedBy,
        addedAt: m.addedAt.toISOString(),
        movedFrom: current && current.crewId !== crewId ? current.crewId : null,
      };
    });
  }

  /** Saca a alguien de la cuadrilla: vuelve a descansar los días de la sede. */
  removeMember(crewId: string, userId: string) {
    const { siteId, actorId } = this.context();
    if (userId === actorId) {
      fail(
        HttpStatus.FORBIDDEN,
        ATTENDANCE_ERRORS.manualSelf,
        'No puedes cambiar tus propios días de descanso',
      );
    }
    return this.db.run(async (tx, companyId) => {
      await this.findOrFail(tx, companyId, siteId, crewId);
      const removed = await tx.crewMember.deleteMany({ where: { companyId, siteId, crewId, userId } });
      if (removed.count === 0) {
        fail(
          HttpStatus.NOT_FOUND,
          ATTENDANCE_ERRORS.crewMemberNotFound,
          'Esa persona no está en esa cuadrilla',
        );
      }
      await this.audit.record(tx, companyId, {
        action: 'crew.member.remove',
        targetType: 'crew',
        targetId: crewId,
        before: { userId, crewId },
      });
    });
  }
}
