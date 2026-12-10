import { describe, expect, it, vi } from 'vitest';
import type { PhoneMessage, PhoneSender } from '../messaging.js';
import { type NamedSender, routed, sendWithFallback } from './fallback.js';

const ok = () => ({ send: vi.fn<PhoneSender['send']>(async () => {}) });
const failing = (msg: string) => ({
  send: vi.fn<PhoneSender['send']>(async () => {
    throw new Error(msg);
  }),
});
const otp: PhoneMessage = { kind: 'otp', code: '123456' };
const invitation: PhoneMessage = {
  kind: 'invitation',
  url: 'https://app.tempora.mx/invitacion?token=abc',
  business: 'Acme',
  place: 'sede Guadalajara',
};
const TO = '+525512345678';

describe('sendWithFallback', () => {
  it('si el principal funciona, no toca el respaldo', async () => {
    const whatsapp = ok();
    const sms = ok();
    await sendWithFallback(
      [
        { name: 'whatsapp', channel: 'whatsapp', sender: whatsapp },
        { name: 'twilio', channel: 'sms', sender: sms },
      ],
      TO,
      otp,
    );
    expect(whatsapp.send).toHaveBeenCalledOnce();
    expect(sms.send).not.toHaveBeenCalled();
  });

  it('si el principal falla, usa el respaldo y lo registra sin el código', async () => {
    const sms = ok();
    const log = vi.fn<(msg: string) => void>();
    await sendWithFallback(
      [
        { name: 'whatsapp', channel: 'whatsapp', sender: failing('sin plantilla') },
        { name: 'twilio', channel: 'sms', sender: sms },
      ],
      TO,
      otp,
      log,
    );
    expect(sms.send).toHaveBeenCalledWith(TO, otp);
    expect(log).toHaveBeenCalledWith('[mensajes] falló whatsapp: sin plantilla; se intenta con twilio');
    expect(String(log.mock.calls)).not.toMatch(/123456/);
  });

  it('si todos fallan, lanza AggregateError con cada error', async () => {
    const err = await sendWithFallback(
      [
        { name: 'a', channel: 'whatsapp', sender: failing('uno') },
        { name: 'b', channel: 'sms', sender: failing('dos') },
      ],
      TO,
      otp,
      () => {},
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).errors).toHaveLength(2);
  });
});

const setup = () => {
  const calls: string[] = [];
  const named = (name: string, channel: NamedSender['channel']): NamedSender => ({
    name,
    channel,
    sender: {
      async send() {
        calls.push(name);
        throw new Error('x');
      },
    },
  });
  // El orden de configuración no importa: decide el tipo de mensaje o la preferencia.
  const sender = routed([named('twilio', 'sms'), named('whatsapp', 'whatsapp')], () => {});
  return { calls, sender };
};

describe('routed (ADR 0021)', () => {
  it('el código, el de contraseña nueva y la invitación van primero por WhatsApp (ADR 0024)', async () => {
    for (const message of [otp, invitation, { kind: 'password-reset', code: '111111' } as const]) {
      const a = setup();
      await a.sender.send(TO, message).catch(() => {});
      expect(a.calls).toEqual(['whatsapp', 'twilio']);
    }
  });

  it('la configuración puede mandar la invitación primero por SMS', async () => {
    const calls: string[] = [];
    const named = (name: string, channel: NamedSender['channel']): NamedSender => ({
      name,
      channel,
      sender: {
        async send() {
          calls.push(name);
          throw new Error('x');
        },
      },
    });
    const sender = routed([named('whatsapp', 'whatsapp'), named('twilio', 'sms')], () => {}, {
      invitation: 'sms',
    });
    await sender.send(TO, invitation).catch(() => {});
    await sender.send(TO, otp).catch(() => {});
    expect(calls).toEqual(['twilio', 'whatsapp', 'whatsapp', 'twilio']);
  });

  it('el canal que se pide va primero', async () => {
    const a = setup();
    await a.sender.send(TO, otp, 'sms').catch(() => {});
    expect(a.calls).toEqual(['twilio', 'whatsapp']);
  });

  it('con un solo canal, ese', async () => {
    const sms = ok();
    await routed([{ name: 'twilio', channel: 'sms', sender: sms }]).send(TO, otp, 'whatsapp');
    expect(sms.send).toHaveBeenCalledWith(TO, otp);
  });
});
