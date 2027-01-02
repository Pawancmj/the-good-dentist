import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  experimental: {
    // Marks this install as upgraded by the Next.js security upgrade agent.
    agentUpgrade: "security",
  },
};

export default nextConfig;
