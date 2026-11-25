import nodemailer from 'nodemailer';
import { Resend } from 'resend';

export function escapeHtml(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#039;');
}

function sanitizeProviderError(error) {
  const raw = typeof error === 'string' ? error : error?.message || error?.name || 'Provider rejected message';
  return (
    String(raw)
      .replace(/\b(re|sk|pk|Bearer)[_-]?[A-Za-z0-9._-]{8,}\b/gi, '[REDACTED]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160) || 'Provider rejected message'
  );
}

export function bookitOrigin() {
  // Preview receipts must return to the deployment that issued them.
  if (process.env.VERCEL_ENV === 'preview' && !process.env.VERCEL_URL) {
    throw new Error('Preview deployment origin is not configured');
  }
  const origin = process.env.VERCEL_ENV === 'preview' && process.env.VERCEL_URL
    ? `https://${process.env.VERCEL_URL}` : process.env.NEXTAUTH_URL || 'https://fivesarena.com';
  const url = new URL(origin);
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Invalid Bookit origin');
  return url.origin;
}

async function sendViaGmail(nodemailerLib, { to, subject, html, provider = 'gmail' }) {
  const transport = nodemailerLib.createTransport({
    service: 'gmail',
    auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
    connectionTimeout: 5000,
    socketTimeout: 10000,
  });
  try {
    const info = await transport.sendMail({ from: process.env.GMAIL_USER, to, subject, html });
    return { success: info.accepted?.length > 0, provider, providerMessageId: info.messageId };
  } catch {
    return { success: false, uncertain: true, provider, reason: 'SMTP outcome requires review' };
  } finally {
    transport.close?.();
  }
}

/** A sandbox never falls through to real credentials or arbitrary SMTP hosts. */
export async function sendTransactionalEmail({ to, subject, html, idempotencyKey }, deps = {}) {
  const { ResendClass = Resend, nodemailerLib = nodemailer } = deps;
  const sandbox = process.env.BOOKIT_EMAIL_MODE === 'sandbox';
  if (!sandbox && process.env.BOOKING_COMMUNICATIONS_ENABLED !== 'true') {
    return { success: false, skipped: true, reason: 'Communications not enabled' };
  }
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return { success: false, skipped: true, reason: 'Missing or invalid destination' };
  }
  const from = process.env.BOOKING_EMAIL_FROM || 'Bookit <bookings@fivesarena.com>';
  if (sandbox) {
    const allowed = (process.env.BOOKIT_TEST_EMAIL_ALLOWLIST || '').split(',').map((v) => v.trim().toLowerCase());
    if (!allowed.includes(to.toLowerCase())) {
      return { success: false, skipped: true, reason: 'Destination outside sandbox allowlist' };
    }
    const port = Number(process.env.BOOKIT_TEST_SMTP_PORT);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid sandbox SMTP port');
    const transport = nodemailerLib.createTransport({
      host: '127.0.0.1',
      port,
      secure: false,
      connectionTimeout: 3000,
      socketTimeout: 5000,
      ignoreTLS: true,
    });
    try {
      const info = await transport.sendMail({ from, to, subject, html });
      return { success: info.accepted?.length > 0, provider: 'sandbox-smtp', providerMessageId: info.messageId };
    } catch {
      return { success: false, uncertain: true, provider: 'sandbox-smtp', reason: 'SMTP outcome requires review' };
    } finally {
      transport.close?.();
    }
  }

  // Try Resend first. An explicit pre-acceptance rejection ({ error }) can fall
  // back to Gmail SMTP, whereas an ambiguous thrown exception stays uncertain.
  if (process.env.RESEND_API_KEY) {
    try {
      const { data, error } = await new ResendClass(process.env.RESEND_API_KEY).emails.send(
        { from, to: [to], subject, html },
        { idempotencyKey },
      );
      if (error) {
        const reason = sanitizeProviderError(error);
        console.warn('[TRANSACTIONAL_EMAIL_RESEND_REJECTED]', reason);
        if (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) {
          return await sendViaGmail(nodemailerLib, { to, subject, html, provider: 'gmail-fallback' });
        }
        return { success: false, provider: 'resend', reason };
      }
      return { success: Boolean(data?.id), provider: 'resend', providerMessageId: data?.id };
    } catch {
      return { success: false, uncertain: true, provider: 'resend', reason: 'Provider outcome requires review' };
    }
  }
  if (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) {
    return await sendViaGmail(nodemailerLib, { to, subject, html, provider: 'gmail' });
  }
  return { success: false, skipped: true, reason: 'No email provider configured' };
}
