"use client";

import Link from "next/link";
import { Lock, LogIn, Monitor } from "lucide-react";
import { useVault } from "@/components/VaultContext";
import { DeviceManager } from "@/components/DeviceManager";

export default function VaultDevicesPage() {
  const { user, authLoading, isVaultUnlocked } = useVault();

  if (authLoading) {
    return <div className="vault-text-muted py-20 text-center text-sm" role="status">Loading…</div>;
  }
  if (!user) {
    return (
      <div className="vault-card mx-auto mt-12 max-w-md rounded-3xl p-8 text-center">
        <Lock className="mx-auto mb-3 h-10 w-10 text-amber-500" />
        <Link
          href="/sign-in?next=/vault/devices"
          className="inline-flex items-center gap-2 rounded-2xl bg-amber-500 px-5 py-2.5 text-xs font-extrabold text-zinc-950"
        >
          <LogIn className="h-4 w-4" /> Sign in with SSE Accounts
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <section className="vault-card space-y-4 rounded-3xl p-5 sm:p-6">
        <div>
          <h1 className="vault-text-primary flex items-center gap-2 text-xl font-black">
            <Monitor className="h-5 w-5 text-amber-500" /> Devices &amp; sessions
          </h1>
          <p className="vault-text-muted mt-1 text-xs leading-relaxed">
            Every browser and app signed in to your vault. If you see a device you do not recognise, sign it out and change your SSE Accounts password.
          </p>
        </div>
        {isVaultUnlocked ? (
          <DeviceManager />
        ) : (
          <p className="vault-text-muted rounded-2xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-500">
            Unlock your vault with your PIN to manage devices.
          </p>
        )}
      </section>
    </div>
  );
}
