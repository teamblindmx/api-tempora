import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../config/config.js';
import { consolePhone } from '../messaging.js';
import { phoneFromConfig } from './from-config.js';

const base = {
  DATABASE_URL: 'postgresql://tempora_app:app@localhost:5432/tempora',
  DATABASE_URL_AUTH: 'postgresql://tempora_auth:auth@localhost:5432/tempora',
  BETTER_AUTH_SECRET: 'x'.repeat(33),
  BETTER_AUTH_URL: 'http://localhost:3000',
  TRUSTED_ORIGINS: 'http://localhost:5173',
};
const sid = 'AC' + 'a'.repeat(32);
const twilio = {
  SMS_PROVIDER: 'twilio',
  TWILIO_ACCOUNT_SID: sid,
  TWILIO_AUTH_TOKEN: 'b'.repeat(32),
  TWILIO_FROM: '+15005550006',
};
const whatsapp = {
  WHATSAPP_PROVIDER: 'meta',
  WHATSAPP_ACCESS_TOKEN: 'EAAG' + 'c'.repeat(40),
  WHATSAPP_PHONE_NUMBER_ID: '123456789012345',
};

afterEach(() => vi.unstubAllGlobals());

describe('phoneFromConfig', () => {
  it('en desarrollo usa la consola', () => {
    expect(phoneFromConfig(loadConfig(base))).toBe(consolePhone);
  });

  it('con SMS_PROVIDER=twilio envía por la API de Twilio', async () => {
    const f = vi.fn<typeof fetch>(async () => new Response('{}', { status: 201 }));
    vi.stubGlobal('fetch', f);
    await phoneFromConfig(loadConfig({ ...base, ...twilio })).send('+525512345678', {
      kind: 'otp',
      code: '123456',
    });
    expect(f.mock.calls[0]![0]).toContain(`/Accounts/${sid}/Messages.json`);
  });

  it('con los dos, el código va por WhatsApp y, si Meta lo rechaza, por SMS', async () => {
    const f = vi.fn<typeof fetch>(async (url) =>
      (url as string).includes('graph.facebook.com')
        ? new Response(JSON.stringify({ error: { code: 132001 } }), { status: 404 })
        : new Response('{}', { status: 201 }),
    );
    vi.stubGlobal('fetch', f);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await phoneFromConfig(loadConfig({ ...base, ...twilio, ...whatsapp })).send('+525512345678', {
      kind: 'otp',
      code: '123456',
    });
    const urls = f.mock.calls.map((c) => c[0] as string);
    expect(urls[0]).toBe('https://graph.facebook.com/v25.0/123456789012345/messages');
    expect(urls[1]).toContain('api.twilio.com');
  });

  it('la invitación va primero por WhatsApp; con INVITATION_PHONE_CHANNEL=sms, primero por SMS', async () => {
    const f = vi.fn<typeof fetch>(async (url) =>
      (url as string).includes('graph.facebook.com')
        ? new Response('{}', { status: 200 })
        : new Response('{}', { status: 201 }),
    );
    vi.stubGlobal('fetch', f);
    const invitation = {
      kind: 'invitation',
      url: 'https://app.tempora.mx/invitacion?token=abc',
      business: 'Acme',
      place: 'sede Guadalajara',
    } as const;
    await phoneFromConfig(loadConfig({ ...base, ...twilio, ...whatsapp })).send('+525512345678', invitation);
    await phoneFromConfig(
      loadConfig({ ...base, ...twilio, ...whatsapp, INVITATION_PHONE_CHANNEL: 'sms' }),
    ).send('+525512345678', invitation);
    const urls = f.mock.calls.map((c) => c[0] as string);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain('graph.facebook.com');
    expect(urls[1]).toContain('api.twilio.com');
  });
});
