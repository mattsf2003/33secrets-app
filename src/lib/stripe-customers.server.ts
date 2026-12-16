import type Stripe from "stripe";
import type { VerifiedUser } from "./auth/verify.server";
import type { Query } from "./pricing.server";
import { productId } from "./stripe-pricing.server.ts";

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
    customer.livemode ||
    customer.metadata.app !== "33secrets" ||
    customer.metadata.billing_id !== link.billing_id ||
    (link.stripe_customer_id && link.stripe_customer_id !== customer.id)
  )
    throw new BillingCustomerError("Billing account needs review.");
  return customer.id;
}

// Check the configured key against this database's catalog before sending
// any account data to Stripe. The product name alone is shared by sandboxes.
async function verifySandbox(sql: Query, stripe: Stripe) {
  const [price] = await sql.query<{ id: string }>(
    `SELECT v.stripe_price_id AS id FROM subscription_plans p
       JOIN subscription_prices v ON v.stripe_price_id=p.current_price_id
      WHERE NOT v.livemode AND v.stripe_product_id=$1 AND v.archived_at IS NULL
      LIMIT 1`,
    [productId],
  );
  if (!price)
    throw new BillingCustomerError("Sandbox pricing is not configured.");
  const remote = await stripe.prices.retrieve(price.id);
  if (remote.livemode || remote.id !== price.id || remote.product !== productId)
    throw new BillingCustomerError(
      "Stripe sandbox does not match the catalog.",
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
) {
  try {
    let link = await readLink(sql, user.id);
    if (purpose === "portal" && !link?.stripe_customer_id)
      throw new BillingCustomerError("No billing account is linked.");
    if (!link?.stripe_customer_id) {
      await verifySandbox(sql, stripe);
      if (!link) {
        await sql.query(
          `INSERT INTO stripe_customers (user_id, pending_email)
           SELECT id,email FROM "user" WHERE id=$1
           ON CONFLICT (user_id) DO NOTHING`,
          [user.id],
        );
        link = await readLink(sql, user.id);
      }
    }
    if (!link || link.livemode) throw new BillingCustomerError();
    if (link.stripe_customer_id) {
      return verify(
        await stripe.customers.retrieve(link.stripe_customer_id),
        link,
      );
    }
    const id = await provision(stripe, link);
    const linked = await sql.query(
      `UPDATE stripe_customers SET stripe_customer_id=$1, pending_email=NULL, linked_at=now()
       WHERE user_id=$2 AND billing_id=$3 AND NOT livemode AND stripe_customer_id IS NULL
       RETURNING stripe_customer_id`,
      [id, user.id, link.billing_id],
    );
    // Another checkout can finish while Stripe is processing this one.
    if (
      !linked.length &&
      (await readLink(sql, user.id))?.stripe_customer_id !== id
    )
      throw new BillingCustomerError("Billing account needs review.");
    return id;
  } catch (error) {
    if (error instanceof BillingCustomerError) throw error;
    // Stripe and database errors can include contact information.
    throw new BillingCustomerError();
  }
}
