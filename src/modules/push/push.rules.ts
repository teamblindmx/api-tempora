/**
 * Reglas de las notificaciones push (ADR 0021), sin base de datos: qué servicios de push se aceptan y
 * qué dice cada aviso.
 */

/**
 * Servicios de push de los navegadores. La API hace una petición a la URL de cada suscripción, así
 * que solo acepta estos dominios: si no, cualquiera con sesión podría hacer que la API llame a una
 * dirección interna (SSRF).
 */
const PUSH_HOSTS: readonly RegExp[] = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge en Android, Samsung Internet
  /^updates\.push\.services\.mozilla\.com$/, // Firefox
  /^web\.push\.apple\.com$/, // Safari (iPhone con la app en la pantalla de inicio, Mac)
  /^[a-z0-9-]+\.notify\.windows\.com$/, // Edge en Windows
];

export function isPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    PUSH_HOSTS.some((h) => h.test(url.hostname))
  );
}

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

/** "2026-12-03" → "3 dic". */
export function shortDate(date: string): string {
  const [, m, d] = date.split('-').map(Number);
  return `${d} ${MONTHS[(m ?? 1) - 1]}`;
}

/**
 * Título y texto de la notificación de un aviso. Sin el nombre de la persona: la notificación se ve
 * en la pantalla bloqueada, y el detalle está en la lista de avisos de la app.
 */
export function noticeText(
  n: { kind: string; detail: readonly string[]; workDate: string },
  siteName: string,
): { title: string; body: string } {
  const day = shortDate(n.workDate);
  switch (n.kind) {
    case 'attendance-review':
      return { title: 'Jornada por revisar', body: `${siteName}: una jornada del ${day} necesita revisión.` };
    case 'justification':
      return {
        title: 'Justificación nueva',
        body: `${siteName}: llegó una justificación del ${day} para aprobar o rechazar.`,
      };
    case 'overtime-limit':
      return n.detail[0] === 'reached'
        ? {
            title: 'Tope de horas dobles',
            body: `${siteName}: alguien llegó al tope de horas dobles de la semana del ${day}.`,
          }
        : {
            title: 'Cerca del tope de horas dobles',
            body: `${siteName}: alguien está cerca del tope de horas dobles de la semana del ${day}.`,
          };
    case 'justification-dispute':
      return {
        title: 'Justificación en disputa',
        body: `${siteName}: una justificación rechazada del ${day} pasó a Recursos Humanos.`,
      };
    case 'site-change':
      return { title: 'Cambio de sede', body: `${siteName}: alguien cambió de sede (${day}).` };
    case 'acting-leader':
      return { title: 'Encargado', body: `${siteName}: hay un cambio de encargado (${day}).` };
    case 'record-disagreement':
      return {
        title: 'Constancia en desacuerdo',
        body: `${siteName}: alguien no está de acuerdo con su registro desde el ${day}.`,
      };
    case 'absence-streak':
      return {
        title: 'Faltas seguidas',
        body: `${siteName}: alguien lleva ${n.detail[0] ?? 3} días seguidos sin registro desde el ${day}.`,
      };
    case 'payroll-close':
      return {
        title: 'Cierre de nómina',
        body: `${siteName}: la semana cierra el ${shortDate(n.detail[1] ?? n.workDate)} y hay ${plural(n.detail[0], 'jornada por revisar', 'jornadas por revisar')}.`,
      };
    case 'pending-consent':
      return {
        title: 'Faltan aceptaciones',
        body: `${siteName}: hay personas sin aceptar el aviso de privacidad o el acuerdo del registro.`,
      };
    case 'stale-invitation':
      return {
        title: 'Invitaciones sin aceptar',
        body: `${siteName}: ${plural(n.detail[0], 'invitación lleva', 'invitaciones llevan')} varios días sin aceptarse.`,
      };
    case 'site-without-leader':
      return { title: 'Sede sin líder', body: `${siteName}: nadie atiende la sede como líder.` };
    case 'no-daily-code':
      return {
        title: 'Sin código del día',
        body: `${siteName}: hoy nadie ha generado el código de entrada.`,
      };
    case 'daily-summary':
      return {
        title: 'Resumen del día',
        body: `${siteName}, ${day}: ${plural(n.detail[0], 'falta', 'faltas')} y ${plural(n.detail[1], 'jornada por revisar', 'jornadas por revisar')}.`,
      };
    case 'unusual-corrections':
      return {
        title: 'Muchos ajustes a mano',
        body: `${siteName}: esta semana hay más marcajes manuales y correcciones de lo normal.`,
      };
    case 'repeated-far-marks':
      return {
        title: 'Marcajes lejos de la sede',
        body: `${siteName}: alguien marcó ${n.detail[0] ?? 3} veces esta semana fuera del radio o sin ubicación.`,
      };
    case 'plan-limit': {
      const what = n.detail[0] === 'sites' ? 'sedes' : 'trabajadores';
      return n.detail[1] === 'reached'
        ? {
            title: 'Límite del plan',
            body: `Llegaste al límite de ${what} de tu plan (${n.detail[2]} de ${n.detail[3]}).`,
          }
        : {
            title: 'Cerca del límite del plan',
            body: `Usas ${n.detail[2]} de ${n.detail[3]} ${what} de tu plan.`,
          };
    }
    default:
      return { title: 'Aviso nuevo', body: `${siteName}: hay un aviso nuevo.` };
  }
}

/** "1 falta", "3 faltas". */
function plural(count: string | undefined, one: string, many: string): string {
  const n = Number(count ?? 0);
  return `${n} ${n === 1 ? one : many}`;
}

/** Lo que recibe el service worker del frontend (JSON, menos de 4 KB). */
export interface PushPayload {
  title: string;
  body: string;
  /** Agrupa: una notificación nueva del mismo aviso reemplaza a la anterior en el teléfono. */
  tag: string;
  data:
    { type: 'notice'; noticeId: string; siteId: string; kind: string; workDate: string } | { type: 'test' };
}

export function noticePayload(
  n: { id: string; siteId: string; kind: string; detail: readonly string[]; workDate: string },
  siteName: string,
): PushPayload {
  return {
    ...noticeText(n, siteName),
    tag: `notice-${n.id}`,
    data: { type: 'notice', noticeId: n.id, siteId: n.siteId, kind: n.kind, workDate: n.workDate },
  };
}

/** Tema de Web Push: hasta 32 caracteres base64url; el id del aviso sin guiones tiene 32. */
export const topicOf = (noticeId: string) => noticeId.replaceAll('-', '');
