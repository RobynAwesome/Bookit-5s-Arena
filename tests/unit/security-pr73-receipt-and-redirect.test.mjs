import assert from "node:assert/strict";
import test from "node:test";
import nodemailer from "nodemailer";
import { sendResendConfirmation } from "../../lib/messaging/bookingResendConfirmation.js";
import { sendBookingConfirmation } from "../../lib/sendBookingConfirmation.js";
import {
  navigateForAutoRole,
  navigateForManualRole,
} from "../../lib/roleSelectRedirect.js";
import { resolveSafeLocalRedirect } from "../../lib/security/sanitize.js";

function decodeHtmlEntities(input) {
  return String(input)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripTagsToText(htmlSnippet) {
  return decodeHtmlEntities(String(htmlSnippet).replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

function countOccurrences(haystack, needle) {
  return String(haystack).split(needle).length - 1;
}

const MALICIOUS_COURT = "A&B <Court 2>";
const ESCAPED_COURT = "A&amp;B &lt;Court 2&gt;";

for (const receiptType of ["confirmation", "update"]) {
  test(`Resend receipt escapes HTML fields while preserving plain text (${receiptType})`, async () => {
    const sentPayloads = [];
    const mockClient = {
      emails: {
        send: async (payload) => {
          sentPayloads.push(payload);
          return { data: { id: `mock-resend-${receiptType}` }, error: null };
        },
      },
    };

    const result = await sendResendConfirmation(
      {
        id: "bk_<1>&a",
        date: "2026-12-20",
        time: "18:00 <PM>",
        court: MALICIOUS_COURT,
        amount: 0,
        type: receiptType,
      },
      "player@example.invalid",
      { client: mockClient },
    );

    assert.equal(result.success, true);
    assert.equal(sentPayloads.length, 1);

    const { html, text, subject } = sentPayloads[0];
    assert.equal(countOccurrences(html, ESCAPED_COURT), 1);
    assert.equal(html.includes(MALICIOUS_COURT), false);
    assert.equal(html.includes("<Court 2>"), false);
    assert.equal(html.includes("&amp;amp;"), false);
    assert.equal(html.includes("bk_&lt;1&gt;&amp;a"), true);
    assert.equal(html.includes("18:00 &lt;PM&gt;"), true);
    assert.equal(html.includes("ZAR 0"), true);

    const courtRowMatch = html.match(/<p><strong>Court:<\/strong>\s*([\s\S]*?)<\/p>/i);
    assert.ok(courtRowMatch, "Expected Court row in Resend receipt HTML");
    assert.equal(stripTagsToText(courtRowMatch[0]), `Court: ${MALICIOUS_COURT}`);

    assert.equal(text.includes(`Court: ${MALICIOUS_COURT}`), true);
    assert.equal(text.includes("&amp;"), false);
    assert.equal(subject.includes("&lt;"), false);
  });

  test(`Nodemailer receipt escapes HTML fields while preserving plain text (${receiptType})`, async () => {
    const sentMessages = [];
    const origCreateTransport = nodemailer.createTransport;
    let transportSpyInstalled = false;

    const fakeTransport = {
      sendMail: async (msg) => {
        sentMessages.push(msg);
        return { messageId: `<mock-smtp-${receiptType}@localhost>` };
      },
    };

    try {
      nodemailer.createTransport = () => fakeTransport;
      transportSpyInstalled = true;
    } catch {
      transportSpyInstalled = false;
    }

    try {
      await sendBookingConfirmation({
        to: "player@example.invalid",
        name: "Robyn <Host> & Co",
        courtName: MALICIOUS_COURT,
        date: "2026-12-20",
        start_time: "19:00",
        duration: 2,
        total_price: 900,
        type: receiptType,
        ...(transportSpyInstalled ? {} : { transporter: fakeTransport }),
      });
    } finally {
      if (transportSpyInstalled) {
        nodemailer.createTransport = origCreateTransport;
      }
    }

    assert.equal(sentMessages.length, 1);
    const { html, text, subject } = sentMessages[0];

    // Inserted twice in Nodemailer HTML: summary <p> and Court <td>
    assert.equal(countOccurrences(html, ESCAPED_COURT), 2);
    assert.equal(html.includes(MALICIOUS_COURT), false);
    assert.equal(html.includes("<Court 2>"), false);
    assert.equal(html.includes("&amp;amp;"), false);
    assert.equal(html.includes("Robyn &lt;Host&gt; &amp; Co"), true);
    assert.equal(html.includes("Robyn <Host>"), false);

    const courtCellMatch = html.match(/<td[^>]*>Court<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>/i);
    assert.ok(courtCellMatch, "Expected Court cell in Nodemailer receipt HTML");
    assert.equal(stripTagsToText(courtCellMatch[1]), MALICIOUS_COURT);

    assert.equal(subject.includes(MALICIOUS_COURT), true);
    assert.equal(subject.includes("&amp;"), false);
    assert.equal(text.includes(`Court: ${MALICIOUS_COURT}`), true);
    assert.equal(text.includes("Hi Robyn <Host> & Co,"), true);
  });
}

test("role-select redirect validation keeps valid local destinations (auto and manual paths)", async () => {
  const appOrigin = "https://fivesarena.com";
  const autoCalls = [];
  const autoDest = navigateForAutoRole({
    session: { user: { email: "captain@example.com", roles: ["manager"] } },
    nextCandidate: "/fixtures?league=pl&tab=upcoming#court-2",
    appOrigin,
    router: { replace: (dest) => autoCalls.push(dest) },
  });

  assert.equal(autoDest, "/fixtures?league=pl&tab=upcoming#court-2");
  assert.deepEqual(autoCalls, ["/fixtures?league=pl&tab=upcoming#court-2"]);

  const manualCalls = [];
  const roleUpdates = [];
  const manualDest = await navigateForManualRole({
    role: "admin",
    update: async (payload) => roleUpdates.push(payload),
    nextCandidate: "https://fivesarena.com/admin/bookings?date=2026-12-20#row-1",
    appOrigin,
    router: { replace: (dest) => manualCalls.push(dest) },
  });

  assert.deepEqual(roleUpdates, [{ activeRole: "admin" }]);
  assert.equal(manualDest, "/admin/bookings?date=2026-12-20#row-1");
  assert.deepEqual(manualCalls, ["/admin/bookings?date=2026-12-20#row-1"]);
});

test("role-select redirect guard rejects missing, external, and ambiguous destinations to role fallback", async () => {
  const appOrigin = "https://fivesarena.com";
  const rejectedInputs = [
    null,
    undefined,
    "",
    "   ",
    "not-a-route",
    "https://evil.com/phish?x=1#y",
    "https://fivesarena.com.evil.com/admin",
    "https://fivesarena.com//evil.com",
    "//evil.com/phish",
    "///evil.com/phish",
    "/\\evil.com",
    "\\/evil.com",
    "\\evil.com",
    "/%5cevil.com",
    "/%2f/evil.com",
    "javascript:alert(1)",
    "http:evil.com",
    "/admin\t",
    "\n/admin",
  ];

  for (const candidate of rejectedInputs) {
    assert.equal(
      resolveSafeLocalRedirect(candidate, appOrigin, "/manager/dashboard"),
      "/manager/dashboard",
      `Expected fallback for candidate=${JSON.stringify(candidate)}`,
    );

    const autoCalls = [];
    navigateForAutoRole({
      session: { user: { email: "mgr@example.com", roles: ["manager"] } },
      nextCandidate: candidate,
      appOrigin,
      router: { replace: (dest) => autoCalls.push(dest) },
    });
    assert.deepEqual(
      autoCalls,
      ["/manager/dashboard"],
      `Auto redirect should fall back on candidate=${JSON.stringify(candidate)}`,
    );

    const manualCalls = [];
    await navigateForManualRole({
      role: "admin",
      update: async () => {},
      nextCandidate: candidate,
      appOrigin,
      router: { replace: (dest) => manualCalls.push(dest) },
    });
    assert.deepEqual(
      manualCalls,
      ["/admin/dashboard"],
      `Manual redirect should fall back on candidate=${JSON.stringify(candidate)}`,
    );

    const guardCalls = [];
    await navigateForManualRole({
      role: "security_guard",
      update: async () => {},
      nextCandidate: candidate,
      appOrigin,
      router: { replace: (dest) => guardCalls.push(dest) },
    });
    assert.deepEqual(
      guardCalls,
      ["/admin/bookings"],
      `Security guard redirect should fall back to /admin/bookings on candidate=${JSON.stringify(candidate)}`,
    );
  }
});
