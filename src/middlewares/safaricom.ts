import { createMiddleware } from "hono/factory";
import * as HttpStatusCodes from "stoker/http-status-codes";

import type { AppBindings } from "@/lib/types";

import { callerIp } from "@/lib/client-ip";
import { isAllowedCallbackIp, MPESA_ACK } from "@/lib/mpesa";

/**
 * In front of both addresses Safaricom posts results to: drops what did not come
 * from an address we were told to expect, and what is not JSON.
 *
 * Both are answered 200 like everything else, because Safaricom sends again
 * whatever is not. A body that cannot be parsed has to be caught here: the
 * route's own validation answers 400 before its hook is asked.
 */
export const fromSafaricom = createMiddleware<AppBindings>(async (c, next) => {
  const ip = callerIp(c);

  if (!isAllowedCallbackIp(ip)) {
    c.var.logger.warn({ ip }, "M-Pesa callback from a non-allowlisted address; ignored");
    return c.json(MPESA_ACK, HttpStatusCodes.OK);
  }

  try {
    // Kept by Hono, so the validation after this does not read it again.
    await c.req.json();
  }
  catch {
    c.var.logger.warn("M-Pesa callback that is not JSON; ignored");
    return c.json(MPESA_ACK, HttpStatusCodes.OK);
  }

  await next();
});
