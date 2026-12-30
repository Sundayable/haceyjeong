import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  checkBotAndRateLimit,
  formCheck,
  formTest,
  heldReasonFor,
  holdBlockedSubmission,
  sendFormNotification,
  _resetRateLimitForTests,
} from "../form-delivery";

function makeReq(headers: Record<string, string> = {}) {
  return new Request("https://example.com/api/contact", {
    method: "POST",
    headers: { "x-forwarded-for": "203.0.113.10", ...headers },
  });
}

describe("form-delivery bot protection & Resend routing", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    _resetRateLimitForTests();
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  afterEach(() => {
    process.env = origEnv;
  });

  it("silently blocks honeypot submissions with status 200", async () => {
    const res = await checkBotAndRateLimit(makeReq(), {
      name: "Bot",
      website: "https://spam.example",
    });
    expect(res).toEqual({ blocked: true, reason: "honeypot", status: 200 });
  });

  it("blocks known bot phone numbers like 1000000000", async () => {
    const res = await checkBotAndRateLimit(makeReq(), {
      name: "Mia Keller",
      phone: "1000000000",
    });
    expect(res).toEqual({ blocked: true, reason: "bot-phone", status: 200 });
  });

  it("blocks messages containing 3+ URLs as link spam", async () => {
    const res = await checkBotAndRateLimit(makeReq(), {
      name: "Spammer",
      message: "Check https://a.com https://b.com https://c.com",
    });
    expect(res).toEqual({ blocked: true, reason: "link-spam", status: 200 });
  });

  it("rate limits repeated submissions from the same IP", async () => {
    for (let i = 0; i < 5; i++) {
      const r = await checkBotAndRateLimit(makeReq(), { name: "Real User", phone: "604-555-0199" });
      expect(r.blocked).toBe(false);
    }
    const sixth = await checkBotAndRateLimit(makeReq(), { name: "Real User", phone: "604-555-0199" });
    expect(sixth).toEqual({ blocked: true, reason: "rate-limited", status: 429 });
  });

  it("refuses sending as dan@sundayable.com", async () => {
    process.env.RESEND_API_KEY = "re_test_123";
    process.env.FORM_FROM_EMAIL = "dan@sundayable.com";
    await expect(
      sendFormNotification({
        req: makeReq(),
        siteName: "Test Site",
        defaultFrom: "forms@email.sundayable.com",
        defaultTo: ["client@example.com"],
        subject: "New contact",
        fields: [{ label: "Name", value: "Test" }],
      }),
    ).rejects.toThrow("dan@sundayable.com");
  });

  it("routes authorized test requests only to dan@sundayable.com via Resend", async () => {
    process.env.RESEND_API_KEY = "re_test_123";
    process.env.FORM_TEST_SECRET = "secret-xyz-123";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: "re_msg_1" }), { status: 200 }),
    );

    const out = await sendFormNotification({
      req: makeReq({ "x-sundayable-form-test": "secret-xyz-123" }),
      siteName: "Test Site",
      defaultFrom: "Site <forms@email.sundayable.com>",
      defaultTo: ["client@example.com", "dan@sundayable.com"],
      subject: "New contact — QA",
      replyTo: "qa@example.com",
      fields: [{ label: "Name", value: "QA <script>" }],
    });

    expect(out).toEqual({ ok: true, id: "re_msg_1", testMode: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    const sent = JSON.parse(String(init?.body));
    expect(sent.to).toEqual(["dan@sundayable.com"]);
    expect(sent.from).toBe("Site <forms@email.sundayable.com>");
    expect(sent.subject).toBe("[TEST] New contact — QA");
    expect(sent.html).not.toContain("<script>");
  });

  it("holds suspected spam in HQ without calling Resend and errors when HQ fails", async () => {
    const token = "t".repeat(40);
    process.env.SITE_INQUIRY_TOKEN = token;
    process.env.RESEND_API_KEY = "re_test_123";
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body || "{}")) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    expect(heldReasonFor("honeypot")).toBe("hidden_field");
    expect(heldReasonFor("too-fast")).toBe("too_fast");
    expect(heldReasonFor("bot-phone")).toBe("bot_phone");
    expect(heldReasonFor("link-spam")).toBe("link_spam");

    const held = await holdBlockedSubmission({
      req: makeReq(),
      form: "hacey-contact",
      reason: "honeypot",
      siteName: "Test Site",
      subject: "[Hacey Jeong] New contact — Kim",
      replyTo: "kim@example.com",
      same: ["Kim", "kim@example.com", "604-555-0199", "Need help"],
      fields: [
        { label: "Name", value: "Kim" },
        { label: "Message", value: "Need help" },
      ],
    });
    expect(held).toEqual({ ok: true, saved: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("hq.getsundayable.com/api/integrations/site-inquiries");
    expect(calls[0].body.held).toBe("hidden_field");
    expect(calls[0].body.form).toBe("hacey-contact");

    // Empty bot skips HQ cleanly
    const empty = await holdBlockedSubmission({
      req: makeReq(),
      form: "hacey-contact",
      reason: "honeypot",
      siteName: "Test Site",
      subject: "[Hacey Jeong] New contact — Unknown",
      same: ["", "", "", ""],
      fields: [],
    });
    expect(empty).toEqual({ ok: true, saved: false });
    expect(calls).toHaveLength(1);

    // HQ outage returns ok: false (so route returns 502 instead of fake thank-you)
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("err", { status: 500 }));
    const failed = await holdBlockedSubmission({
      req: makeReq(),
      form: "hacey-contact",
      reason: "bot-phone",
      siteName: "Test Site",
      subject: "[Hacey Jeong] New contact — Kim",
      same: ["Kim", "", "1000000000", "Hi"],
      fields: [{ label: "Name", value: "Kim" }],
    });
    expect(failed).toEqual({ ok: false, saved: false });
  });

  it("saves normal submissions to HQ first, sends client alone + separate copy, and supports HQ formTest", async () => {
    const token = "t".repeat(40);
    process.env.SITE_INQUIRY_TOKEN = token;
    process.env.RESEND_API_KEY = "re_test_123";
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      calls.push({ url, body: JSON.parse(String(init?.body || "{}")) });
      if (url.includes("resend.com")) return new Response(JSON.stringify({ id: "re_12345678" }), { status: 200 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const out = await sendFormNotification({
      req: makeReq(),
      form: "hacey-contact",
      same: ["Kim", "kim@example.com", "604-555-0199", "Hello"],
      siteName: "Hacey Jeong",
      defaultFrom: "Hacey Jeong Website <forms@email.sundayable.com>",
      defaultTo: ["hacey@islandwiderealestate.ca", "dan@sundayable.com"],
      subject: "[Hacey Jeong] New contact — Kim",
      replyTo: "kim@example.com",
      fields: [{ label: "Name", value: "Kim" }],
    });
    expect(out.ok).toBe(true);
    expect(out.id).toBe("re_12345678");
    const resendCalls = calls.filter((c) => c.url.includes("resend.com"));
    expect(resendCalls).toHaveLength(2);
    expect(resendCalls[0].body.to).toEqual(["hacey@islandwiderealestate.ca"]);
    expect(resendCalls[1].body.to).toEqual(["dan@sundayable.com"]);
    expect(String(resendCalls[1].body.subject)).toMatch(/^Copy: /);

    // HQ release test routes only to form-test inbox
    calls.length = 0;
    const testReq = makeReq({ "x-form-test": token, "x-form-test-id": "test-12345678" });
    expect(formTest(testReq)).toEqual({ id: "test-12345678", fail: false });
    await sendFormNotification({
      req: testReq,
      form: "hacey-contact",
      same: ["Form test"],
      siteName: "Hacey Jeong",
      defaultFrom: "Hacey Jeong Website <forms@email.sundayable.com>",
      defaultTo: ["hacey@islandwiderealestate.ca", "dan@sundayable.com"],
      subject: "[Hacey Jeong] New contact — Form test",
      fields: [{ label: "Name", value: "Form test" }],
    });
    const testResend = calls.filter((c) => c.url.includes("resend.com"));
    expect(testResend).toHaveLength(1);
    expect(testResend[0].body.to).toEqual(["form-test@email.sundayable.com"]);
    expect(String(testResend[0].body.subject)).toContain("[Form test test-12345678]");

    const chk = await formCheck("re_test_123");
    expect(chk.check).toBe("form");
    expect(chk.mail).toBe(true);
  });
});
