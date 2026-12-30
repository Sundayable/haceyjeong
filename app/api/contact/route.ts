import { NextResponse } from "next/server";
import { checkBotAndRateLimit, formCheck, formTest, holdBlockedSubmission, sendFormNotification } from "@/lib/form-delivery";

export async function GET(req: Request) {
  if (!formTest(req)) {
    return NextResponse.json({ error: "method_not_allowed" }, { status: 405, headers: { Allow: "POST" } });
  }
  return NextResponse.json(await formCheck(process.env.RESEND_API_KEY));
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "invalid body" }, { status: 400 });
  }

  const raw = body as Record<string, unknown>;
  const str = (k: string) => (typeof raw[k] === "string" ? raw[k].trim() : "");
  const name = str("name");
  const email = str("email");
  const phone = str("phone");
  const message = str("message");
  const fields = [
    { label: "Name", value: name },
    { label: "Email", value: email },
    { label: "Phone", value: phone },
    { label: "Message", value: message },
    { label: "Source", value: `${process.env.NEXT_PUBLIC_SITE_URL ?? "https://haceyjeong.com"}/contact` },
    { label: "Submitted", value: new Date().toISOString() },
  ];

  const bot = await checkBotAndRateLimit(req, raw);
  if (bot.blocked) {
    if (bot.status === 200) {
      const kept = await holdBlockedSubmission({
        req,
        form: "hacey-contact",
        reason: bot.reason,
        siteName: "Hacey Jeong REALTOR® — haceyjeong.com",
        subject: `[Hacey Jeong] New contact — ${name || "Unknown"}`,
        replyTo: email,
        same: [name, email, phone, message],
        fields,
      });
      if (!kept.ok) return NextResponse.json({ error: "delivery_failed" }, { status: 502 });
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json({ error: bot.reason ?? "blocked" }, { status: bot.status ?? 400 });
  }

  if (!name || !phone || !message) {
    return NextResponse.json({ error: "missing fields" }, { status: 400 });
  }

  const res = await sendFormNotification({
    req,
    form: "hacey-contact",
    same: [name, email, phone, message],
    siteName: "Hacey Jeong REALTOR® — haceyjeong.com",
    defaultFrom: "Hacey Jeong Website <forms@email.sundayable.com>",
    defaultTo: ["hacey@islandwiderealestate.ca", "dan@sundayable.com"],
    subject: `[Hacey Jeong] New contact — ${name}`,
    replyTo: email,
    fields,
  });

  if (!res.ok) {
    return NextResponse.json({ error: "delivery_failed" }, { status: 502 });
  }
  return NextResponse.json({ ok: true });
}
