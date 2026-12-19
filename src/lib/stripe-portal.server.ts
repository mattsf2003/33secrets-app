import type Stripe from "stripe";
import {
  stripeLive,
  matchesStripeMode,
  type StripeMode,
} from "./stripe-config.server.ts";
import type { Query } from "./pricing.server.ts";

const profile = "membership_v1";

// Use a dedicated configuration. Other apps can share this Stripe account.
export async function portalConfiguration(
  stripe: Stripe,
  mode: StripeMode,
  setup = false,
) {
  const live = stripeLive(mode);
  const configurations = stripe.billingPortal.configurations;
  let config: Stripe.BillingPortal.Configuration | undefined;
  for await (const entry of configurations.list({ active: true, limit: 100 })) {
    if (
      entry.metadata?.app !== "33secrets" ||
      entry.metadata.portal !== profile
    )
      continue;
    if (config) throw new Error("Multiple membership portal configurations");
    config = entry;
  }
  if (!config && setup) {
    config = await configurations.create(
      {
        name: "33 Secrets memberships",
        business_profile: { headline: "Manage your 33 Secrets membership" },
        metadata: { app: "33secrets", portal: profile },
        features: {
          invoice_history: { enabled: true },
          payment_method_update: { enabled: true },
          subscription_cancel: { enabled: true, mode: "at_period_end" },
          subscription_update: { enabled: false },
          customer_update: { enabled: false },
        },
      },
      { idempotencyKey: "33secrets_portal_" + profile },
    );
  }
  if (
    !config ||
    !config.active ||
    config.livemode !== live ||
    config.login_page?.enabled
  )
    throw new Error("Membership portal unavailable");
  const features = config.features;
  if (
    !features.invoice_history.enabled ||
    !features.payment_method_update.enabled ||
    !features.subscription_cancel.enabled ||
    features.subscription_cancel.mode !== "at_period_end" ||
    features.subscription_update.enabled ||
    features.subscription_pause?.enabled ||
    features.customer_update.enabled
  )
    throw new Error("Unexpected membership portal permissions");
  return config.id;
}

export async function createPortalSession(
  stripe: Stripe,
  customer: string,
  origin: string,
  mode: StripeMode,
) {
  const configuration = await portalConfiguration(stripe, mode);
  const returnUrl = new URL("/login?billing=return", origin).href;
  const session = await stripe.billingPortal.sessions.create({
    customer,
    configuration,
    return_url: returnUrl,
  });
  const url = new URL(session.url);
  if (
    !matchesStripeMode(mode, session.livemode) ||
    session.customer !== customer ||
    session.configuration !== configuration ||
    session.return_url !== returnUrl ||
    url.origin !== "https://billing.stripe.com" ||
    url.username ||
    url.password
  )
    throw new Error("Unexpected Stripe portal session");
  return url.href;
}

export type BillingSummary = {
  live: boolean;
  linked: boolean;
  plan: "monthly" | "annual" | null;
  status: string | null;
  endsAt: number | null;
  renewsAt: number | null;
  paidUntil: number | null;
};

// Keep invoices accessible to former subscribers. Never return Stripe IDs.
export async function billingSummary(
  sql: Query,
  userId: string,
  mode: StripeMode,
): Promise<BillingSummary> {
  const [record] = await sql.query<BillingSummary>(
    `
    SELECT c.livemode AS live, true AS linked, s.plan_code AS plan, s.status,
      extract(epoch FROM CASE WHEN s.paid_until > now() THEN s.paid_until END)::float8 AS "paidUntil",
      extract(epoch FROM coalesce(s.cancel_at,
        CASE WHEN s.cancel_at_period_end THEN s.current_period_end END))::float8 AS "endsAt",
      extract(epoch FROM s.current_period_end)::float8 AS "renewsAt"
    FROM stripe_customers c LEFT JOIN subscriptions s USING (stripe_customer_id)
    WHERE c.user_id=$1 AND c.stripe_customer_id IS NOT NULL AND c.livemode=$2
    ORDER BY (s.status NOT IN ('canceled','incomplete_expired')) DESC, s.created_at DESC LIMIT 1`,
    [userId, stripeLive(mode)],
  );
  return (
    record ?? {
      live: stripeLive(mode),
      linked: false,
      plan: null,
      status: null,
      endsAt: null,
      renewsAt: null,
      paidUntil: null,
    }
  );
}
