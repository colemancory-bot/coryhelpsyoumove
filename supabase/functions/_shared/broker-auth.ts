// Caller check for the server that holds BROKER_MLS_KEY (AFK Broker, or
// broker-mls on its behalf). Used by broker-mls and mls-documents.
// No Deno here: the tests load this under Node.

import { safeEqual } from "./cron-auth.ts";

export const BROKER_KEY_HEADER = "x-broker-key";
const MIN_KEY_LENGTH = 32;

/** null when the caller may pass. An unset or short server key lets nobody in. */
export function brokerKeyProblem(req: Request, key: string): "not_configured" | "unauthorized" | null {
  const secret = key.trim();
  if (secret.length < MIN_KEY_LENGTH) return "not_configured";
  return safeEqual(req.headers.get(BROKER_KEY_HEADER) || "", secret) ? null : "unauthorized";
}
