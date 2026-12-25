import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { env } from '../../src/core/config/env.js';
import { resendApiKey, sendMail } from '../../src/workers/mailer.js';

const mail = { from: 'SyncUp <a@b.co>', to: 'rhea@example.com', subject: 'Hi', html: '<p>Hi</p>' };
const settings = env as unknown as Record<string, string | undefined>;
const before = { ...settings };

beforeEach(() => vi.stubGlobal('fetch', vi.fn()));
afterEach(() => { Object.assign(settings, before); vi.unstubAllGlobals(); });

describe('finding the Resend key', () => {
  it('accepts either place it may be set, and nothing else', () => {
    Object.assign(settings, { RESEND_API_KEY: undefined, SMTP_HOST: undefined, SMTP_PASS: undefined });
    expect(resendApiKey()).toBeUndefined();
    Object.assign(settings, { SMTP_HOST: 'smtp.resend.com', SMTP_PASS: 're_old' });
    expect(resendApiKey()).toBe('re_old');
    settings.RESEND_API_KEY = 're_new';
    expect(resendApiKey()).toBe('re_new');
    Object.assign(settings, { RESEND_API_KEY: undefined, SMTP_HOST: 'smtp.other.com', SMTP_PASS: 'secret' });
    expect(resendApiKey()).toBeUndefined();
  });
});

describe('sending', () => {
  it('posts the message to Resend', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ id: 'm1' })));
    await expect(sendMail(mail, 're_key')).resolves.toBe('m1');

    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe('https://api.resend.com/emails');
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer re_key');
    expect(JSON.parse(init!.body as string)).toEqual({ ...mail, to: ['rhea@example.com'] });
  });

  it('throws when refused, so the job is retried', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response('domain not verified', { status: 403 }));
    await expect(sendMail(mail, 're_key')).rejects.toThrow('Resend API 403');
  });
});
