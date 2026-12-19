import { useState } from "react";
import * as AlertDialog from "@radix-ui/react-alert-dialog";
import { CircleDollarSign, FlaskConical } from "lucide-react";
import { billingLabels } from "@/lib/billing-messages";
import type { Review } from "@/lib/billing-review";

export function BillingEnvironment({ live }: { live: boolean }) {
  const labels = billingLabels(live);
  const Icon = live ? CircleDollarSign : FlaskConical;
  return (
    <div
      className={
        "mb-5 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border px-4 py-3 text-sm " +
        (live
          ? "border-emerald-400/40 bg-emerald-400/10 text-emerald-200"
          : "border-gold/35 bg-gold/10 text-gold-light")
      }
    >
      <strong className="flex items-center gap-2">
        <Icon aria-hidden="true" className="size-4" />
        {labels.admin}
      </strong>
      <span className="text-fg">{labels.effect}</span>
    </div>
  );
}

export function LiveBillingReview({
  review,
  cancel,
  confirm,
}: {
  review: Review;
  cancel: () => void;
  confirm: () => void;
}) {
  const [trigger] = useState(() => document.activeElement);
  return (
    <AlertDialog.Root
      open
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="fixed inset-0 z-50 bg-black/75" />
        <AlertDialog.Content
          className="fixed top-1/2 left-1/2 z-50 max-h-[90dvh] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-gold/40 bg-surface p-6 text-fg shadow-2xl"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (trigger instanceof HTMLElement) trigger.focus();
          }}
        >
          <p className="mb-2 text-xs font-semibold uppercase tracking-widest text-emerald-200">
            {billingLabels(true).admin}
          </p>
          <AlertDialog.Title className="text-xl font-semibold">
            {review.title}
          </AlertDialog.Title>
          <AlertDialog.Description asChild>
            <div className="mt-4 text-sm leading-relaxed">
              <ul className="divide-y divide-white/10 border-y border-white/10 tabular-nums">
                {review.details.map((line, i) => (
                  <li className="py-2 [overflow-wrap:anywhere]" key={i}>
                    {line}
                  </li>
                ))}
              </ul>
              <p className="mt-4 text-muted">{review.effect}</p>
            </div>
          </AlertDialog.Description>
          <div className="mt-6 flex flex-wrap justify-end gap-3">
            <AlertDialog.Cancel className="min-h-11 rounded-full border border-white/25 px-5 text-sm font-semibold">
              Cancel
            </AlertDialog.Cancel>
            <AlertDialog.Action
              onClick={confirm}
              className="min-h-11 rounded-full bg-gold-light px-5 text-sm font-bold text-black"
            >
              {review.action}
            </AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
