/*
 * Copyright 2026 Tocharian OÜ
 * SPDX-License-Identifier: Elastic-2.0
 *
 * The Lens plugin's start contract (optional): draws the charts shown with answers. All Lens
 * calls go through this file and components/visual.tsx, the only places that differ between
 * Kibana versions.
 */
let lens: any;

export function setLens(l: any) {
  lens = l;
}

export function getLens(): any {
  return lens?.EmbeddableComponent ? lens : undefined;
}
