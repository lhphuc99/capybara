import { afterEach } from 'vitest';
import { forgetAll } from '../src/keep';

// How a tab was left outlives its panel, and would outlive a test too.
afterEach(forgetAll);
