import { Resend } from "resend";
import { escapeHtml, stripCrlf } from "../security/sanitize.js";

let resendClient = null;
let cachedApiKey = null;

function getResendClient() {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return null;
  if (!resendClient || cachedApiKey !== apiKey) {
    cachedApiKey = apiKey;
    resendClient = new Resend(apiKey);
  }
  return resendClient;
}

export function isResendBookingConfirmationConfigured() {
  return Boolean(process.env.RESEND_API_KEY);
}

/**
 * Build the Resend receipt payload, escaping fields only inside HTML output
 * while preserving original plain-text strings for `subject` and `text`.
 * @param {Object} bookingDetails
 * @returns {{ subject: string, text: string, html: string }}
 */
export function buildResendConfirmationEmail(bookingDetails = {}) {
  const { id, date, time, court, amount, type = "confirmation" } = bookingDetails;
  const isUpdate = type === "update";

  const plainId = id ? String(id) : "N/A";
  const plainDate = stripCrlf(date);
  const plainTime = stripCrlf(time);
  const plainCourt = stripCrlf(court);
  const plainAmount = amount ?? "";

  const safeId = escapeHtml(plainId);
  const safeDate = escapeHtml(date ?? "");
  const safeTime = escapeHtml(time ?? "");
  const safeCourt = escapeHtml(court ?? "");
  const safeAmount = escapeHtml(plainAmount);

  const subject = isUpdate
    ? `Booking Updated - 5s Arena (${plainDate})`
    : `Booking Confirmation - 5s Arena (${plainDate})`;

  const heading = isUpdate
    ? "Your Booking is Updated"
    : "Your Booking is Confirmed";

  const bodyText = isUpdate
    ? "Your booking details have been successfully updated."
    : "Thank you for booking with 5s Arena.";

  const text = [
    heading,
    bodyText,
    `Booking ID: ${plainId}`,
    `Date: ${plainDate}`,
    `Time: ${plainTime}`,
    `Court: ${plainCourt}`,
    `Amount Paid: ZAR ${plainAmount}`,
    "We look forward to seeing you on the pitch.",
  ].join("\n");

  const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #111827;">
          <h2>${heading}</h2>
          <p>${bodyText}</p>
          <div style="background-color: #f4f4f5; padding: 20px; border-radius: 8px;">
            <p><strong>Booking ID:</strong> ${safeId}</p>
            <p><strong>Date:</strong> ${safeDate}</p>
            <p><strong>Time:</strong> ${safeTime}</p>
            <p><strong>Court:</strong> ${safeCourt}</p>
            <p><strong>Amount Paid:</strong> ZAR ${safeAmount}</p>
          </div>
          <p>We look forward to seeing you on the pitch.</p>
        </div>
      `;

  return { subject, text, html };
}

export async function sendResendConfirmation(bookingDetails, toEmail, options = {}) {
  const resend = options.client || getResendClient();
  if (!resend) {
    return {
      success: false,
      skipped: true,
      error: "RESEND_API_KEY is not configured.",
    };
  }

  try {
    const { subject, text, html } = buildResendConfirmationEmail(bookingDetails);

    const { data, error } = await resend.emails.send({
      from: "Bookings <bookings@fivesarena.com>",
      to: [toEmail],
      subject,
      text,
      html,
    });

    if (error) {
      return { success: false, error };
    }

    return { success: true, data };
  } catch (error) {
    return { success: false, error: error?.message || "Resend confirmation failed." };
  }
}
