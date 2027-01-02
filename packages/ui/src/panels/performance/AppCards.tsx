import { frameBlocking, type PerfFrameEntry } from '@capybara-devtools/protocol';
import { useMemo, type ReactNode } from 'react';
import { RATING_TONE, formatMs, milliseconds, rateInteraction, targetLabel } from '../../perf';
import { RatingPill } from './charts';
import { frameKey } from './Frames';
import { interactionKey } from './Interactions';
import { commitKey } from './Renders';
import { supports, type PerfContext } from './shared';

interface Card {
  name: string;
  title: string;
  /** Milliseconds, or a number written out with its unit. */
  value?: number | [string, string];
  sub: string;
  pill?: ReactNode;
  tone?: string;
  open?: () => void;
}

const longest = <T,>(list: readonly T[], of: (item: T) => number): T | undefined => list.reduce<T | undefined>((best, item) => (best === undefined || of(item) > of(best) ? item : best), undefined);

/** What an app is judged by, where a page has its Web Vitals. */
export function AppCards({ ctx }: { ctx: PerfContext }) {
  const reactNative = useReactNativeCards(ctx);
  const flutter = useFlutterCards(ctx);
  return (
    <div className="pf-vitals pf-app">
      {(ctx.app === 'flutter' ? flutter : reactNative).map(({ name, title, value, sub, pill, tone, open }) => {
        const shown = typeof value === 'number' ? milliseconds(value) : value;
        const body = (
          <>
            <span className="pf-card-head">
              <span className="pf-card-name">{name}</span>
              {pill}
            </span>
            {shown ? (
              <span className={`pf-card-value${tone ? ` tone-${tone}` : ''}`}>
                {shown[0]}
                {shown[1] && <small>{shown[1]}</small>}
              </span>
            ) : (
              <span className="pf-card-value missing">—</span>
            )}
            <span className="pf-card-sub" title={sub}>
              {sub}
            </span>
          </>
        );
        return (
          <div key={name} className="pf-vital">
            {open && shown ? (
              <button type="button" className="pf-card" title={title} onClick={open}>
                {body}
              </button>
            ) : (
              <div className="pf-card" title={title}>
                {body}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function useReactNativeCards(ctx: PerfContext): Card[] {
  const { interactions, frames, commits } = ctx.lists;
  return useMemo(() => {
    const startup = ctx.slice.navigations.find((navigation) => navigation.startup)?.startup;
    const noSdk = ctx.env?.source === 'metro';
    const press = longest(interactions, (entry) => entry.duration);
    const task = longest(frames, (frame) => frame.duration);
    const commit = longest(commits, (entry) => entry.duration);
    const since = startup?.bundle ? 'since the app started' : 'since its JavaScript started';
    const waiting = noSdk ? 'takes the SDK in the app' : 'once the app starts again';
    return [
      {
        name: 'First render',
        title: 'From the app’s start to React’s first commit. In Expo Go, from when Expo Go opened the project.',
        value: startup?.render,
        sub: startup ? (startup.render === undefined ? 'before init() ran, or not yet' : since) : waiting,
      },
      {
        name: 'JavaScript',
        title: 'How long the app’s JavaScript bundle took to run once: every module the entry file imports.',
        value: startup?.ran === undefined ? undefined : Math.max(0, startup.ran - startup.bundle),
        sub: startup ? 'to run the bundle once' : waiting,
      },
      {
        name: 'Slowest press',
        title: 'From a touch to the native views it changed being mounted. Good is 200 ms or less, as for a page.',
        value: press?.duration,
        sub: press ? targetLabel(press.target) : supports(ctx, 'event') ? 'after a press' : 'not in this React Native',
        ...(press && { pill: <RatingPill rating={rateInteraction(press.duration)} />, tone: RATING_TONE[rateInteraction(press.duration)], open: () => ctx.open('interactions', interactionKey(press)) }),
      },
      {
        name: 'Long tasks',
        title: 'Times the JavaScript thread was busy for more than 50 ms in one go: no touch is handled meanwhile.',
        value: frames.length > 0 ? [frames.length.toLocaleString('en-US'), ''] : supports(ctx, 'longtask') ? ['0', ''] : undefined,
        sub: task ? `the longest ${formatMs(task.duration)}` : supports(ctx, 'longtask') ? 'nothing over 50 ms' : 'not in this React Native',
        ...(task && { open: () => ctx.open('frames', frameKey(task)) }),
      },
      {
        name: 'Slowest render',
        title: 'The commit React took longest to render, in a development build.',
        value: commit?.duration,
        sub: commit ? (commit.components[0] ? `most in ${commit.components[0].name}` : 'one commit') : noSdk ? 'takes the SDK in the app' : 'development builds only',
        ...(commit && { open: () => ctx.open('renders', commitKey(commit)) }),
      },
    ];
  }, [ctx, interactions, frames, commits]);
}

type FlutterFrame = Extract<PerfFrameEntry, { type: 'flutter' }>;

function useFlutterCards(ctx: PerfContext): Card[] {
  const { samples } = ctx.slice;
  const { frames } = ctx.lists;
  return useMemo(() => {
    const seconds = samples.filter((sample) => typeof sample.values.frames === 'number').map((sample) => sample.values);
    // A frame or two, as a blinking cursor makes, says nothing of how the app draws.
    const last = seconds.filter((values) => values.fps !== undefined).at(-1) ?? seconds.at(-1);
    const total = seconds.reduce((sum, values) => sum + values.frames!, 0);
    const late = seconds.reduce((sum, values) => sum + (values.jank ?? 0), 0);
    const worst = longest(
      frames.filter((frame): frame is FlutterFrame => frame.type === 'flutter'),
      frameBlocking,
    );
    const budget = ctx.env?.refreshRate ? 1_000 / ctx.env.refreshRate : undefined;
    const waiting = 'once the app draws';
    const over = (value: number | undefined) => (value !== undefined && budget !== undefined && value > budget ? 'warn' : undefined);
    return [
      {
        name: 'Frame rate',
        title: 'How fast frames followed one another when the app last moved. An app at rest draws none, which is not slow.',
        value: last?.fps === undefined ? undefined : [String(Math.round(last.fps)), 'fps'],
        sub: last ? (ctx.env?.refreshRate ? `the display does ${Math.round(ctx.env.refreshRate)}` : 'when it last moved') : waiting,
      },
      {
        name: 'Late frames',
        title: 'Frames whose build or raster took longer than the display gives one (jank).',
        value: total > 0 ? [late.toLocaleString('en-US'), total > 0 ? `${Math.round((late / total) * 1_000) / 10}%` : ''] : undefined,
        sub: total > 0 ? `of ${total.toLocaleString('en-US')} drawn` : waiting,
        ...(late > 0 && { tone: late / total > 0.05 ? 'error' : 'warn', open: () => ctx.open('frames') }),
      },
      { name: 'Build', title: 'What Dart took to build and lay out a frame, for 9 of 10 frames, when the app last drew.', value: last?.build, sub: '9 of 10 frames, UI thread', tone: over(last?.build) },
      { name: 'Raster', title: 'What the engine took to draw a frame, for 9 of 10 frames, when the app last drew.', value: last?.raster, sub: '9 of 10 frames, raster thread', tone: over(last?.raster) },
      {
        name: 'Worst frame',
        title: 'The frame that was latest.',
        value: worst?.duration,
        sub: worst ? `build ${formatMs(worst.build)}, raster ${formatMs(worst.raster)}` : total > 0 ? 'none was late' : waiting,
        ...(worst && { open: () => ctx.open('frames', frameKey(worst)) }),
      },
    ];
  }, [ctx, samples, frames]);
}
