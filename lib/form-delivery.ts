import crypto from "crypto";
import { deliverInquiry, formCheck, formTest, holdInquiry, type HeldReason } from "./site-inquiry";

export { formCheck, formTest };

export interface BotCheckResult {
  blocked: boolean;
  reason?: string;
  status?: number;
}

const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_REQUESTS = 5;
const ipHits = new Map<string, number[]>();

export function _resetRateLimitForTests() {
  ipHits.clear();
}

export function isAuthorizedTestRequest(req: Request): boolean {
  const secret = process.env.FORM_TEST_SECRET?.trim();
  if (!secret) return false;
  const provided = req.headers.get("x-sundayable-form-test")?.trim() ?? "";
  if (!provided || provided.length !== secret.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(secret));
  } catch {
    return false;
  }
}

function getClientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim();
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

function isBotPhone(phone: string): boolean {
  const digits = phone.replace(/\D/g, "");
  if (!digits) return false;
  if (
    digits === "1000000000" ||
    digits === "1234567890" ||
    digits === "0123456789"
  ) {
    return true;
  }
  if (digits.length >= 7 && /^(\d)\1+$/.test(digits)) {
    return true;
  }
  return false;
}

function countUrls(text: string): number {
  const matches = text.match(/https?:\/\/\S+/gi);
  return matches ? matches.length : 0;
}

export async function checkBotAndRateLimit(
  req: Request,
  body: Record<string, unknown>,
): Promise<BotCheckResult> {
  const isTest = isAuthorizedTestRequest(req) || !!formTest(req);

  for (const hp of ["website", "company_website", "_hp"]) {
    const val = body[hp];
    if (typeof val === "string" && val.trim().length > 0) {
      return { blocked: true, reason: "honeypot", status: 200 };
    }
  }

  if (!isTest && body.formStartedAt !== undefined && body.formStartedAt !== "") {
    const started = Number(body.formStartedAt);
    if (Number.isFinite(started) && started > 0) {
      const elapsed = Date.now() - started;
      if (elapsed >= 0 && elapsed < 2000) {
        return { blocked: true, reason: "too-fast", status: 200 };
      }
    }
  }

  if (typeof body.phone === "string" && isBotPhone(body.phone)) {
    return { blocked: true, reason: "bot-phone", status: 200 };
  }
  const freeText = [body.message, body.details, body.notes]
    .filter((v): v is string => typeof v === "string")
    .join(" ");
  if (countUrls(freeText) >= 3) {
    return { blocked: true, reason: "link-spam", status: 200 };
  }

  const turnstileSecret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (turnstileSecret && !isTest) {
    const token =
      typeof body.turnstileToken === "string" ? body.turnstileToken.trim() : "";
    if (!token) {
      return { blocked: true, reason: "turnstile-missing", status: 400 };
    }
    try {
      const verifyRes = await fetch(
        "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            secret: turnstileSecret,
            response: token,
          }),
          signal: AbortSignal.timeout(8000),
        },
      );
      const verifyJson = (await verifyRes.json().catch(() => ({}))) as {
        success?: boolean;
      };
      if (!verifyJson.success) {
        return { blocked: true, reason: "turnstile-failed", status: 400 };
      }
    } catch {
      return { blocked: true, reason: "turnstile-error", status: 502 };
    }
  }

  if (!isTest) {
    const ip = getClientIp(req);
    const now = Date.now();
    const recent = (ipHits.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
    if (recent.length >= RATE_MAX_REQUESTS) {
      ipHits.set(ip, recent);
      return { blocked: true, reason: "rate-limited", status: 429 };
    }
    recent.push(now);
    ipHits.set(ip, recent);
  }

  return { blocked: false };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeEmail(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (/[\r\n]/.test(trimmed)) return undefined;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return undefined;
  return trimmed;
}

export interface SendFormNotificationOptions {
  req: Request;
  form?: string;
  same?: string[];
  siteName: string;
  defaultFrom: string;
  defaultTo: string[];
  subject: string;
  replyTo?: string;
  fields: Array<{ label: string; value: string }>;
}

export interface HoldBlockedSubmissionOptions {
  req: Request;
  form: string;
  reason?: string;
  siteName: string;
  subject: string;
  replyTo?: string;
  same: string[];
  fields: Array<{ label: string; value: string }>;
}

export function heldReasonFor(reason?: string): HeldReason {
  if (reason === "too-fast") return "too_fast";
  if (reason === "bot-phone") return "bot_phone";
  if (reason === "link-spam") return "link_spam";
  return "hidden_field";
}

export async function holdBlockedSubmission(
  opts: HoldBlockedSubmissionOptions,
): Promise<{ ok: boolean; saved: boolean }> {
  const hasVisitorContent = opts.same.some((v) => String(v || "").trim().length > 0);
  if (!hasVisitorContent) return { ok: true, saved: false };
  const cleanFields = opts.fields.filter((f) => f.value.trim().length > 0);
  const text = [
    `${opts.siteName} — ${opts.subject}`,
    "",
    ...cleanFields.map((f) => `${f.label}: ${f.value}`),
  ].join("\n");
  const replyTo = sanitizeEmail(opts.replyTo);
  return holdInquiry({
    form: opts.form,
    held: heldReasonFor(opts.reason),
    same: opts.same,
    resendKey: process.env.RESEND_API_KEY?.trim(),
    test: formTest(opts.req),
    mail: {
      subject: opts.subject,
      text,
      ...(replyTo ? { reply_to: replyTo } : {}),
    },
  });
}

export interface SendFormResult {
  ok: boolean;
  id?: string;
  error?: string;
  testMode?: boolean;
}

export async function sendFormNotification(
  opts: SendFormNotificationOptions,
): Promise<SendFormResult> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    console.error(`[${opts.siteName}] RESEND_API_KEY is not configured`);
    return { ok: false, error: "resend-unconfigured" };
  }

  const from = (process.env.FORM_FROM_EMAIL?.trim() || opts.defaultFrom).trim();
  if (from.toLowerCase().includes("dan@sundayable.com")) {
    throw new Error("Refusing to send form notification as dan@sundayable.com");
  }

  const hqTest = formTest(opts.req);
  const isTest = isAuthorizedTestRequest(opts.req);
  const envRecipients = (process.env.FORM_NOTIFY_TO ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const testTo = (process.env.FORM_TEST_TO?.trim() || "dan@sundayable.com")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const to = isTest && !hqTest ? testTo : envRecipients.length > 0 ? envRecipients : opts.defaultTo;
  const subject = isTest && !hqTest ? `[TEST] ${opts.subject}` : opts.subject;
  const replyTo = sanitizeEmail(opts.replyTo);

  const cleanFields = opts.fields.filter((f) => f.value.trim().length > 0);
  const htmlRows = cleanFields
    .map(
      (f) =>
        `<tr><td style="padding:8px 12px 8px 0;font-size:13px;color:#5A5F6B;vertical-align:top;white-space:nowrap;border-bottom:1px solid #EAEAEA;">${escapeHtml(f.label)}</td><td style="padding:8px 0;font-size:14px;color:#1B2233;border-bottom:1px solid #EAEAEA;">${escapeHtml(f.value).replace(/\n/g, "<br>")}</td></tr>`,
    )
    .join("");

  const html = `<!doctype html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1B2233;background:#FFFFFF;margin:0;padding:24px;">
    <div style="max-width:600px;margin:0 auto;">
      <p style="font-size:12px;letter-spacing:0.08em;text-transform:uppercase;color:#5A5F6B;margin:0 0 8px;">${escapeHtml(opts.siteName)}</p>
      <h2 style="font-size:20px;margin:0 0 20px;color:#1B2233;">${escapeHtml(subject)}</h2>
      <table style="width:100%;border-collapse:collapse;">${htmlRows}</table>
    </div>
  </body></html>`;

  const text = [
    `${opts.siteName} — ${subject}`,
    "",
    ...cleanFields.map((f) => `${f.label}: ${f.value}`),
  ].join("\n");

  if (opts.form && (hqTest || !isTest)) {
    const sent = await deliverInquiry({
      form: opts.form,
      resendKey: apiKey,
      same: opts.same,
      test: hqTest,
      mail: {
        from,
        to,
        subject,
        html,
        text,
        ...(replyTo ? { reply_to: replyTo } : {}),
      },
    });
    return {
      ok: sent.ok,
      ...(sent.providerId ? { id: sent.providerId } : {}),
      ...(sent.error ? { error: sent.error } : {}),
      testMode: !!hqTest,
    };
  }

  const payload: Record<string, unknown> = {
    from,
    to,
    subject,
    html,
    text,
  };
  if (replyTo) {
    payload.reply_to = replyTo;
  }

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      id?: string;
      message?: string;
    };
    if (!res.ok) {
      console.error(`[${opts.siteName}] Resend error:`, res.status, data);
      return { ok: false, error: data.message || `http-${res.status}` };
    }
    return { ok: true, id: data.id, testMode: isTest };
  } catch (err) {
    console.error(`[${opts.siteName}] Resend request failed:`, err);
    return { ok: false, error: String(err) };
  }
}
