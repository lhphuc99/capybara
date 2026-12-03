import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Otherwise `next dev` writes an AGENTS.md into this example.
  agentRules: false,
  // Lets Chrome sample the page's JavaScript, so the Performance tab says which functions ran in a slow interaction.
  // NEXT_PUBLIC_CAPYBARA_PROFILE=0 serves the pages without it.
  async headers() {
    if (process.env.NEXT_PUBLIC_CAPYBARA_PROFILE === '0') return [];
    return [{ source: '/:path*', headers: [{ key: 'Document-Policy', value: 'js-profiling' }] }];
  },
};

export default nextConfig;
