import { NextResponse } from "next/server";
import { checkBotAndRateLimit, sendFormNotification } from "@/lib/form-delivery";

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "invalid body" }, { status: 400 });
  }

  const bot = await checkBotAndRateLimit(req, body as Record<string, unknown>);
  if (bot.blocked) {
    if (bot.status === 200) return NextResponse.json({ ok: true });
    return NextResponse.json({ error: bot.reason ?? "blocked" }, { status: bot.status ?? 400 });
  }

  const { name, email, phone, propertyType, neighborhood, address, details } =
    body as Record<string, string>;
  if (!name || !email || !propertyType || !neighborhood) {
    return NextResponse.json({ error: "missing fields" }, { status: 400 });
  }

  const res = await sendFormNotification({
    req,
    siteName: "Hacey Jeong REALTOR® — haceyjeong.com",
    defaultFrom: "Hacey Jeong Website <forms@email.sundayable.com>",
    defaultTo: ["hacey@islandwiderealestate.ca", "dan@sundayable.com"],
    subject: `[Hacey Jeong] Home value request — ${name}`,
    replyTo: email,
    fields: [
      { label: "Name", value: name },
      { label: "Email", value: email },
      { label: "Phone", value: phone || "" },
      { label: "Property type", value: propertyType },
      { label: "Neighborhood", value: neighborhood },
      { label: "Address", value: address || "" },
      { label: "Details", value: details || "" },
      { label: "Source", value: `${process.env.NEXT_PUBLIC_SITE_URL ?? "https://haceyjeong.com"}/value` },
      { label: "Submitted", value: new Date().toISOString() },
    ],
  });

  if (!res.ok) {
    return NextResponse.json({ error: "delivery_failed" }, { status: 502 });
  }
  return NextResponse.json({ ok: true });
}
