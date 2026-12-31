import { beforeEach, describe, expect, it } from "vitest";

import { sentEmails } from "@/lib/email";
import { app, at, makeHost, nextEmail, nextPhone, resetDb, signIn, signUpWithEmail, testHost } from "@/test/helpers";

const OLD = "correct-horse-battery";
const NEW = "an-even-better-password";

function post(path: string, body: object, headers: object = {}) {
  return app.request(`/api/auth/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** Asks for a link from a host's site, and reads it out of the email. */
async function linkFor(email: string, origin = `http://${at(testHost).host}:9999`) {
  const res = await post("request-password-reset", { email }, { origin });
  expect(res.status).toBe(200);
  const mail = sentEmails.find(message => message.to === email);
  return new URL(mail!.body.match(/http\S+/)![0]);
}

describe("a forgotten password", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("can be replaced with the link that is emailed", async () => {
    const email = nextEmail();
    await signUpWithEmail(email, OLD);

    const link = await linkFor(email);
    const token = link.searchParams.get("token");
    expect((await post("reset-password", { newPassword: NEW, token })).status).toBe(200);

    expect((await post("sign-in/email", { email, password: OLD })).status).toBe(401);
    expect((await post("sign-in/email", { email, password: NEW })).status).toBe(200);
  });

  it("opens the page on the site it was asked from", async () => {
    const email = nextEmail();
    await signUpWithEmail(email, OLD);
    const other = await makeHost();

    const link = await linkFor(email, `http://${at(other).host}:9999`);

    expect(link.origin).toBe(`http://${other.subdomain}.localhost:9999`);
    expect(link.pathname).toBe("/reset-password");
  });

  it("never puts the link on somebody else's site", async () => {
    const email = nextEmail();
    await signUpWithEmail(email, OLD);

    // Better Auth refuses a strange origin itself when there is a cookie to
    // steal. Without one the request is let through, and this is what is left.
    await post("request-password-reset", { email }, { origin: "http://evil.example" });

    for (const mail of sentEmails)
      expect(mail.body).not.toContain("evil.example");
  });

  it("works once", async () => {
    const email = nextEmail();
    await signUpWithEmail(email, OLD);
    const token = (await linkFor(email)).searchParams.get("token");
    await post("reset-password", { newPassword: NEW, token });

    expect((await post("reset-password", { newPassword: "a-third-password", token })).status).toBe(400);
    expect((await post("sign-in/email", { email, password: NEW })).status).toBe(200);
  });

  it("works once for two people using it at the same moment", async () => {
    const email = nextEmail();
    await signUpWithEmail(email, OLD);
    const token = (await linkFor(email)).searchParams.get("token");
    const passwords = [NEW, "a-third-password"];

    const answers = await Promise.all(passwords.map(newPassword => post("reset-password", { newPassword, token })));

    expect(answers.map(res => res.status).sort()).toEqual([200, 400]);
    // And the password is the one that was told it had worked.
    const won = passwords[answers.findIndex(res => res.status === 200)];
    expect((await post("sign-in/email", { email, password: won })).status).toBe(200);
  });

  it("signs out whoever was using the old one", async () => {
    const email = nextEmail();
    const before = await signUpWithEmail(email, OLD);
    expect((await app.request("/bookings", { headers: before.headers })).status).toBe(200);

    const token = (await linkFor(email)).searchParams.get("token");
    await post("reset-password", { newPassword: NEW, token });

    expect((await app.request("/bookings", { headers: before.headers })).status).toBe(401);
  });

  it("answers the same for an address nobody has", async () => {
    const email = nextEmail();
    await signUpWithEmail(email, OLD);

    const known = await post("request-password-reset", { email });
    const unknown = await post("request-password-reset", { email: "nobody@example.test" });

    expect(unknown.status).toBe(known.status);
    expect(await unknown.json()).toEqual(await known.json());
    expect(sentEmails.map(mail => mail.to)).toEqual([email]);
  });

  it("writes nothing to the made-up address of somebody who signed up by phone", async () => {
    const person = await signIn(nextPhone());

    await post("request-password-reset", { email: `${person.phoneNumber}@phone.rentals.local` });

    expect(sentEmails).toEqual([]);
  });
});
