import nodemailer from "nodemailer";

export interface PlainEmail {
  to: string;
  subject: string;
  text: string;
}

/**
 * Transactional email from the platform itself (sign-in links, invitations, staff alerts), as
 * opposed to tenant email to leads (Resend). Local dev delivers to Mailpit.
 */
export function createSmtpSender(smtpUrl: string, from: string) {
  const transport = nodemailer.createTransport(smtpUrl);
  return async (email: PlainEmail) => {
    await transport.sendMail({ from, to: email.to, subject: email.subject, text: email.text });
  };
}
