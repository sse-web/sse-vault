import { getAccountsBaseUrl, getAppBaseUrl } from "./auth";

export interface SseEmailTemplatePayload {
  heading: string;
  message: string;
  code?: string;
  actionLabel?: string;
  actionUrl?: string;
  footer?: string;
  accentColor?: string;
}

export interface SseEmailSendResult {
  ok: boolean;
  provider?: string;
  from?: string;
  id?: string | null;
  error?: string;
  hint?: string | null;
}

function getEmailApiUrl(): string {
  const custom = (process.env.SSE_EMAIL_API_URL || "").trim().replace(/\/+$/, "");
  if (custom) return custom;
  return `${getAccountsBaseUrl()}/api/email`;
}

function getEmailClientId(): string {
  return (process.env.SSE_EMAIL_CLIENT_ID || "").trim();
}

function getEmailClientSecret(): string {
  return (process.env.SSE_EMAIL_CLIENT_SECRET || "").trim();
}

export function isSseEmailConfigured(): boolean {
  return Boolean(getEmailClientId() && getEmailClientSecret());
}

export function maskEmailAddress(email: string): string {
  const trimmed = (email || "").trim();
  const atIdx = trimmed.indexOf("@");
  if (atIdx <= 1) return trimmed;
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  const shown = local.slice(0, Math.min(2, local.length));
  return `${shown}${"*".repeat(Math.max(2, local.length - shown.length))}@${domain}`;
}

export async function sendVaultEmail(params: {
  to: string;
  subject: string;
  tag: string;
  template: SseEmailTemplatePayload;
}): Promise<SseEmailSendResult> {
  const clientId = getEmailClientId();
  const clientSecret = getEmailClientSecret();
  if (!clientId || !clientSecret) {
    return {
      ok: false,
      error:
        "SSE Vault email service is not configured yet. Add SSE_EMAIL_CLIENT_ID and SSE_EMAIL_CLIENT_SECRET in Vercel.",
    };
  }

  const recipient = (params.to || "").trim();
  if (!recipient || !recipient.includes("@") || recipient.endsWith(".local")) {
    return {
      ok: false,
      error: "No valid email address is linked to this SSE Account.",
    };
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    const res = await fetch(getEmailApiUrl(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-client-id": clientId,
        "x-client-secret": clientSecret,
      },
      body: JSON.stringify({
        to: recipient,
        subject: params.subject,
        tag: params.tag,
        template: {
          accentColor: "#f59e0b",
          footer:
            "Sent securely by SSE Vault. Never share reset links or codes with anyone.",
          ...params.template,
        },
      }),
      cache: "no-store",
      signal: controller.signal,
    });
    clearTimeout(timer);

    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      provider?: string;
      from?: string;
      id?: string | null;
      error?: string;
      hint?: string | null;
    };

    if (!res.ok || !data.ok) {
      return {
        ok: false,
        error: data.error || `Email API failed (HTTP ${res.status}).`,
        hint: data.hint || null,
      };
    }

    return {
      ok: true,
      provider: data.provider,
      from: data.from,
      id: data.id || null,
    };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : "Network error while contacting SSE Accounts Email API.",
    };
  }
}

export async function sendPinResetEmail(params: {
  to: string;
  name?: string;
  code: string;
  token: string;
  expiresMinutes: number;
}): Promise<SseEmailSendResult> {
  const resetUrl = `${getAppBaseUrl()}/reset-pin?token=${encodeURIComponent(
    params.token
  )}`;
  const spacedCode = `${params.code.slice(0, 3)} ${params.code.slice(3)}`;

  return sendVaultEmail({
    to: params.to,
    subject: `${params.code} — Reset your SSE Vault 6-Digit PIN`,
    tag: "pin-reset",
    template: {
      heading: "Reset Your SSE Vault PIN",
      message: `Hi ${params.name || "there"},\n\nWe received a request to reset your 6-digit SSE Vault PIN. Enter the verification code below inside the SSE Vault app or website, OR click the button below to open the reset page directly.\n\nThis code and link expire in ${params.expiresMinutes} minutes and can only be used once. If you did not request this, you can safely ignore this email — your PIN has not changed.`,
      code: spacedCode,
      actionLabel: "Reset Vault PIN Now",
      actionUrl: resetUrl,
      accentColor: "#f59e0b",
    },
  });
}

export async function sendWrongPinAlertEmail(params: {
  to: string;
  name?: string;
  attempts: number;
  clientLabel: string;
  reason?: string;
}): Promise<void> {
  if (!isSseEmailConfigured()) return;
  const settingsUrl = `${getAppBaseUrl()}/vault/settings`;
  const stamp = new Date().toUTCString();
  await sendVaultEmail({
    to: params.to,
    subject: "Security Alert: Multiple Wrong PIN Attempts on SSE Vault",
    tag: "wrong-pin-alert",
    template: {
      heading: "Vault Temporarily Locked After Wrong PIN Attempts",
      message: `Hi ${params.name || "there"},\n\n${params.reason || `There were ${params.attempts} consecutive incorrect PIN attempts on your SSE Vault.`}\n\nClient: ${params.clientLabel}\nTime: ${stamp}\n\nYour vault has been automatically locked for 2 minutes to protect your passwords. If this wasn't you, open SSE Vault Settings to review Recent Security Activity and update your 6-digit PIN.`,
      actionLabel: "Review Vault Security",
      actionUrl: settingsUrl,
      accentColor: "#ef4444",
    },
  }).catch(() => {});
}

export async function sendPinChangedEmail(params: {
  to: string;
  name?: string;
  methodLabel: string;
  clientLabel: string;
}): Promise<void> {
  if (!isSseEmailConfigured()) return;
  const settingsUrl = `${getAppBaseUrl()}/vault/settings`;
  const stamp = new Date().toUTCString();
  await sendVaultEmail({
    to: params.to,
    subject: "Your SSE Vault 6-Digit PIN Was Updated",
    tag: "pin-changed",
    template: {
      heading: "Vault PIN Changed Successfully",
      message: `Hi ${params.name || "there"},\n\nYour 6-digit SSE Vault PIN was updated (${params.methodLabel}).\n\nClient: ${params.clientLabel}\nTime: ${stamp}\n\nAll previous unlock sessions were invalidated automatically. If you did not make this change, sign in to SSE Accounts immediately and reset your Vault PIN.`,
      actionLabel: "Open SSE Vault Settings",
      actionUrl: settingsUrl,
      accentColor: "#10b981",
    },
  }).catch(() => {});
}

export async function sendVaultExportAlertEmail(params: {
  to: string;
  name?: string;
  format: string;
  count: number;
  clientLabel: string;
}): Promise<void> {
  if (!isSseEmailConfigured()) return;
  const settingsUrl = `${getAppBaseUrl()}/vault/settings`;
  const stamp = new Date().toUTCString();
  await sendVaultEmail({
    to: params.to,
    subject: `Security Notice: SSE Vault ${params.format.toUpperCase()} Backup Exported`,
    tag: "vault-export",
    template: {
      heading: "Vault Backup Exported",
      message: `Hi ${params.name || "there"},\n\nA ${params.format.toUpperCase()} export containing ${params.count} vault item(s) was just downloaded from your SSE Vault.\n\nClient: ${params.clientLabel}\nTime: ${stamp}\n\nIf you initiated this backup, store the file safely. If you did not export your vault, lock your vault and rotate your PIN right away.`,
      actionLabel: "Check Security Activity",
      actionUrl: settingsUrl,
      accentColor: "#f59e0b",
    },
  }).catch(() => {});
}

export async function sendVaultTestEmail(params: {
  to: string;
  name?: string;
}): Promise<SseEmailSendResult> {
  const settingsUrl = `${getAppBaseUrl()}/vault/settings`;
  return sendVaultEmail({
    to: params.to,
    subject: "SSE Vault Email Alerts & PIN Reset Connected",
    tag: "vault-test",
    template: {
      heading: "SSE Vault Emails Are Active",
      message: `Hi ${params.name || "there"},\n\nYour SSE Vault is connected to SSE Accounts /api/email. Email PIN reset links, 6-digit reset codes, wrong-PIN lockout alerts, and backup notices are ready to go.`,
      actionLabel: "Open SSE Vault",
      actionUrl: settingsUrl,
      accentColor: "#10b981",
    },
  });
}
