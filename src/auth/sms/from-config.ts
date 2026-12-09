import type { AppConfig } from '../../config/config.js';
import { consolePhone, type PhoneSender, textChannel } from '../messaging.js';
import { type NamedSender, routed } from './fallback.js';
import { twilioSms } from './twilio.js';
import { metaWhatsApp } from './whatsapp.js';

/**
 * Canales de mensajes al teléfono según la configuración (ADR 0021 y 0024): WhatsApp (Meta) si
 * WHATSAPP_PROVIDER=meta y SMS (Twilio) si SMS_PROVIDER=twilio, cada uno respaldo del otro. Sin
 * ninguno, la consola (solo desarrollo).
 */
export function phoneFromConfig(config: AppConfig): PhoneSender {
  const channels: NamedSender[] = [];
  if (config.WHATSAPP_PROVIDER === 'meta') {
    channels.push({
      name: 'whatsapp',
      channel: 'whatsapp',
      sender: metaWhatsApp({
        accessToken: config.WHATSAPP_ACCESS_TOKEN!,
        phoneNumberId: config.WHATSAPP_PHONE_NUMBER_ID!,
        apiVersion: config.WHATSAPP_API_VERSION,
        otpTemplate: config.WHATSAPP_OTP_TEMPLATE,
        invitationTemplate: config.WHATSAPP_INVITATION_TEMPLATE,
        language: config.WHATSAPP_TEMPLATE_LANGUAGE,
      }),
    });
  }
  if (config.SMS_PROVIDER === 'twilio') {
    channels.push({
      name: 'twilio',
      channel: 'sms',
      sender: textChannel(
        twilioSms({
          accountSid: config.TWILIO_ACCOUNT_SID!,
          authToken: config.TWILIO_AUTH_TOKEN!,
          apiKeySid: config.TWILIO_API_KEY_SID,
          from: config.TWILIO_FROM,
          messagingServiceSid: config.TWILIO_MESSAGING_SERVICE_SID,
        }),
      ),
    });
  }
  return channels.length === 0
    ? consolePhone
    : routed(channels, undefined, { invitation: config.INVITATION_PHONE_CHANNEL });
}
