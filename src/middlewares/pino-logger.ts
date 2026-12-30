import type { Context } from "hono";

import { pinoLogger as logger } from "hono-pino";
import pino from "pino";
import pretty from "pino-pretty";

import env from "@/env";

/**
 * The message on a request's log line.
 *
 * Fixed, never the error's own text. hono-pino's default is `c.error.message`
 * on a failed request, and a database error's message is Drizzle's
 * `Failed query: <sql> params: <values>`, so a crash on a write would put a
 * guest's phone number in the log. What went wrong is
 * logged once, without its parameters, by the error handler (lib/on-error.ts).
 */
export function requestLogMessage(c: Pick<Context, "error">): string {
  return c.error ? "Request failed" : "Request completed";
}

/** Safaricom's callbacks, whose last part is all that proves who is calling. */
const CALLBACK_PATH = /^(\/mpesa\/callback(?:\/plan)?)\/.+$/;

/** The request headers worth having in a log. */
const LOGGED_HEADERS = ["host", "origin", "user-agent", "content-type", "content-length", "x-forwarded-for"];

/**
 * What a request's log line says about it.
 *
 * hono-pino's default is the whole path and every header, and those hold
 * secrets: the session cookie, the token in Safaricom's callback path, and a
 * password-reset link in `referer`. Reading the log must not be enough to sign
 * in as somebody. So headers are listed here rather than left out one by one.
 */
export function requestLogFields(c: Pick<Context, "req">) {
  const headers = LOGGED_HEADERS.flatMap((name) => {
    const value = c.req.header(name);
    return value === undefined ? [] : [[name, value]];
  });

  return {
    req: {
      url: c.req.path.replace(CALLBACK_PATH, "$1/[token]"),
      method: c.req.method,
      headers: Object.fromEntries(headers),
    },
  };
}

export function pinoLogger() {
  return logger({
    pino: pino({
      level: env.LOG_LEVEL || "info",
    }, env.NODE_ENV === "production" ? undefined : pretty()),
    http: { onReqBindings: requestLogFields, onResMessage: requestLogMessage },
  });
}
