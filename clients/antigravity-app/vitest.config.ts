// Vitest configuration for the Antigravity App client unit tests.

import path from 'node:path';
import { defineConfig } from 'vitest/config';

const root = import.meta.dirname;

export default defineConfig({
  root,
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    alias: {
      '../../src/panel/assets': path.join(root, 'src', 'assetsShim.ts'),
    },
  },
});
