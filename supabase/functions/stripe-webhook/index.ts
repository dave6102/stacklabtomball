// StackLab Tomball -- Stripe webhook. Stripe calls this when money moves; it
// records the payment once (apply_stripe_payment is idempotent on the txn id)
// and marks the booking, class, day pass, trainer package or membership paid.

import Stripe from "npm:stripe@17.7.0";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!, {
  apiVersion: "2025-02-24.acacia",
  httpClient: Stripe.createFetchHttpClient(),
});
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const crypto = Stripe.createSubtleCryptoProvider();

const TYPE: Record<string, string> = { res: "rental", reg: "class", mem: "membership", drop: "dropin", pkg: "trainer" };
const LABEL: Record<string, string> = { res: "Court rental", reg: "Class", mem: "Gym-access membership", drop: "Gym-access day pass", pkg: "Trainer package" };
const chicagoDate = (ts: number) => new Date(ts * 1000).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });

function parseItems(s?: string | null) {
  return (s ?? "").split("|").filter(Boolean).map((x) => {
    const [kind, id, amount] = x.split(":");
    return { kind, id, amount: Number(amount) };
  });
}

// What the payment was for. Custom invoice items use the owner's own description.
async function wording(kind: string, id: string) {
  if (kind === "pkg") {
    const { data } = await admin.from("packages").select("data").eq("id", id).maybeSingle();
    if (data?.data?.custom) return { type: "custom", label: String(data.data.desc || "Custom item") };
  }
  return { type: TYPE[kind] ?? kind, label: LABEL[kind] ?? "Payment" };
}

async function apply(txnId: string, kind: string, id: string, amount: number, desc: string, ref: Record<string, unknown>, patch = {}, type = TYPE[kind] ?? kind) {
  const { data, error } = await admin.rpc("apply_stripe_payment", {
    p_txn_id: txnId, p_kind: kind, p_item_id: id, p_amount: amount,
    p_type: type, p_desc: desc, p_stripe: ref, p_patch: patch,
  });
  if (error) throw error;
  console.log(data ? "recorded" : "already recorded", txnId, kind, id, amount);
}

async function refund(txnId: string, of: string, amount: number, desc: string, ref: Record<string, unknown>) {
  const { data, error } = await admin.rpc("apply_stripe_refund", {
    p_txn_id: txnId, p_refund_of: of, p_amount: amount, p_desc: desc, p_stripe: ref,
  });
  if (error) throw error;
  console.log(data ? "refund recorded" : "refund already recorded", txnId, of, amount);
}

// Card brand + last 4 (or wallet/Link) of the charge behind a payment, saved with the
// transaction so owner reports can show which card paid. Never blocks recording a payment.
async function cardOf(o: { payment_intent?: unknown; charge?: unknown }): Promise<Record<string, unknown>> {
  try {
    let ch: Stripe.Charge | null = null;
    const id = (x: unknown) => (typeof x === "string" ? x : (x as any)?.id) as string | undefined;
    if (id(o.charge)) ch = await stripe.charges.retrieve(id(o.charge)!);
    else if (id(o.payment_intent)) {
      const pi = await stripe.paymentIntents.retrieve(id(o.payment_intent)!, { expand: ["latest_charge"] });
      ch = pi.latest_charge && typeof pi.latest_charge !== "string" ? pi.latest_charge : null;
    }
    const d = ch?.payment_method_details as any;
    if (!d) return {};
    const c = d.card ?? d.card_present ?? null;
    return { card: { type: d.type, brand: c?.brand ?? null, last4: c?.last4 ?? null, wallet: c?.wallet?.type ?? null } };
  } catch (e) {
    console.error("card lookup failed", e);
    return {};
  }
}

async function memberIdFor(subId: string | null | undefined) {
  if (!subId) return null;
  const sub = await stripe.subscriptions.retrieve(subId);
  return sub.metadata?.member_id ?? null;
}

async function handle(event: Stripe.Event) {
  const live = { livemode: event.livemode };  // false = Stripe test mode (sandbox)
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const s = event.data.object as Stripe.Checkout.Session;
      if (s.mode === "payment" && s.payment_status === "paid") {
        const items = parseItems(s.metadata?.items);
        const card = await cardOf({ payment_intent: s.payment_intent });
        for (const [i, it] of items.entries()) {
          const w = await wording(it.kind, it.id);
          await apply(`stripe_${s.id}_${i}`, it.kind, it.id, it.amount, `${w.label} (paid online)`,
            { session: s.id, payment_intent: s.payment_intent, ...live, ...card }, {}, w.type);
        }
      } else if (s.mode === "subscription" && s.metadata?.member_id) {
        await admin.rpc("patch_item", {
          p_kind: "mem", p_item_id: s.metadata.member_id,
          p_patch: { stripeSub: s.subscription, stripeCustomer: s.customer, autopay: true },
        });
      }
      return;
    }

    case "invoice.paid": {
      const inv = event.data.object as Stripe.Invoice;
      if (!inv.amount_paid) return;  // $0 trial invoice
      const amount = inv.amount_paid / 100;
      const ref = { invoice: inv.id, number: inv.number, url: inv.hosted_invoice_url, ...live,
        ...(await cardOf({ charge: (inv as any).charge, payment_intent: (inv as any).payment_intent })) };
      const subId = typeof inv.subscription === "string" ? inv.subscription : inv.subscription?.id;
      if (subId) {
        const memberId = inv.subscription_details?.metadata?.member_id ?? await memberIdFor(subId);
        if (!memberId) return;
        const end = inv.lines?.data?.[0]?.period?.end;
        await apply(`stripe_${inv.id}`, "mem", memberId, amount, "Gym-access membership (autopay)", ref,
          { stripeSub: subId, stripeCustomer: inv.customer, autopay: true, ...(end ? { nextBill: chicagoDate(end) } : {}) });
        return;
      }
      const items = parseItems(inv.metadata?.items);
      for (const [i, it] of items.entries()) {
        const w = await wording(it.kind, it.id);
        await apply(`stripe_${inv.id}_${i}`, it.kind, it.id, it.amount, `${w.label} (invoice ${inv.number ?? ""})`.trim(), ref,
          { invoice: { id: inv.id, number: inv.number, url: inv.hosted_invoice_url, amount: it.amount, status: "paid", at: new Date().toISOString() } }, w.type);
      }
      return;
    }

    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const sub = event.data.object as Stripe.Subscription;
      const memberId = sub.metadata?.member_id;
      if (!memberId) return;
      const ended = event.type === "customer.subscription.deleted" || sub.status === "canceled";
      const cancelling = ended || sub.cancel_at_period_end;
      // cancelled right away by an owner: access ends when it ended, not at the end of the paid month
      const end = (ended && sub.ended_at) ? sub.ended_at : (sub.items?.data?.[0]?.current_period_end ?? (sub as any).current_period_end);
      const patch: Record<string, unknown> = cancelling
        ? { status: "cancelled", cancelledAt: chicagoDate(Math.floor(Date.now() / 1000)), autopay: false, ...(end ? { nextBill: chicagoDate(end) } : {}) }
        : { status: "active", cancelledAt: "", autopay: true };
      if (ended) patch.stripeSub = null;
      await admin.rpc("patch_item", { p_kind: "mem", p_item_id: memberId, p_patch: patch });
      return;
    }

    case "charge.refunded": {
      // Refunds made from the website are already recorded (same txn id, so this is a no-op);
      // refunds made in the Stripe app/dashboard are recorded here so the site's books match.
      const ch = event.data.object as Stripe.Charge;
      const pi = typeof ch.payment_intent === "string" ? ch.payment_intent : ch.payment_intent?.id;
      const invId = typeof (ch as any).invoice === "string" ? (ch as any).invoice : (ch as any).invoice?.id;
      const refunds = await stripe.refunds.list({ charge: ch.id, limit: 100 });
      for (const re of refunds.data) {
        if (re.status === "failed" || re.status === "canceled") continue;
        const seen = await admin.from("txns").select("id").eq("data->stripe->>refund", re.id).limit(1);
        if (seen.error) throw seen.error;
        if (seen.data?.length) continue;
        const ref = { refund: re.id, payment_intent: pi ?? null };
        if (re.metadata?.txn) {
          const { data } = await admin.from("txns").select("data").eq("id", re.metadata.txn).maybeSingle();
          await refund(`stripe_${re.id}`, re.metadata.txn, re.amount / 100, `Refund: ${data?.data?.desc ?? "payment"}`, ref);
          continue;
        }
        // Dashboard refund: spread it over this charge's payments, oldest first.
        const orig: any[] = [];
        for (const [col, val] of [["payment_intent", pi], ["invoice", invId]] as const) {
          if (!val) continue;
          const { data, error } = await admin.from("txns").select("data").eq(`data->stripe->>${col}`, val);
          if (error) throw error;
          for (const r of data ?? []) if (Number(r.data.amount) > 0 && !orig.some((o) => o.id === r.data.id)) orig.push(r.data);
        }
        orig.sort((a, b) => String(a.at).localeCompare(String(b.at)));
        let left = re.amount / 100;
        for (const t of orig) {
          if (left <= 0) break;
          const { data: prev } = await admin.from("txns").select("data").eq("data->>refundOf", t.id);
          const avail = Math.round((Number(t.amount) + (prev ?? []).reduce((a: number, r: any) => a + Number(r.data.amount), 0)) * 100) / 100;
          const amt = Math.round(Math.min(left, avail) * 100) / 100;
          if (amt <= 0) continue;
          await refund(`stripe_${re.id}_${t.id}`, t.id, amt, `Refund: ${t.desc ?? "payment"} (refunded in Stripe)`, ref);
          left = Math.round((left - amt) * 100) / 100;
        }
        if (left > 0) console.log("refund not matched to a site payment", re.id, left);
      }
      return;
    }

    case "invoice.payment_failed": {
      const inv = event.data.object as Stripe.Invoice;
      const subId = typeof inv.subscription === "string" ? inv.subscription : inv.subscription?.id;
      const memberId = inv.subscription_details?.metadata?.member_id ?? await memberIdFor(subId);
      if (memberId) await admin.rpc("patch_item", { p_kind: "mem", p_item_id: memberId, p_patch: { paymentFailedAt: new Date().toISOString() } });
      return;
    }
  }
}

Deno.serve(async (req) => {
  const sig = req.headers.get("Stripe-Signature");
  const body = await req.text();
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(body, sig!, Deno.env.get("STRIPE_WEBHOOK_SECRET")!, undefined, crypto);
  } catch (e) {
    console.error("bad signature", e);
    return new Response("Bad signature", { status: 400 });
  }
  try {
    await handle(event);
    return new Response(JSON.stringify({ received: true }), { headers: { "Content-Type": "application/json" } });
  } catch (e) {
    console.error(event.type, event.id, e);
    return new Response("Handler error", { status: 500 });  // Stripe retries
  }
});
