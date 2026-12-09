import type { AuthEmail } from "@repo/auth/server";
import nodemailer from "nodemailer";

/** Transactional email for auth (sign-in links, invitations). Local dev delivers to Mailpit. */
export function createSmtpSender(smtpUrl: string, from: string) {
  const transport = nodemailer.createTransport(smtpUrl);
  return async (email: AuthEmail) => {
    await transport.sendMail({ from, to: email.to, subject: email.subject, text: email.text });
  };
}
