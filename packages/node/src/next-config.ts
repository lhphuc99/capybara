interface HeaderRule {
  source: string;
  headers: Array<{ key: string; value: string }>;
  [key: string]: unknown;
}

interface Config {
  headers?: () => Promise<HeaderRule[]> | HeaderRule[];
  [key: string]: unknown;
}

/**
 * Wraps `next.config.ts` so that, in development, pages are served with the header that lets Chrome say which functions
 * ran in a slow interaction. The app's own headers stay, and a build gets its config as it was.
 */
export function withCapybara<T extends object>(config: T): T {
  if (process.env.NODE_ENV !== 'development') return config;
  const { headers } = config as Config;
  return {
    ...config,
    async headers() {
      return [{ source: '/:path*', headers: [{ key: 'Document-Policy', value: 'js-profiling' }] }, ...((await headers?.()) ?? [])];
    },
  };
}
