/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // ESLint runs locally + in CI; don't fail the production build over
  // stylistic rules like `react/no-unescaped-entities`. TypeScript
  // compile (which catches real bugs) still runs.
  eslint: { ignoreDuringBuilds: true },
  experimental: {
    // lib/bo-withdrawal-pdf.ts reads the CDBL Form 14 templates from public/
    // with fs at request time. Pin them into the one route that renders the
    // form so the serverless bundle can never ship without them.
    outputFileTracingIncludes: {
      "/api/agent/sell/bo-form": ["./public/forms/cdbl/*.pdf"],
      // The partner API renders the same documents for a caller with no
      // browser, so the images and templates they are drawn from have to ship
      // inside those functions too: the CDBL templates, the portfolio banner,
      // the certificate logo and QR, and the DDI form's letterhead logo.
      "/api/partner/v1/orders/[id]/bo-form": ["./public/forms/cdbl/*.pdf"],
      "/api/partner/v1/investors/[code]/statements/[type]": ["./public/banner_for_portfolio.png"],
      "/api/partner/v1/tax-certificates/[id]": ["./public/ekush-logo.png", "./public/cert-qr.png"],
      "/api/partner/v1/sips/[id]/ddi-form": ["./public/logo.png"],
    },
  },
};

export default nextConfig;
