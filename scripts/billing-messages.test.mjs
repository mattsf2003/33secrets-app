import assert from "node:assert/strict";
import { test } from "node:test";
import {
  billingLabels,
  checkoutMessage,
  membershipText,
  paymentTerms,
  unknownPayment,
} from "../src/lib/billing-messages.ts";
import {
  billingReviewError,
  pricingReview,
  promotionReview,
  reviewHeader,
  reviewedMode,
} from "../src/lib/billing-review.ts";

for (const live of [true, false]) {
  const mode = live ? "live" : "sandbox";
  const message = (membership, paid = false, paymentFailed = false) =>
    checkoutMessage({
      live,
      status: "complete",
      membership,
      paid,
      paymentFailed,
    });
  test(mode + " checkout and portal labels match the configured mode", () => {
    const { checkout, portal, admin, effect } = billingLabels(live);
    assert.equal(/sandbox/i.test(checkout), !live);
    assert.equal(/sandbox/i.test(portal), !live);
    assert.match(admin, live ? /Stripe Live/ : /Stripe Sandbox/);
    assert.match(effect, live ? /real customer/ : /test subscriptions/);
    const active = message("active", true);
    assert.equal(active.title, "Welcome to 33 Secrets Unlimited");
    assert.match(active.message, /unlimited access/);
    assert.equal(active.message.includes("No real money"), !live);
    if (live)
      assert.doesNotMatch(
        JSON.stringify([
          active,
          message("pending"),
          message("pending", true),
          message("pending", false, true),
          checkout,
          portal,
        ]),
        /test payment|sandbox|no real money/i,
      );
  });
  test(
    mode +
      " paid and processing states don’t claim activation or encourage repayment",
    () => {
      const waiting = message("pending", true);
      assert.match(waiting.title, /payment received/i);
      assert.match(waiting.message, /without paying again/);
      assert.match(message("pending").title, /confirming/i);
      assert.match(message("pending").message, /don’t submit another payment/);
      for (const state of [
        waiting,
        message("pending"),
        message("pending", false, true),
        message("paused"),
        message("overdue"),
      ])
        assert.doesNotMatch(
          JSON.stringify(state),
          /unlimited access|membership is active/i,
        );
      assert.match(unknownPayment, /check again before/i);
    },
  );
  test(
    mode + " unsuccessful, overdue, paused and ended states remain distinct",
    () => {
      assert.match(message("pending", false, true).title, /unsuccessful/);
      assert.doesNotMatch(message("pending", true, true).title, /unsuccessful/);
      assert.equal(message("overdue").title, "Payment overdue");
      assert.equal(message("paused").title, "Membership paused");
      assert.equal(message("inactive", true).title, "Membership ended");
      assert.doesNotMatch(message("inactive", true).message, /you have \d/i);
    },
  );
  test(
    mode + " admin writes reject stale tabs and absent acknowledgements",
    () => {
      const check = (value) =>
        billingReviewError(
          new Request("https://example.org/", {
            method: "POST",
            headers: value ? { [reviewHeader]: value } : {},
          }),
          live,
        );
      assert.ok(check(reviewedMode(!live)));
      assert.ok(check(null));
      assert.ok(check("live"));
      assert.equal(check(reviewedMode(live)), undefined);
      assert.equal(
        billingReviewError(new Request("https://example.org/"), live),
        undefined,
      );
    },
  );
}

test("paywall and checkout show the first payment, actual renewal rate and cadence", () => {
  assert.equal(
    paymentTerms("monthly", 7200, 9700),
    "$72.00 due today. Renews automatically at $97.00 per month until canceled.",
  );
  assert.equal(
    paymentTerms("annual", 72960, 72960),
    "$729.60 due today. Renews automatically at $729.60 per year until canceled.",
  );
});
test("membership status distinguishes verified coverage, cancellation, overdue balances and former customers", () => {
  const active = {
    plan: "monthly",
    status: "active",
    paidUntil: 2000000000,
    renewsAt: 2000000000,
  };
  assert.match(membershipText(active), /Monthly membership · Renews/);
  assert.match(
    membershipText({ ...active, endsAt: 2000000000 }),
    /Cancellation scheduled. Unlimited access until/,
  );
  assert.match(
    membershipText({ ...active, endsAt: 2000000000, paidUntil: null }),
    /Awaiting payment/,
  );
  assert.match(membershipText({ ...active, status: "past_due" }), /overdue/);
  assert.match(
    membershipText({ ...active, status: "canceled" }),
    /history and invoices/,
  );
  assert.match(membershipText({ plan: null }), /billing history/);
});
const pricing = {
  monthly: { amount: 9700, enabled: true },
  annual: { amount: 91200, enabled: true },
};
test("live review shows each changed price and plan visibility", () => {
  const review = pricingReview(pricing, {
    ...pricing,
    monthly: { amount: 7900, enabled: false },
  });
  assert.deepEqual(review.details, [
    "Monthly · $97.00 · Offered → $79.00 · Hidden",
  ]);
  assert.match(review.effect, /Existing members keep their rates/);
  assert.match(
    pricingReview(pricing, {
      monthly: { amount: 9700, enabled: false },
      annual: { amount: 91200, enabled: false },
    }).effect,
    /Both plans/,
  );
  assert.match(pricingReview(pricing, pricing).title, /archiving/);
});
const sale = {
  name: "Holiday",
  code: "SAVE20",
  scope: "both",
  kind: "percent",
  value: 20,
  duration: "forever",
  startsAt: null,
  endsAt: 2000000000,
};
test("live sale review shows terms and distinguishes immediate and scheduled publication", () => {
  const review = promotionReview({ ...sale, action: "create" }, [], 1800000000);
  assert.equal(review.action, "Start promotion");
  assert.match(
    review.details.join(" "),
    /SAVE20.*20% off.*Both plans.*Every payment/,
  );
  assert.match(review.effect, /continues on renewals/);
  const later = promotionReview(
    {
      ...sale,
      action: "create",
      startsAt: 1900000000,
      duration: "once",
      code: null,
    },
    [],
    1800000000,
  );
  assert.equal(later.action, "Schedule promotion");
  assert.match(later.effect, /regular rate/);
});
test("ending and retrying a live promotion identify the offer under review", () => {
  const items = [
    { ...sale, id: "1", startsAt: 1700000000, status: "published" },
  ];
  const end = promotionReview({ action: "end", id: "1" }, items, 1800000000);
  assert.equal(end.action, "End promotion");
  assert.match(end.details[0], /Holiday/);
  assert.match(end.effect, /Existing members keep/);
  assert.equal(
    promotionReview({ action: "retry", id: "1" }, items, 1800000000).action,
    "Retry sync",
  );
});
