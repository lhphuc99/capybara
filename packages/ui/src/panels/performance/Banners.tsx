import { isPubPackage, nativeApp } from '@capybara-devtools/protocol';
import { useState } from 'react';
import { EmptyPanel } from '../../components/EmptyMessage';
import { devServerName, type PerfAvailability } from '../../perf';
import type { SessionState } from '../../store';
import type { PerfContext } from './shared';

/** Notes above the tab: numbers from a development build, and why part of the measuring stopped. */
export function PerfBanners({ ctx, appName }: { ctx: PerfContext; appName: string }) {
  const [open, setOpen] = useState(false);
  const env = ctx.env;
  // The React note shows where render times are missing, in Renders and the overview.
  const notes = (env?.notes ?? []).filter((note) => !note.startsWith('React reports render times'));
  const dev = env?.build === 'development';
  if (!dev && notes.length === 0) return null;
  const server = devServerName(ctx.slice.resources);
  return (
    <>
      {dev && (
        <div className="pf-dev" role="status">
          <div className="pf-dev-line">
            <span className="pf-dev-tag">Dev build</span>
            <span className="pf-dev-text">
              <strong>Measured on a {ctx.app ? 'debug' : 'development'} build{server ? ` (${server})` : ''}:</strong> numbers run higher than in{' '}
              {ctx.app === 'flutter' ? 'profile or release' : ctx.app ? 'a release build' : 'production'}. Compare before and after a change, or measure{' '}
              {ctx.app === 'flutter' ? 'in profile mode' : ctx.app ? 'a release build' : 'a production build'}.
            </span>
            <button type="button" className="link-button" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? 'Hide' : 'How?'}
            </button>
          </div>
          {open && ctx.app === 'flutter' && (
            <div className="pf-dev-more">
              <p>Profile mode compiles the app as for release and still lets Capybara read it. It runs on a device, or on the desktop, and not on a simulator.</p>
              <div className="pf-dev-code">
                <pre className="code">flutter run --profile</pre>
              </div>
            </div>
          )}
          {open && ctx.app === 'react-native' && (
            <div className="pf-dev-more">
              <p>
                Let Capybara run in a release build with <code>allowProduction</code>, and tell it where your computer is, as a release build has no Metro to ask. React then gives no render
                times; presses, long tasks and memory are as people get them.
              </p>
              <div className="pf-dev-code">
                <pre className="code">
                  <span className="code-comment">{'// where you call init()\n'}</span>
                  {`init({ appName: '${appName.replace(/'/g, "\\'")}', allowProduction: true, host: '192.168.1.20' });`}
                </pre>
              </div>
            </div>
          )}
          {open && !ctx.app && (
            <div className="pf-dev-more">
              <p>
                Let Capybara run in a production build with <code>allowProduction</code>, build the app and serve the build; with source maps, scripts still
                point to your source files. Hot updates do not reload the page, so INP and CLS keep adding up until you reload it.
              </p>
              <div className="pf-dev-code">
                <pre className="code">
                  <span className="code-comment">{'// where you call init()\n'}</span>
                  {`init({ appName: '${appName.replace(/'/g, "\\'")}', allowProduction: true });`}
                </pre>
                <pre className="code">
                  {'vite build --sourcemap && vite preview\n'}
                  <span className="code-comment"># Next.js: next build && next start</span>
                </pre>
              </div>
            </div>
          )}
        </div>
      )}
      {notes.length > 0 && (
        <div className="pf-notes">
          {notes.map((note) => (
            <p key={note} className="callout">
              {note}
            </p>
          ))}
        </div>
      )}
    </>
  );
}

/** The whole tab, when there is nothing to show yet: what it needs. */
export function PerfEmpty({ availability, session }: { availability: Exclude<PerfAvailability, 'ready'>; session: SessionState }) {
  const { sdk } = session.meta.info;
  switch (availability) {
    case 'old-sdk':
      return (
        <EmptyPanel title="Update the SDK to measure performance">
          <p>
            This app runs {sdk.name} {sdk.version}. Version 0.9 adds Web Vitals, slow interactions, long frames and render times.
          </p>
          <pre className="code">npm install {sdk.name}@latest</pre>
        </EmptyPanel>
      );
    case 'off':
      return (
        <EmptyPanel title="Performance is turned off for this app">
          <p>
            <code>init()</code> was called with <code>performance: false</code>. Remove the option and reload the page to measure it.
          </p>
        </EmptyPanel>
      );
    case 'react-native':
      return (
        <EmptyPanel title="This app measures nothing yet">
          <p>
            {sdk.name} {sdk.version} sends no measurements: version 0.12 adds presses, long tasks, the app’s start, render times and memory. Logs, network and storage work as usual.
          </p>
          <pre className="code">npm install @capybara-devtools/react-native@latest</pre>
        </EmptyPanel>
      );
    case 'flutter':
      return (
        <EmptyPanel title="No frames yet">
          <p>
            {isPubPackage(sdk.name) && !session.meta.info.plugins?.includes('performance')
              ? 'Update capybara_devtools to 0.1.1 for frame times, or leave the package out: Capybara then reads them through flutter run.'
              : 'Frames show up here as the app draws them. An app at rest draws none: scroll, or open another screen.'}
          </p>
        </EmptyPanel>
      );
    default:
      return (
        <EmptyPanel title="No measurements yet">
          <p>
            {nativeApp(session.meta.info)
              ? session.meta.connected
                ? 'Use the app: what it draws and what you press show up here.'
                : 'The app is not connected. Open it again to measure.'
              : session.meta.connected
              ? 'Use the page. LCP arrives once it has loaded; INP and CLS after you interact with it, or when you switch to another tab.'
              : 'The page is not connected. Reload it to measure.'}
          </p>
        </EmptyPanel>
      );
  }
}
