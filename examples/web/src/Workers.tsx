import { useEffect, useRef, useState } from 'react';

/** A web worker whose logs, errors, requests and long tasks show up in this page's session. */
export function Workers() {
  const worker = useRef<Worker | null>(null);
  const [answer, setAnswer] = useState('Nothing asked yet.');
  useEffect(() => () => worker.current?.terminate(), []);

  const ask = (message: object) => {
    if (!worker.current) {
      worker.current = new Worker(new URL('./search.worker.ts', import.meta.url), { type: 'module', name: 'search' });
      worker.current.onmessage = (event: MessageEvent<{ found: number }>) => setAnswer(`Found ${event.data.found}`);
    }
    worker.current.postMessage(message);
    setAnswer('Asked…');
  };

  return (
    <section>
      <h2>Web worker</h2>
      <div className="grid">
        <button type="button" onClick={() => ask({ type: 'search', query: 'ada' })}>
          Search in a worker (300 ms)
        </button>
        <button type="button" onClick={() => ask({ type: 'fetch' })}>
          Fetch in the worker
        </button>
        <button type="button" onClick={() => ask({ type: 'throw' })}>
          Throw in the worker
        </button>
        <button type="button" onClick={() => ask({ type: 'reject' })}>
          Reject in the worker
        </button>
        <button
          type="button"
          onClick={() => {
            worker.current?.terminate();
            worker.current = null;
            setAnswer('The worker is gone; the next press makes another.');
          }}
        >
          Stop the worker
        </button>
      </div>
      <p>{answer}</p>
    </section>
  );
}
