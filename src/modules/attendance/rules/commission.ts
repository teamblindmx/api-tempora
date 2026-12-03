import { EXIT_WINDOW_MIN } from './exit.js';

/**
 * Comisiones (regla 11, ADR 0018): el líder marca a alguien "en comisión" con motivo y hora. Cuenta
 * como jornada trabajada y no genera retardo ni falta. Funciones puras: qué excusa una comisión.
 */

const MIN = 60_000;

/** Duración máxima de una comisión con hora de fin. */
export const COMMISSION_MAX_HOURS = 24;
/** Días hacia atrás y hacia adelante en que se puede marcar una comisión (igual que el marcado manual). */
export const COMMISSION_MAX_DAYS = 7;

export interface CommissionWindow {
  startsAt: Date;
  /** Null: hasta el cierre del turno. */
  endsAt: Date | null;
}

/**
 * ¿La comisión excusa el retardo? Sí si empezó a más tardar cuando empezaría a contar el retardo
 * (entrada oficial más tolerancia): estuvo en comisión desde el inicio del turno y llegó después. Sin
 * horario en la sede, si empezó antes de la entrada. Una comisión en la tarde no excusa llegar tarde
 * en la mañana.
 */
export function excusesLateness(
  c: CommissionWindow,
  checkInAt: Date,
  shiftStart: Date | null,
  toleranceMin: number,
): boolean {
  const limit = shiftStart ? shiftStart.getTime() + toleranceMin * MIN : checkInAt.getTime();
  return c.startsAt.getTime() <= limit;
}

/**
 * ¿La comisión cubre el resto del turno a la hora de `exitAt`? Entonces salir antes del cierre no
 * es "salida anticipada" que necesite motivo del trabajador (el motivo es el de la comisión) y no va
 * a revisión por horario. Debe haber empezado y no terminar antes de que se habilite la salida normal.
 */
export function coversExit(c: CommissionWindow, exitAt: Date, scheduledEnd: Date): boolean {
  if (c.startsAt > exitAt) return false;
  return c.endsAt === null || c.endsAt.getTime() >= scheduledEnd.getTime() - EXIT_WINDOW_MIN * MIN;
}

/** Minutos en comisión: hasta `endsAt` o, sin ella, hasta el cierre del turno. Null si no se sabe. */
export function commissionMinutes(c: CommissionWindow, scheduledEnd: Date | null): number | null {
  const end = c.endsAt ?? scheduledEnd;
  if (!end) return null;
  return Math.max(0, Math.round((end.getTime() - c.startsAt.getTime()) / MIN));
}
