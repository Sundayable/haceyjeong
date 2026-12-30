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
  const propertyType = str("propertyType");
  const neighborhood = str("neighborhood");
  const address = str("address");
  const details = str("details");
  const fields = [
    { label: "Name", value: name },
    { label: "Email", value: email },
    { label: "Phone", value: phone },
    { label: "Property type", value: propertyType },
    { label: "Neighborhood", value: neighborhood },
    { label: "Address", value: address },
    { label: "Details", value: details },
    { label: "Source", value: `${process.env.NEXT_PUBLIC_SITE_URL ?? "https://haceyjeong.com"}/value` },
    { label: "Submitted", value: new Date().toISOString() },
  ];

  const bot = await checkBotAndRateLimit(req, raw);
  if (bot.blocked) {
    if (bot.status === 200) {
      const kept = await holdBlockedSubmission({
        req,
        form: "hacey-estimate",
        reason: bot.reason,
        siteName: "Hacey Jeong REALTOR® — haceyjeong.com",
        subject: `[Hacey Jeong] Home value request — ${name || "Unknown"}`,
        replyTo: email,
        same: [name, email, phone, propertyType, neighborhood, address, details],
        fields,
      });
      if (!kept.ok) return NextResponse.json({ error: "delivery_failed" }, { status: 502 });
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json({ error: bot.reason ?? "blocked" }, { status: bot.status ?? 400 });
  }

  if (!name || !email || !propertyType || !neighborhood) {
    return NextResponse.json({ error: "missing fields" }, { status: 400 });
  }

  const res = await sendFormNotification({
    req,
    form: "hacey-estimate",
    same: [name, email, phone, propertyType, neighborhood, address, details],
    siteName: "Hacey Jeong REALTOR® — haceyjeong.com",
    defaultFrom: "Hacey Jeong Website <forms@email.sundayable.com>",
    defaultTo: ["hacey@islandwiderealestate.ca", "dan@sundayable.com"],
    subject: `[Hacey Jeong] Home value request — ${name}`,
    replyTo: email,
    fields,
  });

  if (!res.ok) {
    return NextResponse.json({ error: "delivery_failed" }, { status: 502 });
  }
  return NextResponse.json({ ok: true });
}
