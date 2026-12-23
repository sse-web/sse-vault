"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  LayoutGrid,
  Plus,
  Settings,
  ShieldCheck,
  Smartphone,
} from "lucide-react";

interface FloatingNavProps {
  onAdd: () => void;
  hasKeyAlert?: boolean;
}

function isTextField(el: EventTarget | null): boolean {
  return (
    el instanceof HTMLElement &&
    (el.tagName === "INPUT" ||
      el.tagName === "TEXTAREA" ||
      el.tagName === "SELECT")
  );
}

/**
 * Floating pill navigation (all screen sizes).
 * - Mobile: full-width pill above the bottom edge, icon over label.
 * - Desktop: compact pill centred at the bottom, icon beside label.
 * - Slides away while scrolling down, returns on scroll up / near the bottom.
 * - Hides while a text field is focused on small screens so it never sits on
 *   top of the on-screen keyboard.
 */
export function FloatingNav({ onAdd, hasKeyAlert = false }: FloatingNavProps) {
  const pathname = usePathname();
  const [scrollHidden, setScrollHidden] = useState(false);
  const [typing, setTyping] = useState(false);
  const lastY = useRef(0);

  useEffect(() => {
    setScrollHidden(false);
  }, [pathname]);

  useEffect(() => {
    lastY.current = window.scrollY;
    let ticking = false;

    function onScroll() {
      if (ticking) return;
      ticking = true;
      window.requestAnimationFrame(() => {
        const y = window.scrollY;
        const delta = y - lastY.current;
        const nearBottom =
          window.innerHeight + y >= document.documentElement.scrollHeight - 80;
        if (y < 60 || nearBottom || delta < -6) setScrollHidden(false);
        else if (delta > 8) setScrollHidden(true);
        lastY.current = y;
        ticking = false;
      });
    }

    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    const small = () => window.matchMedia("(max-width: 767px)").matches;
    const onIn = (e: FocusEvent) => {
      if (isTextField(e.target) && small()) setTyping(true);
    };
    const onOut = () => setTyping(false);
    document.addEventListener("focusin", onIn);
    document.addEventListener("focusout", onOut);
    return () => {
      document.removeEventListener("focusin", onIn);
      document.removeEventListener("focusout", onOut);
    };
  }, []);

  const isApps =
    pathname === "/vault" ||
    (pathname.startsWith("/vault/") &&
      !pathname.startsWith("/vault/authenticator") &&
      !pathname.startsWith("/vault/health") &&
      !pathname.startsWith("/vault/settings"));
  const isAuth = pathname.startsWith("/vault/authenticator");
  const isHealth = pathname.startsWith("/vault/health");
  const isSettings = pathname.startsWith("/vault/settings");

  const itemBase =
    "relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-full px-2 py-1.5 text-[10px] font-bold transition md:min-w-[5.25rem] md:flex-none md:flex-row md:gap-1.5 md:px-4 md:py-2 md:text-xs";
  const on = "bg-amber-500/15 text-amber-500";
  const off = "vault-text-muted hover:text-amber-500";

  return (
    <div
      className="vault-float-nav-wrap"
      data-hidden={scrollHidden || typing ? "true" : "false"}
    >
      <nav aria-label="Vault navigation" className="vault-float-nav">
        <Link
          href="/vault"
          aria-current={isApps ? "page" : undefined}
          className={`${itemBase} ${isApps ? on : off}`}
        >
          <LayoutGrid className="h-[18px] w-[18px] md:h-4 md:w-4" />
          <span>Apps</span>
        </Link>

        <Link
          href="/vault/authenticator"
          aria-current={isAuth ? "page" : undefined}
          className={`${itemBase} ${isAuth ? on : off}`}
        >
          <Smartphone className="h-[18px] w-[18px] md:h-4 md:w-4" />
          <span>2FA</span>
        </Link>

        <button
          type="button"
          onClick={onAdd}
          aria-label="Add new entry"
          title="Add new entry"
          className="bg-amber-500 mx-1 flex h-12 w-12 shrink-0 items-center justify-center rounded-full shadow-lg shadow-amber-500/25 transition hover:scale-105 hover:bg-amber-400 active:scale-95 md:mx-2"
        >
          <Plus className="h-6 w-6" strokeWidth={2.75} />
        </button>

        <Link
          href="/vault/health"
          aria-current={isHealth ? "page" : undefined}
          className={`${itemBase} ${isHealth ? on : off}`}
        >
          <ShieldCheck className="h-[18px] w-[18px] md:h-4 md:w-4" />
          <span>Health</span>
        </Link>

        <Link
          href="/vault/settings"
          aria-current={isSettings ? "page" : undefined}
          className={`${itemBase} ${isSettings ? on : off}`}
        >
          <Settings className="h-[18px] w-[18px] md:h-4 md:w-4" />
          <span>Settings</span>
          {hasKeyAlert && (
            <span className="absolute right-3 top-1 h-2 w-2 rounded-full bg-rose-500 md:right-2 md:top-1.5" />
          )}
        </Link>
      </nav>
    </div>
  );
}
