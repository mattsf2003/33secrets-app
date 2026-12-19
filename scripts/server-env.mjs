import { loadEnv } from "vite";

// Keep the dev server and the read-only database check on the same env files.
// Only the auth switch and Stripe publishable key use the public VITE_ prefix.
export function loadServerEnv(mode, envDir) {
  const keys = [
    "AI_GATEWAY_API_KEY", "AI_CHAT_MODEL", "AI_TTS_MODEL", "AI_STT_MODEL",
    "RESEND_API_KEY", "EMAIL_FROM",
    "SUPABASE_URL", "SUPABASE_SECRET_KEY", "SUPABASE_ADVISOR_BUCKET",
    "STRIPE_MODE", "STRIPE_SECRET_KEY", "VITE_STRIPE_PUBLISHABLE_KEY", "STRIPE_WEBHOOK_SECRET",
    "DATABASE_URL", "BETTER_AUTH_SECRET", "BETTER_AUTH_URL", "VITE_AUTH_ENABLED",
  ];
  const local = loadEnv(mode, envDir, keys);
  for (const key of keys) {
    if (local[key] !== undefined) process.env[key] ??= local[key];
  }
}
