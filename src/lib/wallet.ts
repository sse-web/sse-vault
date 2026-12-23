/**
 * Digital wallet records.
 *
 * Backward compatibility: wallet records are vault items with
 * `entryType: "card"` (the existing payment-card type) plus a `walletKind`.
 * Items created before Phase 3 have no `walletKind` and are cards. Card
 * details keep living in `encryptedCardDetails`; bank / identity / other
 * details live in `encryptedWalletDetails` (an encrypted JSON string, same
 * AES-256-GCM scheme as every other secret).
 *
 * Data minimisation: only what is needed to *recognise and re-enter* a record.
 * No online-banking passwords (use a Login), no document scans or photos, no
 * PINs for bank cards, no card verification data other than the optional CVV
 * that already existed.
 */

export const WALLET_KINDS = ["card", "bank", "identity", "other"] as const;
export type WalletKind = (typeof WALLET_KINDS)[number];

export interface WalletFieldSpec {
  key: string;
  label: string;
  /** Sensitive fields are masked by default and only returned after re-authentication. */
  sensitive: boolean;
  maxLength: number;
  placeholder?: string;
  hint?: string;
  inputMode?: "text" | "numeric";
  options?: Array<{ value: string; label: string }>;
  /** Strict pattern for NEW input (card kind stays lenient for legacy data). */
  pattern?: RegExp;
  patternMessage?: string;
}

export interface WalletKindSpec {
  kind: WalletKind;
  label: string;
  description: string;
  icon: "card" | "bank" | "id" | "other";
  fields: WalletFieldSpec[];
  /** Field keys that must be non-empty. */
  required: string[];
}

const REF = /^[A-Za-z0-9 .\-/]{1,64}$/;

export const DOCUMENT_TYPES = [
  { value: "passport", label: "Passport" },
  { value: "national_id", label: "National ID card" },
  { value: "driver_license", label: "Driver's licence" },
  { value: "residence_permit", label: "Residence permit" },
  { value: "tax_id", label: "Tax ID" },
  { value: "other", label: "Other document" },
];

export const WALLET_SPECS: Record<WalletKind, WalletKindSpec> = {
  card: {
    kind: "card",
    label: "Payment card",
    description: "Credit, debit or prepaid card.",
    icon: "card",
    required: ["cardNumber"],
    fields: [
      { key: "cardholderName", label: "Cardholder name", sensitive: false, maxLength: 120 },
      { key: "cardNumber", label: "Card number", sensitive: true, maxLength: 40, inputMode: "numeric", placeholder: "1234 5678 9012 3456" },
      { key: "expiry", label: "Expiry", sensitive: true, maxLength: 20, placeholder: "MM/YY" },
      { key: "cvv", label: "Security code (CVV)", sensitive: true, maxLength: 12, inputMode: "numeric", hint: "Optional. Many banks advise not storing it anywhere." },
      { key: "billingZip", label: "Billing ZIP / postcode", sensitive: false, maxLength: 24 },
    ],
  },
  bank: {
    kind: "bank",
    label: "Bank account",
    description: "Account details for receiving payments or setting up transfers.",
    icon: "bank",
    required: ["bankName"],
    fields: [
      { key: "bankName", label: "Bank name", sensitive: false, maxLength: 120 },
      { key: "accountHolder", label: "Account holder", sensitive: false, maxLength: 120 },
      { key: "accountNumber", label: "Account number", sensitive: true, maxLength: 64, pattern: REF, patternMessage: "Account number can only contain letters, digits, spaces, dots, dashes and slashes." },
      { key: "routingCode", label: "Routing / sort / IFSC code", sensitive: true, maxLength: 32, pattern: REF, patternMessage: "Routing code has invalid characters." },
      { key: "iban", label: "IBAN", sensitive: true, maxLength: 42, pattern: /^[A-Za-z0-9 ]{5,42}$/, patternMessage: "IBAN can only contain letters, digits and spaces." },
      { key: "swiftBic", label: "SWIFT / BIC", sensitive: false, maxLength: 11, pattern: /^[A-Za-z0-9]{8}([A-Za-z0-9]{3})?$/, patternMessage: "SWIFT/BIC must be 8 or 11 letters/digits." },
    ],
  },
  identity: {
    kind: "identity",
    label: "Identity document",
    description: "A reference to a document (number and dates only, never a scan).",
    icon: "id",
    required: ["documentType"],
    fields: [
      { key: "documentType", label: "Document type", sensitive: false, maxLength: 32, options: DOCUMENT_TYPES },
      { key: "fullName", label: "Name on document", sensitive: false, maxLength: 120 },
      { key: "documentNumber", label: "Document number", sensitive: true, maxLength: 64, pattern: REF, patternMessage: "Document number has invalid characters." },
      { key: "issuingCountry", label: "Issuing country", sensitive: false, maxLength: 60 },
      { key: "expiryDate", label: "Expiry date", sensitive: false, maxLength: 20, placeholder: "YYYY-MM-DD" },
    ],
  },
  other: {
    kind: "other",
    label: "Other record",
    description: "Membership, insurance policy, gift card, licence key reference...",
    icon: "other",
    required: ["provider"],
    fields: [
      { key: "provider", label: "Provider / name", sensitive: false, maxLength: 120 },
      { key: "referenceNumber", label: "Reference / policy / member number", sensitive: true, maxLength: 64, pattern: REF, patternMessage: "Reference has invalid characters." },
      { key: "expiry", label: "Valid until", sensitive: false, maxLength: 20 },
      { key: "secret", label: "Secret code (optional)", sensitive: true, maxLength: 64 },
    ],
  },
};

export function isWalletKind(v: unknown): v is WalletKind {
  return typeof v === "string" && (WALLET_KINDS as readonly string[]).includes(v);
}

/** Keys of the sensitive fields for a kind. */
export function sensitiveKeys(kind: WalletKind): string[] {
  return WALLET_SPECS[kind].fields.filter((f) => f.sensitive).map((f) => f.key);
}

export type WalletDetails = Record<string, string>;

export type ValidateResult =
  | { ok: true; details: WalletDetails }
  | { ok: false; error: string };

/**
 * Validate NEW wallet input. Unknown keys are rejected (so nothing "extra" can
 * be smuggled into encrypted storage), values must be strings, lengths and
 * patterns are enforced, empty values are dropped.
 */
export function validateWalletDetails(
  kind: WalletKind,
  input: unknown,
  opts: { lenient?: boolean } = {}
): ValidateResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Wallet details are required." };
  }
  const spec = WALLET_SPECS[kind];
  const known = new Map(spec.fields.map((f) => [f.key, f]));
  const out: WalletDetails = {};
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    const f = known.get(key);
    if (!f) return { ok: false, error: `Unknown field "${key.slice(0, 30)}" for ${spec.label.toLowerCase()}.` };
    if (raw === null || raw === undefined) continue;
    if (typeof raw !== "string") return { ok: false, error: `${f.label} must be text.` };
    // eslint-disable-next-line no-control-regex
    const value = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!value) continue;
    if (value.length > f.maxLength) return { ok: false, error: `${f.label} is too long (max ${f.maxLength}).` };
    if (f.options && !f.options.some((o) => o.value === value)) return { ok: false, error: `${f.label} is not a valid choice.` };
    if (!opts.lenient && f.pattern && !f.pattern.test(value)) return { ok: false, error: f.patternMessage || `${f.label} is invalid.` };
    out[key] = value;
  }
  // Lenient mode (restoring a backup / legacy cards): keep unusual-but-existing
  // data instead of rejecting a whole backup over a formatting rule that did not
  // exist when the record was saved. Keys and lengths are still enforced.
  for (const req of opts.lenient ? [] : spec.required) {
    if (!out[req]) {
      const label = known.get(req)?.label ?? req;
      return { ok: false, error: `${label} is required.` };
    }
  }
  if (!opts.lenient && kind === "card" && out.cardNumber) {
    const digits = out.cardNumber.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 19 || /[^0-9 -]/.test(out.cardNumber)) {
      return { ok: false, error: "Card number must be 8-19 digits." };
    }
  }
  return { ok: true, details: out };
}

/* ---------------------------- masking & summary ---------------------------- */

export function maskKeepLast(value: string, keep = 4): string {
  const compact = value.replace(/\s+/g, "");
  if (!compact) return "";
  const tail = compact.slice(-keep);
  return `\u2022\u2022\u2022\u2022 ${tail}`;
}

export function last4(value: string | undefined): string | null {
  if (!value) return null;
  const compact = value.replace(/[\s-]+/g, "");
  return compact.length >= 4 ? compact.slice(-4) : null;
}

export function detectCardBrand(number: string): string | null {
  const d = number.replace(/\D/g, "");
  if (/^4/.test(d)) return "Visa";
  if (/^(5[1-5]|2(2[2-9]|[3-6]\d|7[01]|720))/.test(d)) return "Mastercard";
  if (/^3[47]/.test(d)) return "American Express";
  if (/^(6011|65|64[4-9])/.test(d)) return "Discover";
  if (/^(60|65|81|82|508)/.test(d)) return "RuPay";
  if (/^35(2[89]|[3-8])/.test(d)) return "JCB";
  return null;
}

export interface WalletSummary {
  kind: WalletKind;
  /** Safe-to-display headline, e.g. "Visa ending 4242". */
  title: string;
  subtitle: string;
  last4: string | null;
}

/**
 * What a list may show WITHOUT re-authentication: no full numbers, no CVV, no
 * expiry, no holder names. Only recognisable, low-value hints.
 */
export function buildWalletSummary(kind: WalletKind, d: WalletDetails): WalletSummary {
  switch (kind) {
    case "card": {
      const l4 = last4(d.cardNumber);
      const brand = d.cardNumber ? detectCardBrand(d.cardNumber) : null;
      return {
        kind,
        title: l4 ? `${brand ?? "Card"} ending ${l4}` : brand ?? "Payment card",
        subtitle: "Expiry and security code hidden",
        last4: l4,
      };
    }
    case "bank": {
      const l4 = last4(d.accountNumber) ?? last4(d.iban);
      return {
        kind,
        title: d.bankName || "Bank account",
        subtitle: l4 ? `Account ending ${l4}` : "Details hidden",
        last4: l4,
      };
    }
    case "identity": {
      const type = DOCUMENT_TYPES.find((t) => t.value === d.documentType)?.label ?? "Identity document";
      const l4 = last4(d.documentNumber);
      return {
        kind,
        title: type,
        subtitle: [d.issuingCountry, l4 ? `ending ${l4}` : null].filter(Boolean).join(" · ") || "Details hidden",
        last4: l4,
      };
    }
    default: {
      const l4 = last4(d.referenceNumber);
      return {
        kind: "other",
        title: d.provider || "Wallet record",
        subtitle: l4 ? `Reference ending ${l4}` : "Details hidden",
        last4: l4,
      };
    }
  }
}

/** Convert legacy card details to the generic details map (and back). */
export function cardDetailsToMap(c: {
  cardholderName?: string;
  cardNumber?: string;
  expiry?: string;
  cvv?: string;
  billingZip?: string;
}): WalletDetails {
  const out: WalletDetails = {};
  for (const k of ["cardholderName", "cardNumber", "expiry", "cvv", "billingZip"] as const) {
    if (c[k]) out[k] = String(c[k]);
  }
  return out;
}

export function mapToCardDetails(d: WalletDetails) {
  return {
    cardholderName: d.cardholderName ?? "",
    cardNumber: d.cardNumber ?? "",
    expiry: d.expiry ?? "",
    cvv: d.cvv ?? "",
    billingZip: d.billingZip ?? "",
  };
}
