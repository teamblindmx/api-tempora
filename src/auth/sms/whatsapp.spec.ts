import { describe, expect, it, vi } from 'vitest';
import { SmsSendError } from './twilio.js';
import { metaWhatsApp } from './whatsapp.js';

const options = {
  accessToken: 'EAAG-token',
  phoneNumberId: '1234567890',
  apiVersion: 'v25.0',
  otpTemplate: 'tempora_codigo',
  invitationTemplate: 'tempora_invitacion',
  language: 'es_MX',
};

function fakeFetch(status: number, body: unknown = {}) {
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));
}

describe('metaWhatsApp', () => {
  it('manda el código con la plantilla de autenticación (cuerpo y botón de copiar)', async () => {
    const f = fakeFetch(200, { messages: [{ id: 'wamid.1' }] });
    await metaWhatsApp({ ...options, fetch: f }).send('+525512345678', { kind: 'otp', code: '123456' });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('https://graph.facebook.com/v25.0/1234567890/messages');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer EAAG-token');
    expect(JSON.parse(init?.body as string)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '525512345678',
      type: 'template',
      template: {
        name: 'tempora_codigo',
        language: { code: 'es_MX' },
        components: [
          { type: 'body', parameters: [{ type: 'text', text: '123456' }] },
          { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: '123456' }] },
        ],
      },
    });
  });

  it('el código de contraseña nueva usa la misma plantilla de autenticación', async () => {
    const f = fakeFetch(200);
    await metaWhatsApp({ ...options, fetch: f }).send('+525512345678', {
      kind: 'password-reset',
      code: '246810',
    });
    const body = JSON.parse(f.mock.calls[0]![1]?.body as string);
    expect(body.template.name).toBe('tempora_codigo');
    expect(body.template.components).toEqual([
      { type: 'body', parameters: [{ type: 'text', text: '246810' }] },
      { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: '246810' }] },
    ]);
  });

  it('la invitación lleva quién invita y a dónde en el cuerpo, y solo el token en el botón', async () => {
    const f = fakeFetch(200);
    await metaWhatsApp({ ...options, fetch: f }).send('+525512345678', {
      kind: 'invitation',
      url: 'https://app.tempora.mx/invitacion?token=abc%2B1',
      business: 'Constructora Norte',
      place: 'sede Guadalajara',
    });
    const body = JSON.parse(f.mock.calls[0]![1]?.body as string);
    expect(body.template.name).toBe('tempora_invitacion');
    expect(body.template.components).toEqual([
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'Constructora Norte' },
          { type: 'text', text: 'sede Guadalajara' },
        ],
      },
      { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'abc+1' }] },
    ]);
  });

  it('un rechazo de Meta es SmsSendError con su código, sin el código de acceso', async () => {
    const f = fakeFetch(400, { error: { message: 'Template name does not exist', code: 132001 } });
    const err = await metaWhatsApp({ ...options, fetch: f })
      .send('+525512345678', { kind: 'otp', code: '654321' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SmsSendError);
    expect((err as SmsSendError).code).toBe(132001);
    expect((err as SmsSendError).message).not.toMatch(/654321|525512345678/);
  });

  it('un fallo de red también es SmsSendError', async () => {
    const f = vi.fn<typeof fetch>(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(
      metaWhatsApp({ ...options, fetch: f }).send('+525512345678', { kind: 'otp', code: '1' }),
    ).rejects.toBeInstanceOf(SmsSendError);
  });
});
