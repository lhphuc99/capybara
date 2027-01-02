// What Lighthouse says of a page, as the server sums its report up. The report itself is the recording's file.

export type LighthouseDevice = 'mobile' | 'desktop';

export interface LighthouseScore {
  /** `performance`, `accessibility`, `best-practices`, `seo`, as Lighthouse names them. */
  id: string;
  title: string;
  /** 0 to 100; null where it could not tell. */
  score: number | null;
  /** When the page was measured before, the same way. */
  before?: number;
}

export interface LighthouseMetric {
  id: string;
  title: string;
  /** As Lighthouse writes it, e.g. `1.2 s`. */
  text: string;
  /** Milliseconds, or the CLS. */
  value: number;
  score: number | null;
  before?: number;
}

/** What one finding is about: an element, a file, or a line of text. */
export interface LighthouseItem {
  text: string;
  /** The element's HTML, or the address whole. */
  detail?: string;
  wastedBytes?: number;
  wastedMs?: number;
}

/** A check the page did not pass. */
export interface LighthouseFinding {
  id: string;
  /** The id of its category. */
  category: string;
  title: string;
  description: string;
  /** E.g. `Est savings of 45 KiB`. */
  display?: string;
  /** What fixing it could save, as Lighthouse works it out. */
  savedMs?: number;
  savedBytes?: number;
  items: LighthouseItem[];
  /** How many there are, when `items` has only the first. */
  count?: number;
}

export interface LighthouseSummary {
  version: string;
  device: LighthouseDevice;
  /** The address it ended on. */
  url: string;
  /** With the cookies and storage of the page it was asked from. */
  signedIn?: true;
  scores: LighthouseScore[];
  metrics: LighthouseMetric[];
  /** What costs most first, by category. */
  findings: LighthouseFinding[];
  passed: number;
  /** When it was measured before, epoch ms. */
  beforeAt?: number;
}

/** Asked of a `lighthouse` action when Lighthouse is not on this computer yet. */
export interface LighthouseInstall {
  version: string;
  packages: number;
  /** Bytes to download, and on disk after. */
  download: number;
  disk: number;
  /** Where it goes. */
  folder: string;
}

/** How Lighthouse and the browser tools built on it call a score. */
export const scoreRating = (score: number): 'good' | 'needs-improvement' | 'poor' => (score >= 90 ? 'good' : score >= 50 ? 'needs-improvement' : 'poor');
