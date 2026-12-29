// StackLab Tomball -- Stripe actions for the booking site.
// The Stripe secret key lives only here (Supabase secret STRIPE_SECRET_KEY).
// Every amount is read from the database, never from the browser.
//
// POST { action, ... } with the signed-in user's Supabase JWT:
//   checkout          { items?: [{kind,id}] }  one-time payment for bookings, classes, day passes, trainer packages
//   membership        { id }                   monthly subscription (Stripe Billing) for a membership
//   portal            {}                       Stripe customer portal: card on file, receipts, cancel
//   invoice           { kind, id } | { items }  owner only: email one Stripe invoice for one or more amounts due
//   features          {}                       what this version supports (the site asks before showing options)
//   runRecurring      { key }                  makes the monthly invoices that are due (called by the email job)
//   cancelMembership  { id }                   owner only: stop autopay at the end of the paid month
//   refund            { txn } | { kind, id }   send a card payment back through Stripe (owner; or a
//                                              customer right after cancelling their own booking online)

import Stripe from "npm:stripe@17.7.0";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2025-02-24.acacia",
  httpClient: Stripe.createFetchHttpClient(),
});
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const SITE = (Deno.env.get("SITE_URL") ?? "https://stacklabtomball.com").replace(/\/$/, "");
const MEMBERSHIP_PRICE = "stacklab_membership_monthly";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
class Oops extends Error { constructor(msg: string, public status = 400) { super(msg); } }

const TABLE: Record<string, string> = { res: "reservations", reg: "regs", mem: "members", drop: "dropins", pkg: "packages" };
const TYPE: Record<string, string> = { res: "rental", reg: "class", mem: "membership", drop: "dropin", pkg: "trainer" };
const cents = (n: number) => Math.round(n * 100);
const r2 = (n: number) => Math.round(n * 100) / 100;

type Item = { kind: string; id: string; row: any; amount: number; label: string; email: string; name: string };

// ---- invoice / checkout wording: every line says what, when and where ----
const CONTACT = "info@stacklabtomball.com";
const AREA: Record<string, string> = { C1N: "East-North (NE)", C1S: "East-South (SE)", C2N: "West-North (NW)", C2S: "West-South (SW)" };
const AREA_ORDER = ["C1N", "C1S", "C2N", "C2S"];
const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const fmtDate = (iso?: string) => {
  if (!iso) return "";
  const d = new Date(`${iso}T12:00:00Z`);
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
};
const fmtTime = (m?: number) => {
  if (m == null || isNaN(Number(m))) return "";
  const h = Math.floor(Number(m) / 60) % 24, mm = Number(m) % 60, ap = h < 12 ? "AM" : "PM", h12 = h % 12 || 12;
  return `${h12}:${String(mm).padStart(2, "0")} ${ap}`;
};
const areas = (ids?: string[]) => {
  const s = AREA_ORDER.filter((x) => (ids ?? []).includes(x));
  if (!s.length) return "";
  return s.length === 4 ? "Entire gym (NE, SE, NW, SW)" : `Court area${s.length > 1 ? "s" : ""}: ${s.map((x) => AREA[x]).join(", ")}`;
};
const join = (...parts: (string | undefined)[]) => parts.filter((x) => x && String(x).trim()).join(" · ");

async function loadItem(kind: string, id: string): Promise<Item> {
  const table = TABLE[kind];
  if (!table) throw new Oops("Unknown item type.");
  const { data, error } = await admin.from(table).select("id,user_id,data").eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data) throw new Oops("That item was not found.", 404);
  const d = data.data ?? {};
  let amount = 0, label = "", email = "", name = "";
  if (kind === "res") {
    amount = d.status === "confirmed" ? r2((d.total ?? 0) - (d.paid ?? 0)) : 0;
    label = join(`Court rental ${d.code ?? ""}`.trim(), fmtDate(d.date), `${fmtTime(d.start)} – ${fmtTime(d.end)}`, areas(d.resources),
      Number(d.paid) > 0 ? `balance after $${Number(d.paid).toFixed(2)} paid` : "");
    email = d.customer?.email ?? ""; name = d.customer?.name ?? "";
  } else if (kind === "reg") {
    amount = d.status === "active" ? r2(d.due ?? 0) : 0;
    const cls = await admin.from("classes").select("data").eq("id", d.classId).maybeSingle();
    const c = cls.data?.data ?? {};
    label = join(`Class: ${c.name ?? "class"}`, d.name ? `player ${d.name}` : "",
      c.days?.length ? `${c.days.map((x: number) => DAY[x]).join(" & ")} ${fmtTime(c.start)} – ${fmtTime(c.end)}` : "",
      c.startDate ? `starts ${fmtDate(c.startDate)}` : "", areas(c.resources));
    email = d.email ?? ""; name = d.name ?? "";
  } else if (kind === "mem") {
    amount = r2(d.owed ?? 0);
    label = join("Gym-access membership (monthly)", d.name, d.nextBill ? `month ending ${fmtDate(d.nextBill)}` : "");
    email = d.email ?? ""; name = d.name ?? "";
  } else if (kind === "pkg") {
    amount = d.status === "cancelled" ? 0 : r2(d.due ?? 0);
    label = d.custom ? join(d.desc, d.detail).slice(0, 480)
      : join(`StackLab in-house trainer package: ${d.hours ?? 12} hours of half-court time`, d.name);
    email = d.email ?? ""; name = d.name ?? "";
  } else {
    amount = r2(d.due ?? 0);
    label = join("Gym-access day pass", fmtDate(d.date), d.name);
    email = d.email ?? ""; name = d.name ?? "";
  }
  return { kind, id, row: data, amount, label, email, name };
}

const mine = (it: Item, user: any) =>
  it.row.user_id === user.id || (it.email && it.email.toLowerCase() === (user.email ?? "").toLowerCase());

async function customerFor(email: string, name: string, userId?: string) {
  const found = await stripe.customers.list({ email, limit: 1 });
  if (found.data.length) return found.data[0].id;
  const c = await stripe.customers.create({ email, name, metadata: userId ? { user_id: userId } : {} });
  return c.id;
}

// "res:abc:40" items list carried in Stripe metadata (500-char limit per value).
const encodeItems = (items: Item[]) => items.map((i) => `${i.kind}:${i.id}:${i.amount.toFixed(2)}`).join("|");

async function myDues(user: any): Promise<Item[]> {
  const out: Item[] = [];
  for (const kind of ["res", "reg", "drop", "pkg"]) {
    const { data, error } = await admin.from(TABLE[kind]).select("id").eq("user_id", user.id);
    if (error) throw error;
    for (const r of data ?? []) {
      const it = await loadItem(kind, r.id);
      if (it.amount > 0) out.push(it);
    }
  }
  return out;
}

// ---- refunds ----------------------------------------------------------------
// A Stripe payment is a txn whose id starts with "stripe_" and amount > 0. Refunds
// go back to the card through Stripe and are recorded with apply_stripe_refund.
const isStripePayment = (t: any) => String(t?.id ?? "").startsWith("stripe_") && Number(t?.amount) > 0;

async function refundedSoFar(txnId: string) {
  const { data, error } = await admin.from("txns").select("data").eq("data->>refundOf", txnId);
  if (error) throw error;
  return r2((data ?? []).reduce((a: number, r: any) => a - Number(r.data?.amount ?? 0), 0));
}

async function paymentIntentOf(t: any): Promise<string> {
  const s = t.stripe ?? {};
  if (s.payment_intent) return String(s.payment_intent);
  if (s.invoice) {
    const inv = await stripe.invoices.retrieve(String(s.invoice));
    const pi = typeof inv.payment_intent === "string" ? inv.payment_intent : inv.payment_intent?.id;
    if (pi) return pi;
  }
  throw new Oops("This payment can't be refunded online. Refund it in the Stripe app instead.");
}

// Refunds up to `want` dollars (default: everything still unrefunded) of one Stripe payment.
async function refundOne(t: any, want: number | undefined, why: string) {
  const done = await refundedSoFar(t.id);
  const left = r2(Number(t.amount) - done);
  const amt = r2(Math.min(want ?? left, left));
  if (amt <= 0) return 0;
  const pi = await paymentIntentOf(t);
  const re = await stripe.refunds.create(
    { payment_intent: pi, amount: cents(amt), metadata: { txn: t.id, why: why.slice(0, 200) } },
    { idempotencyKey: `refund_${t.id}_${cents(done)}_${cents(amt)}` },
  );
  const { error } = await admin.rpc("apply_stripe_refund", {
    p_txn_id: `stripe_${re.id}`, p_refund_of: t.id, p_amount: amt,
    p_desc: `Refund: ${t.desc ?? "payment"}${why ? ` (${why})` : ""}`, p_stripe: { refund: re.id, payment_intent: pi },
  });
  if (error) throw error;
  return amt;
}

async function stripePaymentsFor(kind: string, id: string) {
  const { data, error } = await admin.from("txns").select("data")
    .eq("data->ref->>kind", kind).eq("data->ref->>id", id).like("id", "stripe_%");
  if (error) throw error;
  return (data ?? []).map((r: any) => r.data).filter(isStripePayment)
    .sort((a: any, b: any) => String(a.at).localeCompare(String(b.at)));
}

// Makes one invoice for these items (all for one customer) and marks each item invoiced. `once` makes
// it safe to retry: Stripe returns the first invoice instead of making a second one.
async function createInvoice(items: Item[], once?: string) {
  const key = (part: string) => (once ? { idempotencyKey: `${once}_${part}` } : undefined);
  const email = items[0].email;
  const meta = { items: encodeItems(items) };
  if (meta.items.length > 500) throw new Oops("Too many items for one invoice. Split it into two.");
  const customer = await customerFor(email, items[0].name, items[0].row.user_id ?? undefined);
  const inv = await stripe.invoices.create({
    customer, collection_method: "send_invoice", days_until_due: 7, metadata: meta, auto_advance: false,
    description: `StackLab Tomball, 18618 FM 2920, Tomball TX. Questions? Contact us at ${CONTACT}.`,
    footer: `Questions about this invoice? Email ${CONTACT}. StackLab Tomball, 18618 FM 2920, Tomball TX.`,
    custom_fields: [{ name: "Questions", value: CONTACT }],
  }, key("inv"));
  for (const it of items) {
    await stripe.invoiceItems.create({ customer, invoice: inv.id, amount: cents(it.amount), currency: "usd", description: it.label }, key(it.id));
  }
  // Finalize without Stripe emailing it: the customer gets one invoice email, the detailed
  // one from info@stacklabtomball.com (gmail-agent stacklab_invoice_details.py), which links
  // to this same hosted invoice page. auto_advance false keeps Stripe from sending it later.
  const sent = await stripe.invoices.finalizeInvoice(inv.id!, { auto_advance: false }, key("fin"));
  const at = new Date().toISOString();
  // mark every item invoiced at once (they are separate rows)
  await Promise.all(items.map((it) => admin.rpc("patch_item", { p_kind: it.kind, p_item_id: it.id,
    p_patch: { invoice: { id: sent.id, number: sent.number, url: sent.hosted_invoice_url, amount: it.amount, at, status: "sent" } } })));
  return sent;
}

// ---- monthly invoices ---------------------------------------------------------
// A schedule is a packages row { schedule: 'monthly', status, next, day, items: [{desc, detail, price}] }.
// When `next` arrives, that month's items are added and invoiced, then `next` moves on a month.
const pad2 = (n: number) => String(n).padStart(2, "0");
function nextMonth(iso: string, day: number) {
  const [y, m] = iso.split("-").map(Number);
  const y2 = m === 12 ? y + 1 : y, m2 = m === 12 ? 1 : m + 1;
  return `${y2}-${pad2(m2)}-${pad2(Math.min(day, new Date(Date.UTC(y2, m2, 0)).getUTCDate()))}`;
}

async function runRecurring() {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  const { data, error } = await admin.from("packages").select("id,user_id,data")
    .eq("data->>schedule", "monthly").eq("data->>status", "active").lte("data->>next", today).limit(20);
  if (error) throw error;
  const made: string[] = [], failed: string[] = [];
  for (const row of data ?? []) {
    try {
      const d = row.data, on = d.next as string;
      const at = new Date().toLocaleString("sv-SE", { timeZone: "America/Chicago" }).replace(" ", "T");
      const rows = d.items.map((x: any, i: number) => {
        const id = `${row.id}_${on.replace(/-/g, "")}_${i}`;  // same id on a retry, so nothing is added twice
        return { id, user_id: row.user_id, data: { id, userId: row.user_id, name: d.name, email: d.email, phone: d.phone ?? "",
          custom: true, desc: x.desc, detail: x.detail ?? "", price: x.price, due: x.price, paid: 0, hours: 0,
          status: "active", by: "monthly invoice", sid: row.id, at } };
      });
      const ins = await admin.from("packages").upsert(rows, { onConflict: "id", ignoreDuplicates: true });
      if (ins.error) throw ins.error;
      const items = (await Promise.all(rows.map((r: any) => loadItem("pkg", r.id)))).filter((i) => i.amount > 0);
      if (items.some((i) => !i.row.data.invoice)) {
        const inv = await createInvoice(items, `${row.id}_${on}`);
        made.push(inv.number ?? inv.id!);
      }
      const { error: e2 } = await admin.rpc("patch_item", { p_kind: "pkg", p_item_id: row.id, p_patch: { next: nextMonth(on, Number(d.day)), last: on } });
      if (e2) throw e2;
    } catch (e) {
      console.error("monthly invoice", row.id, e);
      failed.push(row.id);
    }
  }
  return { made, failed };
}

async function handle(req: Request) {
  const body = await req.json().catch(() => ({}));
  if (body.action === "runRecurring") {
    // Called by the invoice email job, which has no login. The key is checked by the database.
    const { error } = await admin.rpc("invoice_feed", { p_key: String(body.key ?? ""), p_from: "9999" });
    if (error) throw new Oops("Not allowed.", 403);
    return await runRecurring();
  }
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: auth } = await admin.auth.getUser(token);
  const user = auth?.user;
  if (!user) throw new Oops("Please log in again.", 401);
  const { data: own } = await admin.from("owners").select("user_id").eq("user_id", user.id).maybeSingle();
  const isOwner = !!own;

  switch (body.action) {
    case "features":  // lets the site show an option only once this function supports it
      return { customInvoices: true };

    case "checkout": {
      let items: Item[];
      if (Array.isArray(body.items) && body.items.length) {
        items = await Promise.all(body.items.slice(0, 12).map((x: any) => loadItem(String(x.kind), String(x.id))));
        if (!items.every((i) => mine(i, user))) throw new Oops("That item is not on your account.", 403);
      } else {
        items = await myDues(user);
      }
      items = items.filter((i) => i.kind !== "mem" && i.amount > 0);
      if (!items.length) throw new Oops("Nothing is due on your account.");
      const customer = await customerFor(user.email!, items[0].name, user.id);
      const meta = { user_id: user.id, items: encodeItems(items) };
      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        customer,
        client_reference_id: user.id,
        line_items: items.map((i) => ({
          quantity: 1,
          price_data: { currency: "usd", unit_amount: cents(i.amount), product_data: { name: i.label } },
        })),
        metadata: meta,
        payment_intent_data: { metadata: meta, description: "StackLab Tomball" },
        success_url: `${SITE}/book/?stripe=paid#pay`,
        cancel_url: `${SITE}/book/?stripe=cancelled#pay`,
      });
      return { url: session.url };
    }

    case "membership": {
      const it = await loadItem("mem", String(body.id));
      if (!mine(it, user)) throw new Oops("That membership is not on your account.", 403);
      const d = it.row.data;
      if (d.status !== "active") throw new Oops("This membership is not active.");
      if (d.stripeSub) throw new Oops("Automatic payments are already on for this membership.");
      const customer = await customerFor(user.email!, it.name, user.id);
      const prices = await stripe.prices.list({ lookup_keys: [MEMBERSHIP_PRICE], active: true, limit: 1 });
      if (!prices.data.length) throw new Oops("Membership price is not set up in Stripe.", 500);
      // Already paid for this month at the desk: start charging at the next renewal date.
      const renew = Date.parse(`${d.nextBill}T12:00:00-06:00`) / 1000;
      const trial = it.amount <= 0 && renew > Date.now() / 1000 + 3 * 86400 ? Math.floor(renew) : undefined;
      const meta = { member_id: it.id, user_id: user.id };
      const session = await stripe.checkout.sessions.create({
        mode: "subscription",
        customer,
        client_reference_id: user.id,
        line_items: [{ price: prices.data[0].id, quantity: 1 }],
        subscription_data: { metadata: meta, ...(trial ? { trial_end: trial } : {}) },
        metadata: meta,
        success_url: `${SITE}/book/?stripe=member#pay`,
        cancel_url: `${SITE}/book/?stripe=cancelled#pay`,
      });
      return { url: session.url };
    }

    case "portal": {
      const found = await stripe.customers.list({ email: user.email!, limit: 1 });
      if (!found.data.length) throw new Oops("You have no card on file yet.");
      const s = await stripe.billingPortal.sessions.create({ customer: found.data[0].id, return_url: `${SITE}/book/#pay` });
      return { url: s.url };
    }

    case "invoice": {
      // { kind, id } for one item, or { items: [{kind,id}, ...] } for several on one invoice
      // (e.g. a customer's court rentals on several dates). All items go to one customer email.
      if (!isOwner) throw new Oops("Owners only.", 403);
      const refs = Array.isArray(body.items) && body.items.length ? body.items : [{ kind: body.kind, id: body.id }];
      if (refs.length > 20) throw new Oops("Put at most 20 items on one invoice.");
      const items = await Promise.all(refs.map((x: any) => loadItem(String(x.kind), String(x.id))));
      if (items.some((i) => i.amount <= 0)) throw new Oops("Nothing is due on one of these items.");
      const email = items[0].email;
      if (!email) throw new Oops("This customer has no email address.");
      if (items.some((i) => i.email.toLowerCase() !== email.toLowerCase())) throw new Oops("All items on one invoice must be for the same customer email.");
      const sent = await createInvoice(items);
      return { url: sent.hosted_invoice_url, number: sent.number, count: items.length };
    }

    case "refund": {
      // { txn, amount?, why? }  owner: refund one card payment
      // { kind, id, amount?, why? }  owner, or a customer for their own booking they just cancelled online
      const why = String(body.why ?? "").trim();
      const want = body.amount == null ? undefined : r2(Number(body.amount));
      if (want != null && !(want > 0)) throw new Oops("Enter an amount to refund.");
      if (body.txn) {
        if (!isOwner) throw new Oops("Owners only.", 403);
        const { data } = await admin.from("txns").select("data").eq("id", String(body.txn)).maybeSingle();
        if (!data || !isStripePayment(data.data)) throw new Oops("That card payment was not found.", 404);
        return { refunded: await refundOne(data.data, want, why || "owner refund") };
      }
      const kind = String(body.kind), id = String(body.id);
      if (!TABLE[kind]) throw new Oops("Unknown item type.");
      if (!isOwner) {
        const it = await loadItem(kind, id);
        const d = it.row.data ?? {};
        const ok = kind === "res" && it.row.user_id === user.id && d.status === "cancelled" &&
          String(d.cancel?.reason ?? "").startsWith("Cancelled by customer online") && !d.cancel?.stripeRefunded;
        if (!ok) throw new Oops("Refunds are handled by the front desk. Please contact StackLab.", 403);
      }
      let left = want, total = 0;
      for (const t of await stripePaymentsFor(kind, id)) {
        if (left != null && left <= 0) break;
        const got = await refundOne(t, left, why || (isOwner ? "owner refund" : "cancelled by customer"));
        total = r2(total + got); if (left != null) left = r2(left - got);
      }
      if (!isOwner && total > 0) {
        const { data } = await admin.from(TABLE[kind]).select("data").eq("id", id).maybeSingle();
        const c = data?.data?.cancel ?? {};
        await admin.rpc("patch_item", { p_kind: kind, p_item_id: id, p_patch: { cancel: {
          ...c, refund: total, stripeRefunded: true,
          reason: String(c.reason ?? "").replace(/ \(refund due: [^)]*\)$/, "") } } });
      }
      return { refunded: total };
    }

    case "voidInvoice": {
      // Owner cancels an unpaid item that was invoiced: void the Stripe invoice so it can no longer be
      // paid, and mark every item on that invoice as void (the others can be invoiced again).
      if (!isOwner) throw new Oops("Owners only.", 403);
      const it = await loadItem(String(body.kind), String(body.id)).catch(() => null);
      const invId = it?.row?.data?.invoice?.id ?? (await admin.from(TABLE[String(body.kind)]).select("data").eq("id", String(body.id)).maybeSingle()).data?.data?.invoice?.id;
      if (!invId) return { ok: true, voided: false };
      const inv = await stripe.invoices.retrieve(invId);
      if (inv.status === "paid") throw new Oops("That invoice was already paid. Refund it under All payments instead.");
      if (inv.status === "open" || inv.status === "uncollectible") await stripe.invoices.voidInvoice(invId);
      else if (inv.status === "draft") await stripe.invoices.del(invId);
      const refs = String(inv.metadata?.items ?? `${body.kind}:${body.id}:0`).split("|").map((s) => s.split(":"));
      const at = new Date().toISOString();
      await Promise.all(refs.map(([kind, id, amt]) => admin.rpc("patch_item", { p_kind: kind, p_item_id: id,
        p_patch: { invoice: { id: inv.id, number: inv.number, url: inv.hosted_invoice_url, amount: Number(amt) || 0, at, status: "void" } } })));
      return { ok: true, voided: true, number: inv.number, count: refs.length };
    }

    case "cancelMembership": {
      const it = await loadItem("mem", String(body.id));
      if (!isOwner && !mine(it, user)) throw new Oops("Not allowed.", 403);
      const sub = it.row.data.stripeSub;
      if (!sub) return { ok: true, stripe: false };
      if (body.now && isOwner) await stripe.subscriptions.cancel(sub);  // owner: end it today
      else await stripe.subscriptions.update(sub, { cancel_at_period_end: true });
      return { ok: true, stripe: true };
    }
  }
  throw new Oops("Unknown action.");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    return json(await handle(req));
  } catch (e) {
    const status = e instanceof Oops ? e.status : 500;
    console.error(e);
    return json({ error: e instanceof Oops ? e.message : "Payment service error. Please try again." }, status);
  }
});
