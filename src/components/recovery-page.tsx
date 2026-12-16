import {
  ArrowLeft,
  KeyRound,
  MailCheck,
  CircleCheck,
  Link2Off,
} from "lucide-react";
import type { ReactNode } from "react";
import { authEnabled } from "@/lib/auth/client";

export const recoveryInput =
  "mt-1.5 h-12 w-full rounded-xl border border-gold/35 bg-surface px-3 text-base text-white focus:border-gold-light";
export const recoveryButton =
  "btn-crimson flex min-h-12 w-full items-center justify-center rounded-full px-4 text-sm font-semibold disabled:opacity-60";

const icons = {
  password: KeyRound,
  inbox: MailCheck,
  success: CircleCheck,
  invalid: Link2Off,
};

export function RecoveryPage({
  title,
  description,
  state = "password",
  children,
}: {
  title: string;
  description: string;
  state?: keyof typeof icons;
  children?: ReactNode;
}) {
  const Icon = icons[state];
  return (
    <main className="flex min-h-dvh flex-col bg-canvas px-6 py-5 text-fg">
      <a
        href="/login"
        className="inline-flex min-h-11 items-center gap-2 self-start text-sm text-muted hover:text-white"
      >
        <ArrowLeft className="size-4" /> Back to sign in
      </a>
      <div className="mx-auto my-auto w-full max-w-sm py-6">
        <div className="mb-9 flex items-center justify-center gap-3">
          <img
            src="/emblem-gloss.jpg"
            alt=""
            className="size-16 object-contain"
          />
          <span className="impact-title text-4xl sm:text-5xl">33 Secrets</span>
        </div>
        <div className="mb-6 text-center" role="status">
          <Icon aria-hidden className="mx-auto mb-4 size-9 text-gold-light" />
          <h1 className="text-2xl font-semibold">{title}</h1>
          <p className="mt-3 text-sm leading-6 text-muted">
            {authEnabled ? description : "Password recovery is unavailable."}
          </p>
        </div>
        {authEnabled && children}
      </div>
    </main>
  );
}
