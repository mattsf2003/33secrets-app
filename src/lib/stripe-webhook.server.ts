import Stripe from "stripe";
import {
  checkStripeCatalog,
  matchesStripeMode,
  stripeLive,
  matchesCheckoutId,
  type StripeMode,
} from "./stripe-config.server.ts";
import type { Query } from "./pricing.server.ts";
import { productId } from "./stripe-pricing.server.ts";

type Transaction = <T>(work: (sql: Query) => Promise<T>) => Promise<T>;
type Database = { sql: Query; transaction: Transaction };

const supported = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "invoice.paid",
  "invoice.payment_succeeded",
  "invoice.payment_failed",
  "invoice.payment_action_required",
  "invoice.marked_uncollectible",
  "invoice.voided",
]);

function id(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}

function target(event: Stripe.Event) {
  if (!supported.has(event.type)) return;
  const object = event.data.object;
  if (object.object === "checkout.session" && object.mode === "subscription") {
    return {
      customer: id(object.customer),
      subscription: id(object.subscription),
      checkout: object.id,
    };
  }
  if (object.object === "subscription") {
    return { customer: id(object.customer), subscription: object.id };
  }
  if (object.object === "invoice") {
    // Older webhook destinations expose the subscription at the top level.
    const legacy = object as Stripe.Invoice & { subscription?: string };
    const subscription = id(
      object.parent?.subscription_details?.subscription ?? legacy.subscription,
    );
    if (subscription) return { customer: id(object.customer), subscription };
  }
}

class InvalidBillingData extends Error {}
class ConcurrentSync extends Error {}

type Attempt = {
  stripe_session_id: string;
  stripe_price_id: string;
  promotion_id: string | null;
  amount_cents: number;
  plan_code: string;
  regular: number;
  known: boolean;
};

// Only a settled recurring invoice for this item can extend the allowance.
// A subscription can be active while its payment is still being processed.
function coverage(
  sub: Stripe.Subscription,
  item: Stripe.SubscriptionItem,
  invoice: Stripe.Invoice | null,
  attempt: Attempt,
) {
  if (
    !invoice ||
    invoice.status !== "paid" ||
    invoice.amount_remaining !== 0 ||
    sub.status !== "active" ||
    sub.pause_collection
  )
    return null;
  const line = invoice.lines.data.find((line) => {
    const details = line.parent?.subscription_item_details;
    // Stripe can shorten the item at cancel_at without revising the paid
    // invoice. Only accept that explicit cutoff within the same paid period.
    const shortened =
      sub.cancel_at === item.current_period_end &&
      item.current_period_end < line.period.end;
    return (
      details?.subscription_item === item.id &&
      !details.proration &&
      id(line.pricing?.price_details?.price) === item.price.id &&
      line.period.start === item.current_period_start &&
      (line.period.end === item.current_period_end || shortened)
    );
  });
  if (
    !line ||
    (invoice.billing_reason === "subscription_create" &&
      invoice.total !== attempt.amount_cents)
  )
    throw new InvalidBillingData();
  return Math.min(
    item.current_period_end,
    sub.cancel_at ?? item.current_period_end,
  );
}

async function snapshot(
  sql: Query,
  stripe: Stripe,
  customer: string,
  subscription: string,
  mode: StripeMode,
  checkout?: string,
) {
  const sub = await stripe.subscriptions.retrieve(subscription, {
    expand: ["latest_invoice"],
  });
  if (
    !matchesStripeMode(mode, sub.livemode) ||
    sub.id !== subscription ||
    id(sub.customer) !== customer
  )
    throw new InvalidBillingData();
  if (sub.metadata.app !== "33secrets") return;
  const [attempt] = await sql.query<Attempt>(
    `SELECT a.stripe_session_id, a.stripe_price_id, a.promotion_id, a.amount_cents,
            p.plan_code, p.amount_cents AS regular,
            EXISTS (SELECT 1 FROM subscriptions s WHERE s.stripe_subscription_id=$3
                    AND s.stripe_customer_id=a.stripe_customer_id) AS known
       FROM stripe_checkout_sessions a JOIN subscription_prices p USING (stripe_price_id)
      WHERE a.id=$1 AND a.stripe_customer_id=$2 AND p.livemode=$5
        AND p.stripe_product_id=$4 AND a.stripe_session_id IS NOT NULL`,
    [sub.metadata.attempt_id, customer, sub.id, productId, stripeLive(mode)],
  );
  const [item] = sub.items.data;
  const price = item?.price;
  if (
    !attempt ||
    !matchesCheckoutId(mode, attempt.stripe_session_id) ||
    (checkout && checkout !== attempt.stripe_session_id) ||
    sub.items.has_more ||
    sub.items.data.length !== 1 ||
    item.quantity !== 1 ||
    sub.metadata.plan !== attempt.plan_code ||
    sub.metadata.price_id !== attempt.stripe_price_id ||
    (sub.metadata.promotion_id ?? null) !== attempt.promotion_id ||
    price.id !== attempt.stripe_price_id ||
    !matchesStripeMode(mode, price.livemode) ||
    price.currency !== "usd" ||
    price.unit_amount !== attempt.regular ||
    id(price.product) !== productId ||
    !item.current_period_start ||
    item.current_period_end <= item.current_period_start
  )
    throw new InvalidBillingData();

  // Verify the original purchase against Stripe before accepting a new link,
  // even when an invoice event arrives before checkout.session.completed.
  if (!attempt.known) {
    const session = await stripe.checkout.sessions.retrieve(
      attempt.stripe_session_id,
    );
    if (
      !matchesStripeMode(mode, session.livemode) ||
      session.id !== attempt.stripe_session_id ||
      session.mode !== "subscription" ||
      session.client_reference_id !== sub.metadata.attempt_id ||
      id(session.customer) !== customer ||
      id(session.subscription) !== sub.id ||
      session.amount_total !== attempt.amount_cents ||
      session.currency !== "usd"
    )
      throw new InvalidBillingData();
  }
  const invoice = sub.latest_invoice;
  if (
    typeof invoice === "string" ||
    (invoice &&
      (!matchesStripeMode(mode, invoice.livemode) ||
        invoice.currency !== "usd" ||
        id(invoice.customer) !== customer ||
        id(invoice.parent?.subscription_details?.subscription) !== sub.id))
  )
    throw new InvalidBillingData();

  const paidUntil = coverage(sub, item, invoice, attempt);
  return { sub, item, invoice, attempt, paidUntil };
}

type Snapshot = NonNullable<Awaited<ReturnType<typeof snapshot>>>;

async function apply(
  sql: Query,
  user: string,
  customer: string,
  data: Snapshot,
) {
  const { sub, item, invoice, attempt, paidUntil } = data;
  const discount =
    invoice?.total_discount_amounts?.reduce((sum, d) => sum + d.amount, 0) ?? 0;
  const rows = await sql.query(
    `INSERT INTO subscriptions AS s
      (stripe_subscription_id, stripe_customer_id, plan_code, stripe_price_id, promotion_id, status,
       current_period_start,current_period_end,cancel_at_period_end,cancel_at,canceled_at,ended_at,
       latest_invoice_id,latest_amount_paid_cents,latest_discount_cents,paid_until)
     VALUES ($1,$2,$3,$4,$5,$6,to_timestamp($7),to_timestamp($8),$9,to_timestamp($10),
             to_timestamp($11),to_timestamp($12),$13,$14,$15,to_timestamp($16))
     ON CONFLICT (stripe_subscription_id) DO UPDATE SET
       status=excluded.status, current_period_start=excluded.current_period_start,
       current_period_end=excluded.current_period_end, cancel_at_period_end=excluded.cancel_at_period_end,
       cancel_at=excluded.cancel_at, canceled_at=excluded.canceled_at, ended_at=excluded.ended_at,
       latest_invoice_id=excluded.latest_invoice_id, latest_amount_paid_cents=excluded.latest_amount_paid_cents,
       latest_discount_cents=excluded.latest_discount_cents, updated_at=now(),
       paid_until=CASE WHEN excluded.paid_until IS NOT NULL THEN excluded.paid_until
         WHEN excluded.status IN ('active','past_due') AND s.paid_until IS NOT NULL
           THEN least(s.paid_until,excluded.cancel_at)
         ELSE NULL END
     WHERE s.stripe_customer_id=excluded.stripe_customer_id AND s.stripe_price_id=excluded.stripe_price_id
     RETURNING stripe_subscription_id`,
    [
      sub.id,
      customer,
      attempt.plan_code,
      attempt.stripe_price_id,
      attempt.promotion_id,
      sub.status,
      item.current_period_start,
      item.current_period_end,
      sub.cancel_at_period_end,
      sub.cancel_at,
      sub.canceled_at,
      sub.ended_at,
      invoice?.id,
      invoice?.amount_paid,
      invoice ? discount : null,
      paidUntil,
    ],
  );
  if (!rows.length) throw new InvalidBillingData();
  await sql.query(
    `INSERT INTO trial_usage(user_id, paid_until)
     SELECT $1, max(paid_until) FROM subscriptions WHERE stripe_customer_id=$2
     ON CONFLICT (user_id) DO UPDATE SET paid_until=excluded.paid_until`,
    [user, customer],
  );
}

// A signed event is a notification, not a snapshot. Fetch the current state
// outside the transaction, then discard it if another delivery won the race.
async function reconcile(
  db: Database,
  stripe: Stripe,
  event: Stripe.Event,
  ref: NonNullable<ReturnType<typeof target>>,
  mode: StripeMode,
) {
  const { customer, subscription, checkout } = ref;
  if (checkout && !matchesCheckoutId(mode, checkout))
    throw new InvalidBillingData();
  if (!customer) return markProcessed(db.sql, event.id);
  const [owner] = await db.sql.query<{
    user_id: string;
    sync_revision: number;
    livemode: boolean;
  }>(
    "SELECT user_id,sync_revision,livemode FROM stripe_customers WHERE stripe_customer_id=$1",
    [customer],
  );
  if (!owner) return markProcessed(db.sql, event.id);
  if (!matchesStripeMode(mode, owner.livemode)) throw new InvalidBillingData();
  const data = subscription
    ? await snapshot(db.sql, stripe, customer, subscription, mode, checkout)
    : null;
  if (!data && !checkout) return markProcessed(db.sql, event.id);
  await db.transaction(async (sql) => {
    const pending = await sql.query(
      "SELECT 1 FROM stripe_events WHERE stripe_event_id=$1 AND processed_at IS NULL FOR UPDATE",
      [event.id],
    );
    if (!pending.length) return;
    const locked = await sql.query(
      `UPDATE stripe_customers SET sync_revision=sync_revision+1
       WHERE stripe_customer_id=$1 AND user_id=$2 AND sync_revision=$3 AND livemode=$4 RETURNING user_id`,
      [customer, owner.user_id, owner.sync_revision, stripeLive(mode)],
    );
    if (!locked.length) throw new ConcurrentSync();
    if (data) await apply(sql, owner.user_id, customer, data);
    const sessionId =
      checkout ??
      (data?.paidUntil ? data.attempt.stripe_session_id : undefined);
    if (sessionId) {
      await sql.query(
        `UPDATE stripe_checkout_sessions SET status=$1 WHERE stripe_session_id=$2
           AND stripe_customer_id=$3 AND status='open'`,
        [
          event.type === "checkout.session.expired" ? "expired" : "complete",
          sessionId,
          customer,
        ],
      );
    }
    await markProcessed(sql, event.id);
  });
}

async function markProcessed(sql: Query, eventId: string) {
  await sql.query(
    "UPDATE stripe_events SET processed_at=now(),last_error_code=NULL WHERE stripe_event_id=$1 AND processed_at IS NULL",
    [eventId],
  );
}

async function processEvent(
  db: Database,
  stripe: Stripe,
  event: Stripe.Event,
  mode: StripeMode,
) {
  const ref = target(event);
  if (!ref?.customer || !("id" in event.data.object)) return;
  const claimed = await db.sql.query(
    `INSERT INTO stripe_events AS e (stripe_event_id,event_type,livemode,stripe_created_at,object_id,attempts)
     VALUES ($1,$2,$5,to_timestamp($3),$4,1)
     ON CONFLICT (stripe_event_id) DO UPDATE SET attempts=e.attempts+1
     WHERE e.processed_at IS NULL AND e.livemode=excluded.livemode RETURNING stripe_event_id`,
    [
      event.id,
      event.type,
      event.created,
      event.data.object.id,
      stripeLive(mode),
    ],
  );
  if (!claimed.length) return;
  try {
    for (let retry = 0; ; retry++) {
      try {
        await reconcile(db, stripe, event, ref, mode);
        break;
      } catch (error) {
        // A single payment can produce checkout, subscription and both
        // invoice notifications almost simultaneously.
        if (!(error instanceof ConcurrentSync) || retry >= 4) throw error;
      }
    }
  } catch (error) {
    const code =
      error instanceof InvalidBillingData
        ? "billing_mismatch"
        : error instanceof ConcurrentSync
          ? "concurrent_update"
          : "sync_failed";
    await db.sql.query(
      "UPDATE stripe_events SET last_error_code=$2 WHERE stripe_event_id=$1 AND processed_at IS NULL",
      [event.id, code],
    );
    throw error;
  }
}

export async function handleWebhook(
  request: Request,
  config: { mode: StripeMode; webhookSecret: string },
  connect: () => Promise<Database & { stripe: Stripe }>,
) {
  const signature = request.headers.get("stripe-signature");
  if (!signature) return new Response(null, { status: 400 });
  let event: Stripe.Event;
  try {
    event = Stripe.webhooks.constructEvent(
      Buffer.from(await request.arrayBuffer()),
      signature,
      config.webhookSecret,
    );
    if (
      !matchesStripeMode(config.mode, event.livemode) ||
      !event.id?.startsWith("evt_") ||
      !event.data?.object ||
      ("livemode" in event.data.object &&
        !matchesStripeMode(config.mode, event.data.object.livemode))
    )
      return new Response(null, { status: 400 });
  } catch {
    return new Response(null, { status: 400 });
  }
  if (supported.has(event.type)) {
    const db = await connect();
    await checkStripeCatalog(db.sql, config.mode);
    await processEvent(db, db.stripe, event, config.mode);
  }
  return new Response(null, { status: 200 });
}
