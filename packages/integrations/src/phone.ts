import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";

/** Normalize to E.164 ("+15125550100"), or null if it isn't a valid number. Strips "whatsapp:". */
export function normalizePhone(
  raw: string | null | undefined,
  defaultCountry: CountryCode = "US",
): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^whatsapp:/i, "");
  const parsed = parsePhoneNumberFromString(cleaned, defaultCountry);
  return parsed?.isValid() ? parsed.number : null;
}

/** "Jane <jane@acme.com>" -> "jane@acme.com" (lowercased). Null if no address. */
export function normalizeEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = raw.match(/<([^>]+)>/);
  const addr = (m ? m[1]! : raw).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr) ? addr : null;
}
