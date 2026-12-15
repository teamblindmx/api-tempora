import { Injectable } from '@nestjs/common';
import { TenantDb } from '../../database/tenant-db.service.js';
import { PayrollExportService } from './payroll-export.service.js';
import { dayCounts, type HoursEntry, summarizeHours } from './rules/hours.js';

const key = (userId: string, date: string) => `${userId}|${date}`;

/**
 * Concentrado de horas del periodo en el alcance de la ruta (sede, negocio o compañía): trabajadas,
 * normales y extra, con faltas, retardos y días especiales, por sede, por equipo y por persona. Usa lo
 * mismo que los archivos de nómina (jornadas, dobles y triples, faltas y justificaciones), así que cuadra
 * con lo que se descarga. No deja rastro en la auditoría: no sale ningún archivo. Nunca dinero (regla 17).
 */
@Injectable()
export class HoursService {
  constructor(
    private readonly payroll: PayrollExportService,
    private readonly db: TenantDb,
  ) {}

  async summary(from: string, to: string) {
    const { people, rows, commissionRows } = await this.payroll.incidences(from, to);
    const entries: HoursEntry[] = [];
    const rowOf = new Map(rows.map((r) => [key(r.record.userId, r.record.workDate), r]));

    for (const r of rows) {
      entries.push({
        siteId: r.record.siteId,
        siteName: r.siteName,
        userId: r.record.userId,
        name: r.name,
        counts: dayCounts(r.record.workedMinutes, r.split, r.day),
      });
    }
    // Las faltas cuentan en la sede de la persona; un retardo, en la sede de su jornada.
    for (const p of people) {
      for (const i of p.incidences) {
        if ((i.type === 'absence' || i.type === 'justifiedAbsence') && p.siteId) {
          entries.push({
            siteId: p.siteId,
            siteName: p.siteName,
            userId: p.userId,
            name: p.name,
            counts: i.type === 'absence' ? { absences: 1 } : { justifiedAbsences: 1 },
          });
        } else if (i.type === 'late') {
          const r = rowOf.get(key(p.userId, i.date));
          if (r) {
            entries.push({
              siteId: r.record.siteId,
              siteName: r.siteName,
              userId: p.userId,
              name: r.name,
              counts: { late: 1 },
            });
          }
        }
      }
    }
    for (const c of commissionRows) {
      if (!c.minutes) continue;
      entries.push({
        siteId: c.siteId,
        siteName: c.siteName,
        userId: c.userId,
        name: c.name,
        counts: { commissionMinutes: c.minutes },
      });
    }

    // El equipo de hoy de cada persona en cada sede (los equipos no guardan historia).
    const siteIds = [...new Set(entries.map((e) => e.siteId))];
    const userIds = [...new Set(entries.map((e) => e.userId))];
    const members =
      siteIds.length === 0
        ? []
        : await this.db.run((tx, companyId) =>
            tx.crewMember.findMany({
              where: { companyId, siteId: { in: siteIds }, userId: { in: userIds } },
              select: { siteId: true, userId: true, crew: { select: { id: true, name: true } } },
            }),
          );
    const crewOf = new Map(members.map((m) => [`${m.siteId}|${m.userId}`, m.crew]));
    return { from, to, ...summarizeHours(entries, crewOf) };
  }
}
