import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  checkBotAndRateLimit,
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
});
