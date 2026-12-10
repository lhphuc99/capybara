// Limits the SDK, the Metro bridge and the server must agree on, so the UI shows the same with or without the SDK.

/** Request and response bodies are cut after this many characters (bytes for binary ones); a state read is kept to it too. */
export const MAX_BODY_SIZE = 128 * 1024;
/** WebSocket messages are cut after this many characters. */
export const MAX_SOCKET_MESSAGE_SIZE = 16 * 1024;
/** Characters of one `network.chunk` or `sse.events`; what arrives past it before the next is counted, not sent. */
export const MAX_STREAM_CHUNK = 16 * 1024;
/** Least time between two parts of one stream, so a busy one sends at most ten a second. */
export const STREAM_BATCH_MS = 100;
/** Events of one stream a viewer keeps, the newest. */
export const MAX_STREAM_EVENTS = 2_000;
/** Strings inside logged values are cut after this many characters. */
export const MAX_STRING_LENGTH = 10_000;
/** A storage listing shows this many keys, sorted. */
export const MAX_STORAGE_KEYS = 1_000;
/** Entries of one page of a paged store (IndexedDB), and the most a viewer may ask for. */
export const STORAGE_PAGE_SIZE = 100;
export const MAX_STORAGE_PAGE = 1_000;
/** Characters of each value in a storage listing, and of one value read on its own. */
export const STORAGE_PREVIEW_LENGTH = 2_000;
export const STORAGE_VALUE_LENGTH = 1_000_000;
/** How long the server waits for an app to answer a command. The UI and `capybara mcp` wait longer, so its answer comes first. */
export const COMMAND_TIMEOUT_MS = 10_000;

/** Scripts kept per long frame, the longest first. */
export const PERF_MAX_SCRIPTS = 10;
/** Components kept per React commit, the slowest first. */
export const PERF_MAX_COMPONENTS = 10;
/** Resource entries per `perf.resources` event. */
export const PERF_MAX_RESOURCES = 100;
/** URLs in performance entries are cut after this many characters. */
export const PERF_MAX_URL = 512;
/** Characters of a mark's or measure's `detail`, serialized. */
export const PERF_MAX_DETAIL = 1_024;
/** Script positions per `locate` request. */
export const PERF_MAX_LOCATE = 50;
/** Longest `monitor` lease. */
export const PERF_MAX_MONITOR_MS = 60_000;
/** One `perf.profile`: about 6 s of samples at 10 ms, the frames and stacks they use, and its size as JSON. */
export const PERF_MAX_PROFILE_SAMPLES = 600;
export const PERF_MAX_PROFILE_FRAMES = 1_500;
export const PERF_MAX_PROFILE_STACKS = 4_000;
export const PERF_MAX_PROFILE_BYTES = 65_536;
/** `perf.page`: the images and fonts worth a word, and the likely causes of one layout shift. */
export const PERF_MAX_PAGE_IMAGES = 10;
export const PERF_MAX_PAGE_FONTS = 20;
export const PERF_MAX_SHIFT_CAUSES = 3;
/** Reasons a back/forward navigation was not restored from the cache. */
export const PERF_MAX_NOT_RESTORED = 10;

/** Call sites a session keeps, the SDK and the server alike; past it the one used longest ago goes, its id not reused. */
export const MAX_CALL_SITES = 2_000;
/** Frames a call site keeps below the SDK's own, where the engine lets the SDK choose: logs, and requests. */
export const CALL_SITE_FRAMES = { console: 10, request: 16 } as const;
/** Console calls whose call site is looked for each second; the rest are marked `siteSkipped`. Requests have no cap. */
export const MAX_CALL_SITES_PER_SECOND = 1_000;
