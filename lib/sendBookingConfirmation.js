import nodemailer from 'nodemailer';
import { escapeHtml, normalizeHttpOrigin, stripCrlf } from './security/sanitize.js';

// Lazy-load transporter so missing env vars don't crash cold-start
const getTransporter = () =>
  nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.GMAIL_USER,
      pass: process.env.GMAIL_APP_PASSWORD,
    },
  });

/**
 * Build the Nodemailer booking receipt payload with shared HTML escaping
 * while preserving original plain-text strings for `subject` and `text`.
 * @param {Object} params
 * @returns {{ subject: string, text: string, html: string }}
 */
export function buildNodemailerConfirmationEmail({
  name, courtName, date, start_time, duration, total_price, type = 'confirmation', siteUrl = process.env.NEXTAUTH_URL || 'http://localhost:3000',
}) {
  const siteOrigin = normalizeHttpOrigin(siteUrl);
  const safeOrigin = escapeHtml(siteOrigin);
  const safeName = escapeHtml(name ?? '');
  const safeCourtName = escapeHtml(courtName ?? '');
  const safeDate = escapeHtml(date ?? '');
  const safeStartTime = escapeHtml(start_time ?? '');
  const safeDuration = escapeHtml(duration ?? '');
  const safeTotalPrice = escapeHtml(total_price ?? '');
  const isUpdate = type === 'update';

  const plainName = stripCrlf(name);
  const plainCourtName = stripCrlf(courtName);
  const plainDate = stripCrlf(date);
  const plainStartTime = stripCrlf(start_time);

  const logoHtml = (siteOrigin && siteOrigin.startsWith('https://') && !siteOrigin.includes('localhost'))
    ? `<img src="${safeOrigin}/images/brand/mark.png" alt="5S Arena" width="52" height="52" style="width:52px;height:52px;border-radius:50%;border:2px solid #22c55e;background-color:#030712;object-fit:contain;display:block;" />`
    : `<div style="background: linear-gradient(135deg, #15803d, #22c55e); width: 52px; height: 52px; border-radius: 50%; text-align: center; line-height: 52px; border: 2px solid #4ade80; display: inline-block;"><span style="color: #fff; font-size: 22px; font-weight: 900; font-family: Impact, Arial Black, sans-serif; line-height: 52px; display: block;">5S</span></div>`;

  const subject = isUpdate
    ? `Booking Updated — ${plainCourtName}`
    : `Booking Confirmed — ${plainCourtName}`;

  const heading = isUpdate ? 'Booking Updated' : 'Booking Confirmed!';
  const message = isUpdate
    ? `Your booking for <strong>${safeCourtName}</strong> has been updated. Here are your new details:`
    : `Your booking for <strong>${safeCourtName}</strong> has been confirmed. Here are your details:`;

  const text = [
    heading,
    `Hi ${plainName},`,
    isUpdate
      ? `Your booking for ${plainCourtName} has been updated.`
      : `Your booking for ${plainCourtName} has been confirmed.`,
    `Court: ${plainCourtName}`,
    `Date: ${plainDate}`,
    `Start Time: ${plainStartTime}`,
    `Duration: ${duration ?? ''} hour${Number(duration) > 1 ? 's' : ''}`,
    `Total: R${total_price ?? ''}`,
    siteOrigin ? `View My Bookings: ${siteOrigin}/bookings` : '',
  ].filter(Boolean).join('\n');

  const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #333;">

        <!-- Header -->
        <div style="background-color: #0a0a0a; padding: 24px 28px; border-radius: 12px 12px 0 0; border-bottom: 2px solid #22c55e;">
          <table width="100%" cellpadding="0" cellspacing="0">
            <tr>
              <td>
                <!-- Logo -->
                <table cellpadding="0" cellspacing="0">
                  <tr>
                    <td style="vertical-align: middle;">
                      ${logoHtml}
                    </td>
                    <td style="padding-left: 14px; vertical-align: middle;">
                      <div style="color: #fff; font-size: 22px; font-family: Impact, Arial Black, sans-serif; letter-spacing: 3px; line-height: 1;">5S ARENA</div>
                      <div style="color: #22c55e; font-size: 11px; text-transform: uppercase; letter-spacing: 2px; margin-top: 3px;">Milnerton · Cape Town</div>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
        </div>

        <!-- Body -->
        <div style="background-color: #f9f9f9; padding: 32px 28px; border-radius: 0 0 12px 12px; border: 1px solid #e5e5e5; border-top: none;">

          <h2 style="color: #111; margin-top: 0; font-size: 22px;">${heading}</h2>
          <p style="margin-bottom: 4px; color: #444;">Hi ${safeName},</p>
          <p style="color: #444;">${message}</p>

          <table style="width: 100%; border-collapse: collapse; margin: 24px 0; font-size: 14px; border-radius: 8px; overflow: hidden;">
            <tr style="background-color: #111; color: #fff;">
              <td style="padding: 12px 16px; font-weight: bold; width: 40%; border-radius: 8px 0 0 0;">Court</td>
              <td style="padding: 12px 16px; border-radius: 0 8px 0 0;">${safeCourtName}</td>
            </tr>
            <tr style="background-color: #f4f4f4;">
              <td style="padding: 12px 16px; font-weight: bold; color: #555;">Date</td>
              <td style="padding: 12px 16px; color: #333;">${safeDate}</td>
            </tr>
            <tr style="background-color: #fff;">
              <td style="padding: 12px 16px; font-weight: bold; color: #555;">Start Time</td>
              <td style="padding: 12px 16px; color: #333;">${safeStartTime}</td>
            </tr>
            <tr style="background-color: #f4f4f4;">
              <td style="padding: 12px 16px; font-weight: bold; color: #555;">Duration</td>
              <td style="padding: 12px 16px; color: #333;">${safeDuration} hour${Number(duration) > 1 ? 's' : ''}</td>
            </tr>
            <tr style="background-color: #14532d;">
              <td style="padding: 14px 16px; font-weight: bold; color: #86efac; border-radius: 0 0 0 8px;">Total</td>
              <td style="padding: 14px 16px; font-weight: bold; color: #4ade80; font-size: 18px; border-radius: 0 0 8px 0;">R${safeTotalPrice}</td>
            </tr>
          </table>

          <div style="margin: 28px 0 20px;">
            <a href="${safeOrigin}/bookings"
              style="display: inline-block; background: linear-gradient(135deg, #15803d, #22c55e); color: #fff; padding: 13px 28px; border-radius: 8px; text-decoration: none; font-size: 14px; font-weight: bold; letter-spacing: 1px;">
              ⚽ View My Bookings
            </a>
          </div>

          <p style="font-size: 13px; color: #888; margin-top: 24px;">
            Not you? <a href="${safeOrigin}/login" style="color: #22c55e; font-weight: bold;">Log in to your account</a> to manage your bookings.
          </p>

          <hr style="border: none; border-top: 1px solid #e5e5e5; margin: 24px 0;" />

          <p style="font-size: 12px; color: #aaa; margin: 0;">
            See you on the pitch! — The 5s Arena Team<br />
            <a href="${safeOrigin}" style="color: #aaa; text-decoration: none;">${safeOrigin}</a>
          </p>

        </div>
      </div>
    `;

  return { subject, text, html };
}

export async function sendBookingConfirmation({
  to, name, courtName, date, start_time, duration, total_price, type = 'confirmation', transporter,
}) {
  const { subject, text, html } = buildNodemailerConfirmationEmail({
    name,
    courtName,
    date,
    start_time,
    duration,
    total_price,
    type,
  });

  await (transporter || getTransporter()).sendMail({
    from: `"Bookit 5s Arena" <${process.env.GMAIL_USER}>`,
    to,
    subject,
    text,
    html,
  });
}
