import type { NextConfig } from "next";

/** Pages that display a shared secret must never be cached, indexed, or leak their address via Referer. */
const SECRET_PAGE_HEADERS = [
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
  { key: "Cache-Control", value: "no-store, max-age=0" },
];

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "cdn.discordapp.com" },
      { protocol: "https", hostname: "avatars.githubusercontent.com" },
    ],
  },
  async headers() {
    return [
      { source: "/s/:path*", headers: SECRET_PAGE_HEADERS },
      { source: "/share/:path*", headers: SECRET_PAGE_HEADERS },
      { source: "/api/s/:path*", headers: SECRET_PAGE_HEADERS },
    ];
  },
};

export default nextConfig;
