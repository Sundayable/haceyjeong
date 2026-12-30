// Sends one form mail through Resend so that no inquiry is lost (Sundayable, SUN-1011).
// 1. HQ keeps an encrypted copy. 2. The mail goes out. 3. HQ hears the result.
// If the mail fails, HQ sends the copy. If HQ is down, the mail still goes out.
// What the spam filter of a form stops goes to HQ only (holdInquiry), and a person decides there.
import crypto from "node:crypto";

const HQ = "https://hq.getsundayable.com/api/integrations/site-inquiries";
export const TEST_INBOX = "form-test@email.sundayable.com";

export type HeldReason = "hidden_field" | "too_fast" | "bot_phone" | "link_spam";
export type FormTest = { id: string; fail: boolean };
export type SiteMailPayload = {
  from?: string;
  to?: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  reply_to?: string | string[];
  subject: string;
  text: string;
  html?: string;
};

const trim = (v: unknown) => String(v || "").trim();
const siteToken = (env: Record<string, string | undefined>) =>
  env.VERCEL_ENV && env.VERCEL_ENV !== "production" ? "" : trim(env.SITE_INQUIRY_TOKEN);

const same = (a: string, b: string) =>
  crypto.timingSafeEqual(
    crypto.createHash("sha256").update(a).digest(),
    crypto.createHash("sha256").update(b).digest(),
  );

/** Null for every normal visitor. With the token of this site: a test that can only write to our own inbox. */
export function formTest(req: Request, env: Record<string, string | undefined> = process.env): FormTest | null {
  const token = siteToken(env);
  const given = trim(req.headers.get("x-form-test"));
  if (token.length < 32 || !given || !same(given, token)) return null;
  const id = trim(req.headers.get("x-form-test-id"));
  return {
    id: /^[a-zA-Z0-9-]{8,60}$/.test(id) ? id : crypto.randomUUID(),
    fail: req.headers.get("x-form-test-mode") === "fail",
  };
}

/** Read-only check for HQ: which release is live, and does Resend accept the key? An empty mail is never sent. */
export async function formCheck(
  resendKey: string | undefined,
  { env = process.env, fetchImpl = fetch }: { env?: Record<string, string | undefined>; fetchImpl?: typeof fetch } = {},
) {
  const r = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${resendKey || ""}`, "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  return {
    check: "form",
    deployment: trim(env.VERCEL_DEPLOYMENT_ID || env.VERCEL_URL || env.RAILWAY_DEPLOYMENT_ID),
    mail: !!trim(resendKey) && (!r || ![401, 403].includes(r.status)),
  };
}

const idOf = (form: string, resendKey: string | undefined, typed?: string[]) =>
  typed
    ? `${form}-${crypto
        .createHmac("sha256", String(resendKey || form))
        .update(JSON.stringify([new Date().toISOString().slice(0, 10), ...typed]))
        .digest("hex")
        .slice(0, 24)}`
    : crypto.randomUUID();

const tellHq = (fetchImpl: typeof fetch, token: string, body: Record<string, unknown>, wait: number) =>
  fetchImpl(HQ, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(wait),
  }).then(
    (r) => r.ok,
    () => false,
  );

/**
 * Suspected spam. HQ keeps the mail with its content, and a person there decides whether to release it.
 * Nothing is emailed from here. When ok is false nobody has it, so return an error instead of a thank-you.
 */
export async function holdInquiry(opts: {
  form: string;
  mail: Pick<SiteMailPayload, "subject" | "text" | "reply_to">;
  held: HeldReason;
  resendKey?: string;
  same?: string[];
  id?: string;
  test?: FormTest | null;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; saved: boolean }> {
  const { form, mail, held, resendKey, same: typed, id, test = null, env = process.env, fetchImpl = fetch } = opts;
  const token = siteToken(env);
  if (!token && env.VERCEL_ENV && env.VERCEL_ENV !== "production") return { ok: true, saved: false };
  const key = `held-${test ? test.id : id || idOf(form, resendKey, typed)}`.slice(0, 60);
  const replyTo = test ? "" : [mail.reply_to].flat().filter(Boolean)[0] || "";
  const subject = (test ? `[Form test ${key}] ` : "") + mail.subject;
  const saved =
    !!token &&
    (await tellHq(
      fetchImpl,
      token,
      {
        form,
        id: key,
        held,
        mail: { subject, text: mail.text, ...(replyTo ? { replyTo } : {}) },
        ...(test ? { test: true } : {}),
      },
      8000,
    ));
  if (!saved) console.error("inquiry: HQ did not save a held message");
  return { ok: saved, saved };
}

/**
 * Save first in HQ, send single-recipient mail to primary client via Resend with idempotency key,
 * send separate copy emails to any extra recipients, and report the outcome to HQ.
 */
export async function deliverInquiry(opts: {
  form: string;
  mail: SiteMailPayload & { from: string; to: string | string[] };
  resendKey: string;
  same?: string[];
  id?: string;
  test?: FormTest | null;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; providerId: string | null; saved: boolean; error?: string }> {
  const { form, resendKey, same: typed, test = null, env = process.env, fetchImpl = fetch } = opts;
  const token = siteToken(env);
  let id = opts.id || idOf(form, resendKey, typed);
  const [client, ...rest] = [opts.mail.to].flat().filter(Boolean);
  const copies = test
    ? []
    : [...rest, ...[opts.mail.cc, opts.mail.bcc].flat().filter((v): v is string => !!v)];
  let mail: Record<string, unknown> = { ...opts.mail, to: [client] };
  delete mail.cc;
  delete mail.bcc;
  if (test) {
    id = test.id;
    mail = { ...mail, to: [TEST_INBOX], subject: `[Form test ${id}] ${opts.mail.subject}` };
    delete mail.reply_to;
  }

  const tell = async (body: Record<string, unknown>) =>
    !!token && tellHq(fetchImpl, token, { form, id, ...body }, 2500);
  const replyTo = [mail.reply_to].flat().filter(Boolean)[0] as string | undefined;
  const saved = await tell({
    mail: {
      subject: String(mail.subject),
      text: String(mail.text),
      ...(mail.html ? { html: String(mail.html) } : {}),
      ...(replyTo ? { replyTo } : {}),
    },
    ...(test ? { test: true } : {}),
  });
  if (!saved && token) console.error("inquiry: HQ did not save the copy");

  const send = (payload: Record<string, unknown>, key: string) =>
    fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });

  const key = `site-inquiry:${form}:${id}`;
  let providerId: string | null = null;
  let before = false;
  let error = "test_fail";
  if (!(test && test.fail)) {
    try {
      const r = await send(mail, key);
      const body = (await r.json().catch(() => ({}))) as { id?: string; name?: string };
      if (r.ok && body.id) providerId = body.id;
      else error = `resend_${r.status}`;
      before = body.name === "invalid_idempotent_request";
    } catch (e) {
      error = e instanceof Error && e.name === "TimeoutError" ? "timeout" : "network";
    }
  }
  if (!providerId) console.error("inquiry: send failed", error, saved ? "(HQ sends the copy)" : "(not saved)");
  if (saved) await tell(providerId ? { providerId } : { error });

  if (copies.length && (providerId || before)) {
    const copyPayload = { ...mail, to: copies, subject: `Copy: ${String(mail.subject)}` };
    await send(copyPayload, `${key}:copy`).catch(() => null);
  }
  return { ok: !!(providerId || before || saved), providerId, saved, ...(providerId ? {} : { error }) };
}
