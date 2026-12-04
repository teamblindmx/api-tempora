import { describe, expect, it } from 'vitest';
import { isPushEndpoint, noticePayload, noticeText, shortDate, topicOf } from './push.rules.js';

describe('isPushEndpoint', () => {
  it('acepta los servicios de push de los navegadores', () => {
    for (const e of [
      'https://fcm.googleapis.com/fcm/send/abc:APA91b',
      'https://updates.push.services.mozilla.com/wpush/v2/gAAAA',
      'https://web.push.apple.com/QGuQyavXutnMH',
      'https://wns2-by3p.notify.windows.com/w/?token=BQYAAA',
    ]) {
      expect(isPushEndpoint(e), e).toBe(true);
    }
  });

  it('rechaza cualquier otra dirección (la API haría la petición: SSRF)', () => {
    for (const e of [
      'http://fcm.googleapis.com/fcm/send/x',
      'https://fcm.googleapis.com:8443/fcm/send/x',
      'https://user:pw@fcm.googleapis.com/x',
      'https://fcm.googleapis.com.evil.example/x',
      'https://evilfcm.googleapis.com/x',
      'https://169.254.169.254/latest/meta-data',
      'https://localhost/x',
      'https://notify.windows.com.evil/x',
      'no es url',
    ]) {
      expect(isPushEndpoint(e), e).toBe(false);
    }
  });
});

describe('texto de los avisos', () => {
  it('fecha corta en español', () => {
    expect(shortDate('2026-12-03')).toBe('3 dic');
    expect(shortDate('2027-01-15')).toBe('15 ene');
  });

  it('cada tipo tiene su título, con la sede y sin datos de la persona', () => {
    const base = { workDate: '2026-12-03', detail: [] };
    expect(noticeText({ ...base, kind: 'justification', detail: ['absence'] }, 'Guadalajara')).toEqual({
      title: 'Justificación nueva',
      body: 'Guadalajara: llegó una justificación del 3 dic para aprobar o rechazar.',
    });
    expect(noticeText({ ...base, kind: 'overtime-limit', detail: ['reached'] }, 'GDL').title).toBe(
      'Tope de horas dobles',
    );
    expect(noticeText({ ...base, kind: 'overtime-limit', detail: ['near'] }, 'GDL').title).toBe(
      'Cerca del tope de horas dobles',
    );
    expect(noticeText({ ...base, kind: 'algo-nuevo' }, 'GDL').title).toBe('Aviso nuevo');
  });

  it('la carga lleva el aviso para abrirlo y un tema de 32 caracteres', () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const p = noticePayload(
      { id, siteId: 's1', kind: 'attendance-review', detail: ['outside-radius'], workDate: '2026-12-03' },
      'GDL',
    );
    expect(p.tag).toBe(`notice-${id}`);
    expect(p.data).toEqual({
      type: 'notice',
      noticeId: id,
      siteId: 's1',
      kind: 'attendance-review',
      workDate: '2026-12-03',
    });
    expect(topicOf(id)).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(p).length).toBeLessThan(4000);
  });
});

describe('llaves VAPID', () => {
  it('las que genera web-push tienen el formato que pide la configuración', async () => {
    const { generateVAPIDKeys } = await import('web-push');
    const { publicKey, privateKey } = generateVAPIDKeys();
    expect(publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    expect(privateKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
