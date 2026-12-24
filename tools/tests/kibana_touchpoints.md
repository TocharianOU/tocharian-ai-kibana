# Kibana touchpoints

The Kibana APIs the plugin relies on, so a port to another Kibana version starts from a short
list instead of reading all of Kibana. For each step (e.g. 8.17.3 → 8.18.8), run

```bash
tools/tests/touchpoints.sh <kibana git clone> v8.17.3 v8.18.8
```

It reports, per module, how many files changed, and whether each symbol below still exists in
the new version (a symbol that disappears or moves is a place to look first). Then the release
check (`matrix.sh`) shows whether the plugin behaves the same: tsc catches changed signatures,
the API and browser checks catch changed behaviour.

| Plugin file | Kibana API | Module | Symbols checked |
|---|---|---|---|
| `public/components/dashboard_panel.tsx`, `public/compat.ts` | Dashboard renderer and its creation options, dashboard API | dashboard | `DashboardRenderer`, `onApiAvailable`, `getCreationOptions`, `validateLoadedSavedObject`, `getInitialInput`, `setTimeRange`, `isEmbeddedExternally` |
| `public/components/visual.tsx`, `public/lens.ts` | Lens embeddable component, chart events | lens | `EmbeddableComponent`, `onBrushEnd`, `onFilter`, `onTableRowClick`, `navigateToPrefilledEditor`, `hasCompatibleActions` |
| `public/chart_events.ts`, `public/compat.ts` | UI action triggers (click, range, apply filter) | ui_actions, embeddable, data | `VALUE_CLICK_TRIGGER`, `MULTI_VALUE_CLICK_TRIGGER`, `SELECT_RANGE_TRIGGER`, `FILTER_TRIGGER`, `getTrigger`, `executeTriggerActions`, `registerAction`, `registerActionAsync`, `attachAction`, `getTriggerCompatibleActions` |
| `public/plugin.tsx`, `public/compat.ts`, `public/integrations/*` | Header button (`navControls` up to 9.5, `controls.aiButton` from 9.6), panel context menu, Discover doc viewer, index management tab | chrome, ui_actions, unified_doc_viewer, index_management | `navControls`, `registerRight`, `aiButton`, `CONTEXT_MENU_TRIGGER`, `DocViewsRegistry`, `extensionsService` |
| `public/live_panels.ts` | Panel data read from the live dashboard (panels found through the panel notification trigger, the badge trigger from 9.6) | embeddable, ui_actions, expressions, inspector | `PANEL_NOTIFICATION_TRIGGER`, `PANEL_BADGE_TRIGGER`, `getInspectorAdapters`, `dataLoading`, `parentApi` |
| `server/lib/dashboard_builder.ts`, `server/lib/visuals.ts` | Saved object shapes of dashboards, Lens (by value / by reference), data views | dashboard, lens (server migrations) | `panelsJSON`, `embeddableConfig`, `panelRefName`, `formBased`, `textBased`, `adHocDataViews`, `internalReferences` |
| `server/plugin.ts`, `server/routes/*` | Feature privileges, routes with `security.authz`, encrypted saved objects | features, security, encrypted_saved_objects | `registerKibanaFeature`, `requiredPrivileges`, `registerType` |
| `server/lib/kibana_tools.ts`, `kibana_write.ts` | Cases, alerting rules, connectors (as the user) | cases, alerting, actions | `getCasesClientWithRequest`, `getRulesClientWithRequest`, `getActionsClientWithRequest` |
| `server/lib/llm.ts` | Egress allow-list and proxy of connectors | actions | `ensureUriAllowed`, `getProxySettings` |

Known differences, and how the plugin handles them: [docs/kibana-versions.md](../../docs/kibana-versions.md).
A name that disappears here is not always a problem: `public/compat.ts` often handles both forms.
Trigger names were renamed in 9.4, so look at the ids (strings) too, not only at the symbols.
