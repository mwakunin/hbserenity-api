import * as HttpStatusCodes from "stoker/http-status-codes";

import type { AppRouteHandler } from "@/lib/types";

import { billing } from "@/lib/billing";
import { hostsRunBy, MAX_HOSTS_PER_PERSON, openHost } from "@/lib/host-sites";
import { isAllowedCallbackIp, MPESA_ACK, parseCallback } from "@/lib/mpesa";
import { settleFromCallback } from "@/lib/subscriptions";

import type { GetOfferRoute, ListMineRoute, OpenRoute, PlanCallbackRoute } from "./hosting.routes";

export const getOffer: AppRouteHandler<GetOfferRoute> = c => c.json({
  monthlyPriceCents: billing?.monthlyPriceCents ?? null,
  trialDays: billing?.trialDays ?? null,
}, HttpStatusCodes.OK);

export const listMine: AppRouteHandler<ListMineRoute> = async (c) => {
  return c.json({ data: await hostsRunBy(c.var.user!.id) }, HttpStatusCodes.OK);
};

export const open: AppRouteHandler<OpenRoute> = async (c) => {
  const { name, subdomain } = c.req.valid("json");
  const opened = await openHost({ name, subdomain, status: "trial" }, c.var.user!.id);

  if (opened === "taken")
    return c.json({ message: "That address is already taken" }, HttpStatusCodes.CONFLICT);

  if (opened === "too_many") {
    return c.json(
      { message: `One person can open ${MAX_HOSTS_PER_PERSON} sites. Contact us if you need another.` },
      HttpStatusCodes.CONFLICT,
    );
  }

  return c.json({ id: opened.id, name, subdomain }, HttpStatusCodes.CREATED);
};

export const planCallback: AppRouteHandler<PlanCallbackRoute> = async (c) => {
  const log = c.var.logger;
  const ip = c.req.header("x-forwarded-for")?.split(",")[0].trim() ?? c.req.header("x-real-ip");
  const parsed = parseCallback(c.req.valid("json"));

  if (!isAllowedCallbackIp(ip))
    log.warn({ ip }, "M-Pesa callback from a non-allowlisted address; ignored");
  else if (!parsed)
    log.warn("M-Pesa callback could not be parsed; ignored");
  else
    await settleFromCallback(c.req.valid("param").token, parsed, log);

  // Anything but a 200 makes Safaricom send it again.
  return c.json(MPESA_ACK, HttpStatusCodes.OK);
};
