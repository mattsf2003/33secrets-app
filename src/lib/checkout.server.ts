import type Stripe from "stripe";
import { z } from "zod";
import {
  checkoutIdPattern,
  displayedTerms,
  type CheckoutState,
} from "./checkout.ts";
import { nowSeconds, promoCode, resolveCatalog } from "./promotions.server.ts";
import type { Query } from "./pricing.server.ts";
import {
  productId,
  stripeLive,
  matchesStripeMode,
  matchesCheckoutId,
  type StripeMode,
} from "./stripe-config.server.ts";

export const checkoutRequest = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("start"),
      plan: z.enum(["monthly", "annual"]),
      code: promoCode.nullable(),
      terms: z.string().max(128),
    })
    .strict(),
  z
    .object({
      action: z.literal("status"),
      sessionId: z.string().regex(checkoutIdPattern),
    })
    .strict(),
]);
type Start = Extract<z.infer<typeof checkoutRequest>, { action: "start" }>;
type Session = Stripe.Checkout.Session;
type Attempt = {
  id: string;
  stripe_session_id: string | null;
  stripe_customer_id: string;
  stripe_price_id: string;
  promotion_id: string | null;
  amount_cents: number;
  return_origin: string;
  expiry: number;
};

export class CheckoutError extends Error {}
const changed =
  "This offer has changed. Please review the updated prices before continuing.";
const subscribed =
  "You already have a subscription or a payment in progress. Check Manage billing in your account.";
const unavailable =
  "This checkout is unavailable. Check your account before starting another payment.";
const retry = "Another checkout is starting. Please try again in a moment.";

export async function checkAccount(sql: Query, userId: string) {
  const blocked = await sql.query(
    `SELECT u.id FROM "user" u
 LEFT JOIN trial_usage t ON u.id=t.user_id
 LEFT JOIN stripe_customers c ON c.user_id=u.id
 LEFT JOIN subscriptions s ON s.stripe_customer_id=c.stripe_customer_id
 WHERE u.id=$1 AND (u.role='admin' OR t.paid_until>now()
 OR s.status NOT IN ('canceled','incomplete_expired')) LIMIT 1`,
    [userId],
  );
  if (blocked.length) throw new CheckoutError(subscribed);
}

async function checkSubscriptions(
  stripe: Stripe,
  customer: string,
  mode: StripeMode,
) {
  // Stripe can know about a subscription before its webhook arrives.
  for await (const sub of stripe.subscriptions.list({
    customer,
    status: "all",
    limit: 100,
  })) {
    if (
      !matchesStripeMode(mode, sub.livemode) ||
      !["canceled", "incomplete_expired"].includes(sub.status)
    )
      throw new CheckoutError(subscribed);
  }
}

export async function checkoutOffer(
  sql: Query,
  input: Start,
  mode: StripeMode,
) {
  const { quote, selected, catalog } = await resolveCatalog(sql, input.code);
  const { plan } = input;
  const price = catalog.prices[plan];
  const promotion = selected[plan];
  if (
    !quote[plan] ||
    !matchesStripeMode(mode, price.live) ||
    price.product !== productId ||
    displayedTerms({ ...quote, live: price.live }, plan) !== input.terms ||
    (input.code && promotion?.code !== input.code)
  )
    throw new CheckoutError(changed);
  return {
    price,
    promotion,
    amount: quote.offers?.[plan]?.amount ?? price.amount,
  };
}

function checkedSession(session: Session, attempt: Attempt, mode: StripeMode) {
  if (
    !matchesStripeMode(mode, session.livemode) ||
    !matchesCheckoutId(mode, session.id) ||
    session.customer !== attempt.stripe_customer_id ||
    session.client_reference_id !== attempt.id ||
    session.mode !== "subscription" ||
    session.ui_mode !== "embedded_page" ||
    session.currency !== "usd" ||
    (attempt.stripe_session_id && session.id !== attempt.stripe_session_id) ||
    session.amount_total !== attempt.amount_cents ||
    !session.status
  )
    throw new CheckoutError(unavailable);
  return session;
}

async function finish(sql: Query, id: string, status: "expired" | "complete") {
  await sql.query(
    "UPDATE stripe_checkout_sessions SET status=$2 WHERE id=$1 AND status='open'",
    [id, status],
  );
}

const projection = `a.*,extract(epoch from a.expires_at)::double precision AS expiry`;

// Claim the single open slot before creating a session. Neither a database
// connection nor a row lock is held across calls to Stripe.
export async function startCheckout(
  sql: Query,
  stripe: Stripe,
  customer: string,
  input: Start,
  origin: string,
  mode: StripeMode,
) {
  const { price, promotion, amount } = await checkoutOffer(sql, input, mode);
  const promoId = promotion?.id ?? null;
  for (let pass = 0; pass < 3; pass++) {
    const [current] = await sql.query<Attempt>(
      `SELECT ${projection}
 FROM stripe_checkout_sessions a WHERE stripe_customer_id=$1 AND status in ('open','creating')`,
      [customer],
    );
    const same =
      current &&
      current.stripe_price_id === price.id &&
      current.promotion_id === promoId &&
      current.amount_cents === amount &&
      current.return_origin === origin;
    if (current?.stripe_session_id) {
      if (!matchesCheckoutId(mode, current.stripe_session_id))
        throw new CheckoutError(unavailable);
      const existing = checkedSession(
        await stripe.checkout.sessions.retrieve(current.stripe_session_id),
        current,
        mode,
      );
      if (existing.status === "complete") {
        await finish(sql, current.id, "complete");
        throw new CheckoutError(subscribed);
      }
      if (existing.status === "open") {
        if (same) {
          await checkSubscriptions(stripe, customer, mode);
          return existing.id;
        }
        // A different plan must invalidate the form in any other tab first.
        const expired = checkedSession(
          await stripe.checkout.sessions.expire(existing.id),
          current,
          mode,
        );
        if (expired.status !== "expired") throw new CheckoutError(retry);
      }
      await finish(sql, current.id, "expired");
      continue;
    }
    // No secret can reach a browser before its session ID is committed.
    // Stripe requires at least 30 minutes remaining when creating a session.
    if (current && current.expiry - nowSeconds() < 31 * 60) {
      await sql.query(
        "UPDATE stripe_checkout_sessions SET status='expired' WHERE id=$1 AND status='creating'",
        [current.id],
      );
      continue;
    }
    if (current && !same) throw new CheckoutError(retry);
    const attempt =
      current ??
      (
        await sql.query<Attempt>(
          `INSERT INTO stripe_checkout_sessions AS a
 (stripe_customer_id,stripe_price_id,promotion_id,amount_cents,return_origin)
 VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING ${projection}`,
          [customer, price.id, promoId, amount, origin],
        )
      )[0];
    if (!attempt) continue;
    const metadata = {
      app: "33secrets",
      attempt_id: attempt.id,
      plan: input.plan,
      price_id: price.id,
      ...(promotion ? { promotion_id: promotion.id } : {}),
    };
    const params: Stripe.Checkout.SessionCreateParams = {
      mode: "subscription",
      ui_mode: "embedded_page",
      // Stripe renders inside an iframe and needs literal colors from src/styles.css.
      branding_settings: {
        background_color: "#141418",
        button_color: "#d4af37",
        border_style: "rounded",
        font_family: "inter",
      },
      redirect_on_completion: "if_required",
      return_url: origin + "/checkout?session_id={CHECKOUT_SESSION_ID}",
      expires_at: Math.floor(attempt.expiry),
      customer,
      client_reference_id: attempt.id,
      metadata,
      subscription_data: { metadata },
      line_items: [{ price: price.id, quantity: 1 }],
      ...(promotion
        ? {
            discounts: [
              promotion.promotionCode
                ? { promotion_code: promotion.promotionCode }
                : { coupon: promotion.coupon },
            ],
          }
        : {}),
    };
    let session: Session;
    try {
      // Check after claiming the slot. A different tab can finish paying
      // between our initial read and the insert.
      await checkSubscriptions(stripe, customer, mode);
      session = await stripe.checkout.sessions.create(params, {
        idempotencyKey: "33secrets_checkout_" + attempt.id,
      });
    } catch (error) {
      // Definite parameter rejections created no session. Retain the reservation
      // on ambiguous transport failures so retries use the same idempotency key.
      const failure = error as { type?: string; code?: string };
      if (
        error instanceof CheckoutError ||
        (failure?.type === "StripeInvalidRequestError" &&
          failure.code !== "idempotency_key_in_use")
      )
        await sql.query(
          "UPDATE stripe_checkout_sessions SET status='expired' WHERE id=$1 AND status='creating'",
          [attempt.id],
        );
      throw error;
    }
    checkedSession(session, attempt, mode);
    if (session.status !== "open") throw new CheckoutError(unavailable);
    const saved = await sql.query(
      `UPDATE stripe_checkout_sessions SET stripe_session_id=$2,status='open'
 WHERE id=$1 AND (status='creating' OR (status='open' AND stripe_session_id=$2)) RETURNING id`,
      [attempt.id, session.id],
    );
    if (!saved.length) throw new CheckoutError(retry);
    return session.id;
  }
  throw new CheckoutError(retry);
}

export async function checkoutStatus(
  sql: Query,
  stripe: Stripe,
  userId: string,
  sessionId: string,
  mode: StripeMode,
): Promise<CheckoutState> {
  if (!matchesCheckoutId(mode, sessionId)) throw new CheckoutError(unavailable);
  const [attempt] = await sql.query<
    Attempt & {
      plan: CheckoutState["plan"];
      regular: number;
      duration: string | null;
    }
  >(
    `
 SELECT ${projection},v.plan_code AS plan,v.amount_cents AS regular,p.duration
 FROM stripe_checkout_sessions a
 JOIN stripe_customers c ON a.stripe_customer_id=c.stripe_customer_id
 JOIN subscription_prices v ON v.stripe_price_id=a.stripe_price_id
 LEFT JOIN subscription_promotions p ON p.id=a.promotion_id
 WHERE c.user_id=$1 AND a.stripe_session_id=$2 AND c.livemode=$3 AND v.livemode=$3`,
    [userId, sessionId, stripeLive(mode)],
  );
  if (!attempt)
    throw new CheckoutError("This checkout is unavailable for this account.");
  const session = checkedSession(
    await stripe.checkout.sessions.retrieve(sessionId),
    attempt,
    mode,
  );
  const status = session.status as CheckoutState["status"];
  if (status !== "open" && status !== "complete" && status !== "expired")
    throw new CheckoutError(unavailable);
  if (status !== "open") await finish(sql, attempt.id, status);
  if (status === "open" && !session.client_secret)
    throw new CheckoutError(unavailable);
  let membership: CheckoutState["membership"];
  let paymentFailed = false;
  if (status === "complete") {
    const subscription =
      typeof session.subscription === "string"
        ? session.subscription
        : session.subscription?.id;
    const [record] = await sql.query<{ active: boolean; status: string }>(
      `SELECT paid_until > now() AS active, status FROM subscriptions
        WHERE stripe_subscription_id=$1 AND stripe_customer_id=$2 AND stripe_price_id=$3`,
      [
        subscription ?? null,
        attempt.stripe_customer_id,
        attempt.stripe_price_id,
      ],
    );
    if (record?.active) membership = "active";
    else if (record?.status === "paused") membership = "paused";
    else if (record?.status === "unpaid" || record?.status === "past_due")
      membership = "overdue";
    else if (
      record?.status === "canceled" ||
      record?.status === "incomplete_expired"
    )
      membership = "inactive";
    else membership = "pending";

    // An unpaid session alone can still settle. Only report a failure for
    // this verified checkout after its signed failure event was processed.
    if (!record?.active && session.payment_status === "unpaid") {
      const [failed] = await sql.query(
        `SELECT 1 FROM stripe_events WHERE object_id=$1 AND livemode=$2
          AND event_type='checkout.session.async_payment_failed'
          AND processed_at IS NOT NULL LIMIT 1`,
        [sessionId, stripeLive(mode)],
      );
      paymentFailed = Boolean(failed);
    }
  }
  return {
    live: session.livemode,
    plan: attempt.plan,
    amount: attempt.amount_cents,
    renewal:
      attempt.duration === "forever" ? attempt.amount_cents : attempt.regular,
    expiresAt: session.expires_at,
    status,
    paid: status === "complete" && session.payment_status === "paid",
    membership,
    paymentFailed,
    ...(status === "open" ? { clientSecret: session.client_secret! } : {}),
  };
}
