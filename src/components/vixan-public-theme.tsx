"use client";

import { usePathname } from "next/navigation";
import { useEffect } from "react";

const prefix = "/qcs-vixan-site/r20261203-exact/";
const sections = /^\/(?:about|blog|contact|courses|diagnose|institute|intelligence|network-tools|portfolio|resources|security-advisories|services|solutions|tools)(?:\/|$)/;

function isPublicPage(pathname: string) {
  return pathname === "/" || pathname === "/privacy" || pathname === "/portal/access"
    || pathname === "/capabilities" || sections.test(pathname);
}

function notifyTheme() {
  window.dispatchEvent(new Event("qcs-vixan-route-ready"));
}

function loadStylesheet(href: string) {
  const existing = document.querySelector<HTMLLinkElement>(`link[href="${href}"]`);
  if (existing?.sheet) return Promise.resolve();
  const stylesheet = existing ?? document.createElement("link");
  const ready = new Promise<void>((resolve, reject) => {
    stylesheet.addEventListener("load", () => resolve(), { once: true });
    stylesheet.addEventListener("error", () => {
      stylesheet.remove();
      reject(new Error("Vixan stylesheet could not load"));
    }, { once: true });
  });
  if (!existing) {
    stylesheet.rel = "stylesheet";
    stylesheet.href = href;
    document.head.appendChild(stylesheet);
  }
  return ready;
}

export function VixanPublicTheme() {
  const pathname = usePathname();

  useEffect(() => {
    if (!pathname || !isPublicPage(pathname)) {
      notifyTheme();
      return;
    }
    const query = new URLSearchParams(window.location.search);
    if (["draft", "preview", "_rsc", "token", "signature"].some(key => query.has(key))) {
      notifyTheme();
      return;
    }

    let cancelled = false;
    void Promise.all([loadStylesheet(prefix + "frame.css"), loadStylesheet(prefix + "content.css")]).then(() => {
      if (cancelled) return;
      document.documentElement.setAttribute("data-qcs-vixan-app", "");
      const src = prefix + "entry.js";
      if (document.querySelector(`script[src="${src}"]`)) {
        notifyTheme();
        return;
      }
      const script = document.createElement("script");
      script.src = src;
      script.type = "module";
      script.addEventListener("load", notifyTheme, { once: true });
      script.addEventListener("error", () => script.remove(), { once: true });
      document.head.appendChild(script);
    }).catch(() => {
      // The original navigation stays available if the shared theme assets fail.
    });
    return () => { cancelled = true; };
  }, [pathname]);

  return null;
}
