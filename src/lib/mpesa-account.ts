import { eq } from "drizzle-orm";

import type { AppDb } from "@/db";

import { hosts } from "@/db/schema";
import env from "@/env";

import type { MpesaAccount, MpesaCredentials } from "./mpesa";

import { decryptSecret, encryptSecret } from "./crypto";

/**
 * A host's own M-Pesa account, as stored on their row.
 *
 * The three keys are one JSON object encrypted together, so a stored value
 * either decrypts to a whole set or to nothing.
 */

export function sealCredentials({ consumerKey, consumerSecret, passkey }: MpesaCredentials): string {
  return encryptSecret(JSON.stringify({ consumerKey, consumerSecret, passkey }));
}

function openCredentials(stored: string): MpesaCredentials {
  return JSON.parse(decryptSecret(stored)) as MpesaCredentials;
}

/**
 * Where Safaricom sends this host's results, or null when the server has not
 * been given a public address (local development).
 */
export function callbackUrlFor(token: string): string | null {
  if (!env.MPESA_CALLBACK_BASE_URL)
    return null;

  return new URL(`/mpesa/callback/${token}`, env.MPESA_CALLBACK_BASE_URL).toString();
}

/**
 * The account to charge guests of this host on, or null if there isn't one yet.
 *
 * Null is an ordinary answer, not an error: a host may show their homes before
 * their keys arrive from Safaricom. Callers check it before recording anything.
 *
 * With `hold`, the account cannot change until this transaction ends. That is for
 * recording a payment, whose result only the account it was made on can confirm.
 */
export async function loadMpesaAccount(
  tx: AppDb,
  hostId: string,
  { hold = false } = {},
): Promise<MpesaAccount | null> {
  const query = tx
    .select({
      shortcode: hosts.mpesaShortcode,
      till: hosts.mpesaTill,
      credentials: hosts.mpesaCredentials,
      token: hosts.mpesaCallbackToken,
    })
    .from(hosts)
    .where(eq(hosts.id, hostId));

  // Shared, so that guests paying at the same time do not wait for each other.
  const [row] = await (hold ? query.for("share") : query);

  if (!row?.shortcode || !row.credentials || !row.token)
    return null;

  const callbackUrl = callbackUrlFor(row.token);
  if (!callbackUrl)
    return null;

  return {
    ...openCredentials(row.credentials),
    shortcode: row.shortcode,
    till: row.till,
    callbackUrl,
  };
}
