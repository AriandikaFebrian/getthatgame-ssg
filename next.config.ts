/** @type {import('next').NextConfig} */
const nextConfig = {
  typescript: {
    ignoreBuildErrors: true,
  },
  images: {
    remotePatterns: [
      ...Array.from({ length: 31 }, (_, i) => ({
        protocol: "https",
        hostname: `i${100 + i}.fastpic.org`,
        pathname: "/**",
      })),
      {
        protocol: "https",
        hostname: "elamigos.site",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "media.rawg.io",
        pathname: "/**",
      },
    ],
  },
};

module.exports = nextConfig;
