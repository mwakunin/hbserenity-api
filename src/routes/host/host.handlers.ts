import { and, desc, eq, gt, isNotNull } from "drizzle-orm";
import * as HttpStatusCodes from "stoker/http-status-codes";

import type { StartRefusal } from "@/lib/subscriptions";
import type { HostRouteHandler, TenantRouteHandler } from "@/lib/types";

import { hosts, payments, subscriptionPayments } from "@/db/schema";
import env from "@/env";
import { billing, lastBookingDay, paysByMpesa, planState, takesBookings } from "@/lib/billing";
import { generateCallbackToken } from "@/lib/crypto";
import { fieldError } from "@/lib/field-error";
import { requireStillAdmin } from "@/lib/host-admins";
import { MAX_ADDRESSES_PER_HOST, moveHost } from "@/lib/host-sites";
import { deleteFile, getFile, imagekitEnabled, isInLogoFolder, isOwnCdnUrl, LOGO_FOLDER, uploadAuth } from "@/lib/imagekit";
import { getAccessToken, MpesaError } from "@/lib/mpesa";
import { sealCredentials } from "@/lib/mpesa-account";
import { normalizeKenyanPhone } from "@/lib/phone";
import { reconcilePayments } from "@/lib/reconciliation";
import { startSubscriptionPayment } from "@/lib/subscriptions";

import type {
  CreateLogoUploadRoute,
  GetMpesaRoute,
  GetOneRoute,
  GetPlanRoute,
  MoveSiteRoute,
  MyMembershipRoute,
  PatchRoute,
  PayPlanRoute,
  RemoveLogoRoute,
  SaveLogoRoute,
  SaveMpesaRoute,
} from "./host.routes";

/** Named, so a column added to `hosts` is not public the day it lands. */
const PUBLIC_COLUMNS = {
  name: hosts.name,
  subdomain: hosts.subdomain,
  phone: hosts.phone,
  email: hosts.email,
  logoUrl: hosts.logoUrl,
  brandColour: hosts.brandColour,
  // Read to answer whether guests can book, and not themselves returned.
  plan: {
    shortcode: hosts.mpesaShortcode,
    status: hosts.status,
    paidUntil: hosts.paidUntil,
  },
};

function publicHost<T extends { plan: Parameters<typeof takesBookings>[0] }>({ plan, ...host }: T) {
  return { ...host, takesBookings: takesBookings(plan) };
}

export const getOne: TenantRouteHandler<GetOneRoute> = async (c) => {
  const { db, host } = c.var;
  const [row] = await db.select(PUBLIC_COLUMNS).from(hosts).where(eq(hosts.id, host.id));

  return c.json(publicHost(row), HttpStatusCodes.OK);
};

export const patch: TenantRouteHandler<PatchRoute> = async (c) => {
  const { db, host } = c.var;

  await requireStillAdmin(db, host.id, c.var.user!.id);

  const [row] = await db.update(hosts)
    .set(c.req.valid("json"))
    .where(eq(hosts.id, host.id))
    .returning(PUBLIC_COLUMNS);

  return c.json(publicHost(row), HttpStatusCodes.OK);
};

export const myMembership: TenantRouteHandler<MyMembershipRoute> = async (c) => {
  return c.json({ roles: c.var.membership.roles }, HttpStatusCodes.OK);
};

function mpesaSettings({ shortcode, till }: { shortcode: string | null; till: string | null }) {
  return {
    shortcode,
    till,
    isConfigured: shortcode !== null,
    environment: env.MPESA_ENV,
  };
}

export const getMpesa: TenantRouteHandler<GetMpesaRoute> = async (c) => {
  const { db, host } = c.var;
  const [row] = await db.select({ shortcode: hosts.mpesaShortcode, till: hosts.mpesaTill })
    .from(hosts)
    .where(eq(hosts.id, host.id));

  return c.json(mpesaSettings(row), HttpStatusCodes.OK);
};

/** A prompt lasts about a minute. This leaves room for its result to arrive. */
const PAYMENT_UNDER_WAY_MS = 5 * 60 * 1000;

/** How long a host waits for their open payments before new keys are saved. */
export const SETTLE_WAIT_MS = 10 * 1000;

export const saveMpesa: HostRouteHandler<SaveMpesaRoute> = async (c) => {
  const { asHost, host } = c.var;
  const { shortcode, till = null, ...credentials } = c.req.valid("json");

  // Tried before they are saved. A mistyped key would otherwise be found by the
  // first guest who tries to pay.
  try {
    await getAccessToken(credentials);
  }
  catch (err) {
    const refused = err instanceof MpesaError
      && err.status !== undefined && err.status >= 400 && err.status < 500;

    if (refused) {
      return c.json(
        fieldError("consumerKey", "Safaricom did not accept this key and secret"),
        HttpStatusCodes.UNPROCESSABLE_ENTITY,
      );
    }

    // Not logged with the request body: it holds the keys.
    c.var.logger.error({ err, hostId: host.id }, "Could not try M-Pesa keys with Safaricom");

    return c.json(
      { message: "Safaricom could not be reached to check these keys, so nothing was saved. Please try again." },
      HttpStatusCodes.BAD_GATEWAY,
    );
  }

  // Payments still open are settled first, while the keys they were made with are
  // here: Safaricom does not answer for them on another number. Whatever it
  // cannot say now is left on the attention list, because a host has to be able
  // to replace keys that have stopped working.
  //
  // Nor do they wait long for it. Each question can take Safaricom half a
  // minute, and the rest can be asked after the change, because the sweep keeps
  // the account it began with.
  const settling = reconcilePayments({ host, asHost }, c.var.logger).catch(err =>
    c.var.logger.error({ err, hostId: host.id }, "Could not settle open payments before the keys changed"));

  await Promise.race([
    settling,
    new Promise(resolve => setTimeout(resolve, SETTLE_WAIT_MS)),
  ]);

  const saved = await asHost(async (tx) => {
    await requireStillAdmin(tx, host.id, c.var.user!.id);

    const [current] = await tx.select({ token: hosts.mpesaCallbackToken })
      .from(hosts)
      .where(eq(hosts.id, host.id));

    // A payment too recent to have been settled above. `initiate` holds this row
    // while it records one, so none can slip in between.
    const [underWay] = await tx.select({ id: payments.id })
      .from(payments)
      .where(and(
        eq(payments.status, "pending"),
        isNotNull(payments.pushDispatchedAt),
        gt(payments.createdAt, new Date(Date.now() - PAYMENT_UNDER_WAY_MS)),
      ))
      .limit(1);

    if (underWay)
      return false;

    await tx.update(hosts)
      .set({
        mpesaShortcode: shortcode,
        mpesaTill: till,
        mpesaCredentials: sealCredentials(credentials),
        // Made once and kept: results of payments already sent go to it.
        mpesaCallbackToken: current.token ?? generateCallbackToken(),
      })
      .where(eq(hosts.id, host.id));

    return true;
  });

  if (!saved) {
    return c.json(
      { message: "A guest is paying right now. Please try again in a few minutes." },
      HttpStatusCodes.CONFLICT,
    );
  }

  return c.json(mpesaSettings({ shortcode, till }), HttpStatusCodes.OK);
};

const NO_CDN = { message: "Image uploads are not configured on this server" } as const;

export const createLogoUpload: TenantRouteHandler<CreateLogoUploadRoute> = async (c) => {
  if (!imagekitEnabled)
    return c.json(NO_CDN, HttpStatusCodes.CONFLICT);

  return c.json(
    uploadAuth({ hostId: c.var.host.id, folder: LOGO_FOLDER, fileName: c.req.valid("json").fileName }),
    HttpStatusCodes.OK,
  );
};

/**
 * Sets or clears the logo, then deletes the file it replaces.
 *
 * Two saves may cross, because each is of a file uploaded for it. Only sending a
 * former logo's id again, just as it is deleted, would leave one that is gone:
 * the console never does that, and uploading another puts it right.
 */
async function replaceLogo(
  c: Pick<Parameters<HostRouteHandler<SaveLogoRoute>>[0], "var">,
  logo: { logoUrl: string; logoFileId: string } | { logoUrl: null; logoFileId: null },
) {
  const { asHost, host, logger } = c.var;

  const { saved, former } = await asHost(async (tx) => {
    await requireStillAdmin(tx, host.id, c.var.user!.id);

    const [current] = await tx.select({ fileId: hosts.logoFileId })
      .from(hosts)
      .where(eq(hosts.id, host.id));
    const [saved] = await tx.update(hosts).set(logo).where(eq(hosts.id, host.id)).returning(PUBLIC_COLUMNS);

    return { saved, former: current.fileId };
  });

  if (former && former !== logo.logoFileId) {
    // The new logo is in use already, so a file left behind is only untidy.
    await deleteFile(former).catch(err =>
      logger.error({ err, fileId: former }, "ImageKit would not delete a former logo"));
  }

  return publicHost(saved);
}

export const saveLogo: HostRouteHandler<SaveLogoRoute> = async (c) => {
  const { fileId } = c.req.valid("json");

  if (!imagekitEnabled)
    return c.json(NO_CDN, HttpStatusCodes.CONFLICT);

  let file;
  try {
    file = await getFile(fileId);
  }
  catch (err) {
    c.var.logger.error({ err, fileId }, "Could not ask ImageKit about an uploaded logo");
    return c.json(
      { message: "ImageKit could not be reached to check the upload. Please try again." },
      HttpStatusCodes.BAD_GATEWAY,
    );
  }

  // Every host's files are in one ImageKit account, and replacing a logo
  // deletes the old one. So only this host's own logos are accepted, and
  // another's is answered for like one that does not exist.
  if (!file || !isInLogoFolder(file, c.var.host.id) || !isOwnCdnUrl(file.url)) {
    return c.json(
      fieldError("fileId", "ImageKit has no logo with that fileId"),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  return c.json(await replaceLogo(c, { logoUrl: file.url, logoFileId: fileId }), HttpStatusCodes.OK);
};

export const removeLogo: HostRouteHandler<RemoveLogoRoute> = async (c) => {
  return c.json(await replaceLogo(c, { logoUrl: null, logoFileId: null }), HttpStatusCodes.OK);
};

export const moveSite: HostRouteHandler<MoveSiteRoute> = async (c) => {
  const { subdomain } = c.req.valid("json");
  const outcome = await moveHost(c.var.host.id, subdomain, c.var.user!.id);

  if (outcome === "moved")
    return c.json({ subdomain }, HttpStatusCodes.OK);

  return c.json(
    {
      message: outcome === "too_many"
        ? `A site can have ${MAX_ADDRESSES_PER_HOST} addresses over time, and yours has had them all. You can go back to one of those.`
        : "That address is already taken",
    },
    HttpStatusCodes.CONFLICT,
  );
};

export const getPlan: TenantRouteHandler<GetPlanRoute> = async (c) => {
  const { db, host } = c.var;

  const [plan] = await db.select({ status: hosts.status, paidUntil: hosts.paidUntil })
    .from(hosts)
    .where(eq(hosts.id, host.id));

  const latest = await db.select({
    id: subscriptionPayments.id,
    months: subscriptionPayments.months,
    amountCents: subscriptionPayments.amountCents,
    status: subscriptionPayments.status,
    resultDesc: subscriptionPayments.resultDesc,
    mpesaReceiptNumber: subscriptionPayments.mpesaReceiptNumber,
    createdAt: subscriptionPayments.createdAt,
  })
    .from(subscriptionPayments)
    .orderBy(desc(subscriptionPayments.createdAt))
    .limit(12);

  const state = planState(plan);
  const paidUntil = state === "free" ? null : plan.paidUntil;

  return c.json({
    state,
    paidUntil,
    lastBookingDay: paidUntil && lastBookingDay(paidUntil),
    monthlyPriceCents: billing?.monthlyPriceCents ?? null,
    paysByMpesa,
    payments: latest,
  }, HttpStatusCodes.OK);
};

const PLAN_REFUSALS: Record<Exclude<StartRefusal, "mpesa_unreachable">, string> = {
  not_charged: "There is nothing to pay for this site.",
  no_account: "Paying here is not set up yet. Please contact us to pay.",
  prompt_live: "A payment request was already sent. Check your phone, or wait a few minutes before trying again.",
  already_paid: "Your last payment has just been confirmed, so there was no need for another.",
};

export const payPlan: HostRouteHandler<PayPlanRoute> = async (c) => {
  const { months, ...given } = c.req.valid("json");
  const phoneNumber = normalizeKenyanPhone(given.phoneNumber);

  if (!phoneNumber) {
    return c.json(
      fieldError("phoneNumber", "Enter a Kenyan M-Pesa number, like 0712 345 678"),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  const started = await startSubscriptionPayment(
    { hostId: c.var.host.id, phoneNumber, months },
    c.var.logger,
  );

  if (started === "mpesa_unreachable") {
    return c.json(
      { message: "Could not reach M-Pesa. If no request arrives on your phone, try again in a few minutes." },
      HttpStatusCodes.BAD_GATEWAY,
    );
  }

  if (typeof started === "string")
    return c.json({ message: PLAN_REFUSALS[started] }, HttpStatusCodes.CONFLICT);

  return c.json(started, HttpStatusCodes.ACCEPTED);
};
