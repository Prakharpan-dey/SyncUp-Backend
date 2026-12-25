import { env } from '../core/config/env.js';

const RESEND_ENDPOINT = 'https://api.resend.com/emails';

export type Mail = { from: string; to: string; subject: string; html: string };

/**
 * Resend's HTTP API key, or undefined when email is not set up.
 *
 * Email goes over HTTPS rather than SMTP: Railway and most other hosts block the
 * SMTP ports, so a perfectly valid SMTP setup still timed out on connect.
 *
 * SMTP_PASS is accepted when the host is Resend, since it is the same
 * credential, so a deployment configured that way keeps working as it is.
 */
export function resendApiKey(): string | undefined {
  if (env.RESEND_API_KEY) return env.RESEND_API_KEY;
  if (env.SMTP_HOST?.includes('resend.com')) return env.SMTP_PASS || undefined;
  return undefined;
}

/** Sends one email and returns Resend's id for it. Throws if it was refused. */
export async function sendMail(mail: Mail, apiKey: string): Promise<string> {
  const response = await fetch(RESEND_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: mail.from,
      to: [mail.to],
      subject: mail.subject,
      html: mail.html,
    }),
    signal: AbortSignal.timeout(15_000),
  });

  const body = await response.text();
  if (!response.ok) {
    // Resend puts the actionable reason in the body — most often an
    // unverified sender domain.
    throw new Error(`Resend API ${response.status}: ${body}`);
  }

  return (JSON.parse(body) as { id?: string }).id ?? 'unknown';
}
