import type { KnipConfig } from 'knip';

const config: KnipConfig = {
  oxfmt: {
    config: ['oxfmt.config.ts'],
  },

  oxlint: {
    config: ['oxlint.config.ts'],
  },

  vitest: {
    config: ['vitest.config.mts'],
    entry: ['test/**/*.ts'],
  },
};

export default config;
