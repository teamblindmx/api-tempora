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
    default:
      return { title: 'Aviso nuevo', body: `${siteName}: hay un aviso nuevo.` };
  }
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
