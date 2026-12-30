/** Outgoing email over SMTP. There is no mailer until SMTP is configured. */
import nodemailer from 'nodemailer';
import type { AppEnv } from '../../config/env';

export interface Mail {
  to: string[];
  subject: string;
  text: string;
}

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

export function createMailer(env: AppEnv): Mailer | null {
  if (!env.SMTP_HOST || !env.SMTP_FROM) return null;
  const transport = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_PORT === 465,
    ...(env.SMTP_USER ? { auth: { user: env.SMTP_USER, pass: env.SMTP_PASS ?? '' } } : {}),
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
  const from = env.SMTP_FROM;
  return {
    async send(mail) {
      await transport.sendMail({ from, ...mail });
    },
  };
}
