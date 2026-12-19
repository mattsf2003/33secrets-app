import assert from "node:assert/strict";
import { test } from "node:test";
import {
  billingLabels,
  checkoutMessage,
  membershipMessage,
  paymentTerms,
  unknownPayment,
} from "../src/lib/billing-messages.ts";
import { formatBillingDate } from "../src/lib/billing-date.ts";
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
const seconds = (iso) => Date.parse(iso) / 1000;
const renewal = seconds("2027-01-19T01:26:07Z");
const active = {
  plan: "monthly",
  status: "active",
  paidUntil: renewal,
  renewsAt: renewal,
  endsAt: null,
};
const local = (time, timeZone = "America/New_York") =>
  formatBillingDate(time, { locale: "en-US", timeZone });

test("the staging renewal falls on different local and UTC dates", () => {
  assert.equal(local(renewal), "January 18, 2027 at 8:26 PM EST");
  assert.equal(local(renewal, "UTC"), "January 19, 2027 at 1:26 AM UTC");
});
test("midnight and year rollover respect fractional time zone offsets", () => {
  const midnight = seconds("2026-12-31T18:15:00Z");
  assert.equal(
    local(midnight, "Asia/Kathmandu"),
    "January 1, 2027 at 12:00 AM GMT+5:45",
  );
  assert.equal(
    local(midnight, "America/Los_Angeles"),
    "December 31, 2026 at 10:15 AM PST",
  );
});
test("spring forward skips the missing local hour", () => {
  assert.equal(
    local(seconds("2027-03-14T06:59:00Z")),
    "March 14, 2027 at 1:59 AM EST",
  );
  assert.equal(
    local(seconds("2027-03-14T07:00:00Z")),
    "March 14, 2027 at 3:00 AM EDT",
  );
});
test("fall back distinguishes the repeated local hour", () => {
  assert.equal(
    local(seconds("2027-11-07T05:30:00Z")),
    "November 7, 2027 at 1:30 AM EDT",
  );
  assert.equal(
    local(seconds("2027-11-07T06:30:00Z")),
    "November 7, 2027 at 1:30 AM EST",
  );
});
test("monthly and annual renewals show the scheduled date in device time", () => {
  for (const plan of ["monthly", "annual"]) {
    assert.deepEqual(
      membershipMessage({ ...active, plan, paidUntil: renewal + 60 }),
      {
        title: plan === "monthly" ? "Monthly membership" : "Annual membership",
        timing: "Renews " + formatBillingDate(renewal),
      },
    );
  }
});
test("scheduled cancellation shows the earlier of paid coverage and cancellation", () => {
  for (const endsAt of [renewal - 3600, renewal, renewal + 3600]) {
    assert.deepEqual(membershipMessage({ ...active, endsAt }), {
      title: "Cancellation scheduled.",
      timing:
        "Your unlimited access continues until " +
        formatBillingDate(Math.min(endsAt, renewal)) +
        ".",
    });
  }
});
test("a scheduled end awaiting Stripe confirmation is not a payment request", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: renewal * 1000 });
  for (const plan of ["monthly", "annual"]) {
    const expiring = { ...active, plan, endsAt: renewal, paidUntil: null };
    assert.deepEqual(membershipMessage(expiring), {
      title: "Updating membership status…",
    });
    assert.match(
      membershipMessage({ ...expiring, status: "canceled" }).title,
      /Membership ended/,
    );
    for (const status of ["past_due", "unpaid"]) {
      assert.match(membershipMessage({ ...expiring, status }).title, /overdue/);
    }
    assert.match(
      membershipMessage({ ...expiring, status: "paused" }).title,
      /paused/,
    );
  }
});

test("pending payments keep their message before a cancellation or without one", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: renewal * 1000 - 1 });
  for (const override of [
    { endsAt: renewal },
    { endsAt: null },
    { status: "incomplete", endsAt: renewal - 1 },
  ]) {
    assert.match(
      membershipMessage({ ...active, ...override, paidUntil: null }).title,
      /Awaiting payment confirmation/,
    );
  }
});

test("membership status distinguishes pending, overdue and former customers", () => {
  assert.match(
    membershipMessage({ ...active, paidUntil: null }).title,
    /Awaiting payment/,
  );
  assert.match(
    membershipMessage({ ...active, status: "past_due" }).title,
    /overdue/,
  );
  assert.match(
    membershipMessage({ ...active, status: "canceled" }).title,
    /history and invoices/,
  );
  assert.match(membershipMessage({ plan: null }).title, /billing history/);
});
test("undated membership states omit both timing and its local time hint", () => {
  for (const override of [
    { plan: null },
    { renewsAt: null },
    { paidUntil: null, endsAt: renewal },
    ...["past_due", "unpaid", "paused", "canceled", "incomplete_expired"].map(
      (status) => ({ status }),
    ),
  ]) {
    assert.equal(
      membershipMessage({ ...active, ...override }).timing,
      undefined,
    );
  }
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
test("promotion review uses the same local dates for both ends of an offer", () => {
  const startsAt = renewal - 3600;
  const review = promotionReview(
    { ...sale, action: "create", startsAt, endsAt: renewal },
    [],
    startsAt - 60,
  );
  assert.equal(
    review.details[2],
    "Starts " +
      formatBillingDate(startsAt) +
      " · Ends " +
      formatBillingDate(renewal),
  );
});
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
