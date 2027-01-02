import * as HttpStatusCodes from "stoker/http-status-codes";

import { createRouter } from "@/lib/create-app";
import { MPESA_ACK } from "@/lib/mpesa";

import * as handlers from "./hosting.handlers";
import * as routes from "./hosting.routes";

const router = createRouter()
  .openapi(routes.getOffer, handlers.getOffer)
  .openapi(routes.listMine, handlers.listMine)
  .openapi(routes.open, handlers.open)
  .openapi(routes.planCallback, handlers.planCallback, (result, c) => {
    // Never a 422 to Safaricom: see payments.index.ts.
    if (!result.success)
      return c.json(MPESA_ACK, HttpStatusCodes.OK);
  });

export default router;
