// Copyright 2026 Tocharian OÜ
// SPDX-License-Identifier: Elastic-2.0
//
// Loaded into the plugin build (node --require). Kibana's build ends its bundler at the first line
// the bundler prints (packages/kbn-plugin-helpers/src/tasks/optimize.ts). baseline-browser-mapping
// prints such a line once its data is two months old, and its 2.8 versions (9.1.10, 9.2.0) have no
// setting against that: the build then "succeeds" without the browser code. Drops that line only.
const warn = console.warn;
console.warn = (...args) => {
  if (!String(args[0]).startsWith('[baseline-browser-mapping] The data in this module is over two months old')) warn(...args);
};
