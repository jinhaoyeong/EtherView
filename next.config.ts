import type { NextConfig } from "next";
const nextConfig: NextConfig = {
  // Vercel expects the Next.js output in .next. Local production checks can
  // still use .next-production so they do not overwrite a running dev server.
  distDir: process.env.VERCEL
    ? ".next"
    : process.env.NODE_ENV === "production"
      ? ".next-production"
      : ".next",
  // Legacy provider modules retain lint debt; TypeScript remains enforced.
  eslint: { ignoreDuringBuilds: true },
  reactStrictMode: true,
  poweredByHeader: false,
  compress: true,
};
export default nextConfig;
