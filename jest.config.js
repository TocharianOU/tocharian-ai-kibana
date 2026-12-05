/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * Unit tests, run from the Kibana source tree the plugin is built in:
 *   node scripts/jest --config plugins/<plugin folder>/jest.config.js
 */
const path = require('path');

// The node preset moved from @kbn/test to @kbn/jest in newer Kibana releases (e.g. 9.4.10).
const root = path.resolve(__dirname, '../..');
const preset = ['@kbn/jest/jest_node', '@kbn/test/jest_node'].find((p) => {
  try {
    require.resolve(`${p}/jest-preset`, { paths: [root] });
    return true;
  } catch (e) {
    return false;
  }
});

module.exports = {
  preset: preset || '@kbn/test/jest_node',
  rootDir: '../..',
  // not lines/: those files are copied into these folders for the versions that need them
  roots: ['common', 'public', 'server'].map((d) => path.join(__dirname, d)),
};
