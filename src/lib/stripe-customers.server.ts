import type Stripe from "stripe";
import type { VerifiedUser } from "./auth/verify.server";
import type { Query } from "./pricing.server";
import {
  productId,
  stripeLive,
  type StripeMode,
} from "./stripe-config.server.ts";

type Link = {
  billing_id: string;
  stripe_customer_id: string | null;
  pending_email: string | null;
  livemode: boolean;
  recent: boolean;
};

export class BillingCustomerError extends Error {
  constructor(message = "Billing is temporarily unavailable.") {
    super(message);
  }
}

async function readLink(sql: Query, userId: string) {
  const [row] = await sql.query<Link>(
    `SELECT billing_id, stripe_customer_id, pending_email, livemode,
            created_at > now() - interval '23 hours' AS recent
       FROM stripe_customers WHERE user_id = $1`,
    [userId],
  );
  return row;
}

function verify(
  customer: Stripe.Customer | Stripe.DeletedCustomer,
  link: Link,
) {
  if (
    customer.deleted ||
    customer.livemode !== link.livemode ||
    customer.metadata.app !== "33secrets" ||
    customer.metadata.billing_id !== link.billing_id ||
    (link.stripe_customer_id && link.stripe_customer_id !== customer.id)
  )
    throw new BillingCustomerError("Billing account needs review.");
  return customer.id;
}

// Check the configured key against this database's catalog before sending
// any account data to Stripe. Products can have the same ID in different accounts.
async function verifyCatalogAccount(sql: Query, stripe: Stripe, live: boolean) {
  const [price] = await sql.query<{ id: string }>(
    `SELECT v.stripe_price_id AS id FROM subscription_plans p
       JOIN subscription_prices v ON v.stripe_price_id=p.current_price_id
      WHERE v.livemode=$2 AND v.stripe_product_id=$1 AND v.archived_at IS NULL
      LIMIT 1`,
    [productId, live],
  );
  if (!price)
    throw new BillingCustomerError("Stripe pricing is not configured.");
  const remote = await stripe.prices.retrieve(price.id);
  if (
    remote.livemode !== live ||
    remote.id !== price.id ||
    remote.product !== productId
  )
    throw new BillingCustomerError(
      "Stripe account does not match the catalog.",
    );
}

async function provision(stripe: Stripe, link: Link) {
  if (!link.recent) {
    // A v1 idempotency key may have expired. Recover only an exact,
    // unique match. An inconclusive search must never trigger a new create.
    const matches = await stripe.customers.search({
      query: `metadata['billing_id']:'${link.billing_id}'`,
      limit: 2,
    });
    if (matches.has_more || matches.data.length !== 1)
      throw new BillingCustomerError("Billing account needs review.");
    return verify(matches.data[0], link);
  }
  if (!link.pending_email) throw new BillingCustomerError();
  const customer = await stripe.customers.create(
    {
      email: link.pending_email,
      metadata: { app: "33secrets", billing_id: link.billing_id },
    },
    { idempotencyKey: "33secrets_customer_" + link.billing_id },
  );
  return verify(customer, link);
}

// Internal dependency-injected service. Call with an authenticated server
// identity and autocommit SQL. The reservation must survive a network failure.
export async function resolveBillingCustomer(
  sql: Query,
  stripe: Stripe,
  user: VerifiedUser,
  purpose: "checkout" | "portal",
  mode: StripeMode,
) {
  try {
    const live = stripeLive(mode);
    let link = await readLink(sql, user.id);
    if (link && link.livemode !== live) throw new BillingCustomerError();
    if (purpose === "portal" && !link?.stripe_customer_id)
      throw new BillingCustomerError("No billing account is linked.");
    if (!link?.stripe_customer_id) {
      await verifyCatalogAccount(sql, stripe, live);
      if (!link) {
        await sql.query(
          `INSERT INTO stripe_customers (user_id, pending_email, livemode)
           SELECT id,email,$2 FROM "user" WHERE id=$1
           ON CONFLICT (user_id) DO NOTHING`,
          [user.id, live],
        );
        link = await readLink(sql, user.id);
      }
    }
    if (!link || link.livemode !== live) throw new BillingCustomerError();
    if (link.stripe_customer_id) {
      return verify(
        await stripe.customers.retrieve(link.stripe_customer_id),
        link,
      );
    }
    const id = await provision(stripe, link);
    const linked = await sql.query(
      `UPDATE stripe_customers SET stripe_customer_id=$1, pending_email=NULL, linked_at=now()
       WHERE user_id=$2 AND billing_id=$3 AND livemode=$4 AND stripe_customer_id IS NULL
       RETURNING stripe_customer_id`,
      [id, user.id, link.billing_id, live],
    );
    // Another checkout can finish while Stripe is processing this one.
    if (!linked.length) {
      const existing = await readLink(sql, user.id);
      if (existing?.stripe_customer_id !== id || existing.livemode !== live)
        throw new BillingCustomerError("Billing account needs review.");
    }
    return id;
  } catch (error) {
    if (error instanceof BillingCustomerError) throw error;
    // Stripe and database errors can include contact information.
    throw new BillingCustomerError();
  }
}
