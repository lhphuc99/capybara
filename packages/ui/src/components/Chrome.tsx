import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AndroidTarget, ChromeBrowserStatus, ChromeStatus, ChromeTab } from '@capybara-devtools/protocol';
import { chromeAction } from '../connection';
import { readPref, writePref } from '../prefs';
import { useStore } from '../store';
import { showToast } from '../toast';
import { useDismiss } from './RemoteAccess';

// The server tells only viewers on its computer about its Chrome, as only they may use it.

const LAST_URL = 'capybara:chrome-url';

export function useChrome(): ChromeStatus | undefined {
  return useStore((s) => s.server?.chrome);
}

/** Addresses of the web pages the sessions came from, newest first, to pick from. */
function useSuggestions(): string[] {
  const sessions = useStore((s) => s.sessions);
  const urls = Object.values(sessions)
    .filter((session) => session.meta.info.platform === 'web' && session.meta.info.url)
    .sort((a, b) => b.meta.info.startedAt - a.meta.info.startedAt)
    .map((session) => {
      try {
        return new URL(session.meta.info.url!).origin;
      } catch {
        return undefined;
      }
    })
    .filter((url): url is string => url !== undefined && /^https?:/.test(url));
  return [...new Set(urls)].slice(0, 8);
}

/** The address field and its button. */
export function OpenPageForm({ focus = false, onOpened }: { focus?: boolean; onOpened?: () => void }) {
  const [url, setUrl] = useState(() => readPref(LAST_URL) ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const suggestions = useSuggestions();
  useEffect(() => {
    if (focus) input.current?.select();
  }, [focus]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    let address = url.trim();
    if (!address || busy) return;
    // People type localhost:5173 as they would in the address bar.
    if (!/^[a-z]+:\/\//i.test(address)) address = `http://${address}`;
    setBusy(true);
    setError(undefined);
    chromeAction({ kind: 'open', url: address }).then(
      () => {
        setBusy(false);
        writePref(LAST_URL, address);
        onOpened?.();
      },
      (reason: unknown) => {
        setBusy(false);
        setError(reason instanceof Error ? reason.message : String(reason));
      },
    );
  };

  return (
    <form className="vm-form" onSubmit={submit}>
      <input
        ref={input}
        className="vm-input"
        value={url}
        onChange={(event) => setUrl(event.target.value)}
        placeholder="http://localhost:5173"
        aria-label="Page address"
        aria-invalid={error !== undefined}
        spellCheck={false}
        autoComplete="off"
        list="chrome-suggestions"
      />
      <datalist id="chrome-suggestions">
        {suggestions.map((suggestion) => (
          <option key={suggestion} value={suggestion} />
        ))}
      </datalist>
      <button type="submit" className="btn primary" disabled={busy || url.trim() === ''}>
        {busy ? 'Opening…' : 'Open'}
      </button>
      {error && (
        <p className="vm-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** In the top bar, beside the Flutter button, with the same kind of panel. */
export function ChromeButton() {
  const chrome = useChrome();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(open, setOpen, ref);
  if (!chrome) return null;
  return (
    <div className="attach" ref={ref}>
      <button
        type="button"
        className="btn small attach-button"
        title="Open a page in Chrome"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <BrowserIcon />
        <span className="attach-label">Open in Chrome…</span>
      </button>
      {open && (
        <div className="remote-panel attach-panel" role="dialog" aria-label="Open a page in Chrome">
          <div className="remote-title">Open a page in Chrome</div>
          <p>
            Capybara opens it in a Chrome window of its own and reads it without the SDK: every request with the headers and
            cookies Chrome sent, the console, and the page's storage.
          </p>
          <OpenPageForm focus onOpened={() => setOpen(false)} />
          <p className="remote-note">
            A profile of its own: your Chrome, its tabs and logins are left alone. Pages can tell it is driven, so some
            sign-in pages may refuse it.
          </p>
          {chrome.android && <AndroidDevices onRead={() => setOpen(false)} />}
        </div>
      )}
    </div>
  );
}

/** Chrome and the debuggable WebViews of the Android devices adb sees, listed when asked. */
function AndroidDevices({ onRead }: { onRead: () => void }) {
  const [targets, setTargets] = useState<AndroidTarget[] | 'loading' | undefined>();
  const [error, setError] = useState<string>();
  const list = () => {
    setTargets('loading');
    setError(undefined);
    chromeAction<AndroidTarget[]>({ kind: 'devices' }).then(setTargets, (reason: unknown) => {
      setTargets(undefined);
      setError(reason instanceof Error ? reason.message : String(reason));
    });
  };
  const read = (target: AndroidTarget) => {
    chromeAction({ kind: 'android', serial: target.serial, socket: target.socket }).then(
      () => {
        showToast(`Reading ${target.name} on ${target.device}`);
        onRead();
      },
      (reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)),
    );
  };
  return (
    <div className="android-targets">
      <button type="button" className="link-button" onClick={list}>
        Read Chrome or a WebView on an Android device…
      </button>
      {targets === 'loading' && <p className="remote-note">Looking for devices…</p>}
      {Array.isArray(targets) &&
        (targets.length === 0 ? (
          <p className="remote-note">
            No Chrome or debuggable WebView on the devices adb sees. An app's WebView shows up once the app calls
            WebView.setWebContentsDebuggingEnabled(true).
          </p>
        ) : (
          <ul className="chrome-tabs">
            {targets.map((target) => (
              <li key={`${target.serial} ${target.socket}`}>
                <button type="button" className="chrome-tab" onClick={() => read(target)}>
                  <span className="chrome-tab-title">{target.name}</span>
                  <span className="chrome-tab-url">{target.device}</span>
                </button>
              </li>
            ))}
          </ul>
        ))}
      {error && (
        <p className="vm-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function browserLabel(browser: ChromeBrowserStatus): string {
  const tabs = browser.tabs === 1 ? '1 tab' : `${browser.tabs} tabs`;
  return `${browser.device ? `${browser.device} · ` : ''}${browser.name} · reading ${tabs}`;
}

/** In the app menu: the browsers read, and what to do with them. */
export function ChromeMenuSection({ onDone }: { onDone: () => void }) {
  const chrome = useChrome();
  const [opening, setOpening] = useState(false);
  const [tabs, setTabs] = useState<ChromeTab[] | 'loading' | undefined>();
  if (!chrome) return null;
  const own = chrome.browsers.find((browser) => browser.kind === 'own');

  const showTabs = () => {
    if (tabs) {
      setTabs(undefined);
      return;
    }
    setTabs('loading');
    chromeAction<ChromeTab[]>({ kind: 'tabs' }).then(
      (list) => setTabs(list.filter((tab) => !tab.watched)),
      (reason: unknown) => {
        setTabs(undefined);
        showToast(reason instanceof Error ? reason.message : String(reason), 'error');
      },
    );
  };
  const watch = (tab: ChromeTab) => {
    chromeAction({ kind: 'watch', browser: tab.browser, targetId: tab.targetId }).then(onDone, (reason: unknown) =>
      showToast(reason instanceof Error ? reason.message : String(reason), 'error'),
    );
  };
  const close = () => {
    chromeAction({ kind: 'close' }).then(onDone, (reason: unknown) => showToast(reason instanceof Error ? reason.message : String(reason), 'error'));
  };

  return (
    <>
      <hr className="picker-sep" />
      <div className="picker-attach chrome-menu">
        <div className="chrome-head">
          <BrowserIcon />
          <span>Capybara's Chrome</span>
          <span className="tag chrome-state">{chrome.state === 'starting' ? 'Starting…' : own ? browserLabel(own) : 'Not open'}</span>
        </div>
        {chrome.browsers
          .filter((browser) => browser.kind !== 'own')
          .map((browser) => (
            <div key={browser.id} className="chrome-head other">
              <span />
              <span className="tag chrome-state">{browserLabel(browser)}</span>
            </div>
          ))}
        <button type="button" className="picker-attach-head" aria-expanded={opening} onClick={() => setOpening(!opening)}>
          <PlusIcon />
          <span>{own ? 'Open another page…' : 'Open a page in Chrome…'}</span>
        </button>
        {opening && <OpenPageForm focus onOpened={onDone} />}
        {chrome.browsers.length > 0 && (
          <button type="button" className="picker-attach-head" aria-expanded={tabs !== undefined} onClick={showTabs}>
            <TabsIcon />
            <span>Read another of its tabs…</span>
          </button>
        )}
        {tabs === 'loading' && <p className="picker-attach-note">Looking for tabs…</p>}
        {Array.isArray(tabs) &&
          (tabs.length === 0 ? (
            <p className="picker-attach-note">Every tab with a web page is read already.</p>
          ) : (
            <ul className="chrome-tabs">
              {tabs.map((tab) => (
                <li key={`${tab.browser} ${tab.targetId}`}>
                  <button type="button" className="chrome-tab" onClick={() => watch(tab)}>
                    <span className="chrome-tab-title">{tab.title || tab.url}</span>
                    <span className="chrome-tab-url">{tab.url}</span>
                  </button>
                </li>
              ))}
            </ul>
          ))}
        {own && (
          <button type="button" className="picker-action" onClick={close}>
            <CloseIcon />
            <span>Close Chrome</span>
          </button>
        )}
      </div>
    </>
  );
}

/** A window with a tab: a browser, not a brand's logo. */
function BrowserIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M1.75 6h12.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="4.25" cy="4.4" r="0.7" fill="currentColor" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
      <path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function TabsIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
      <path d="M2 13.25V5.5a1 1 0 0 1 1-1h3.5l1.25 1.5H13a1 1 0 0 1 1 1v6.25" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M1.5 13.25h13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
      <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}
