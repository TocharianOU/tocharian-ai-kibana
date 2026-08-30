# Page awareness

Reference for administrators and developers: what Tocharian AI reads on each Kibana page, and how. Pages that Kibana 9 added or moved are listed in [Kibana versions](kibana-versions.md).

**Principle.** Whatever the user sees on a Kibana page, Tocharian AI sees too, and it can also see what is closely related to the page but not on the screen (why a job stopped, how late a datafeed is, which rule keeps failing, what changed). Someone new to Kibana can open the flyout on a page and ask what it shows.

Everything is read with the current user's own privileges: Tocharian AI never sees an object the user could not open.

The inventory below lists the apps and sub-pages registered in Kibana 8.17 (61 apps, 169 deep links, read from the application registry), plus the detail pages and flyouts inside them. Pages that need no awareness are listed at the end with the reason.

## How Tocharian AI sees a page

| Layer | What | Applies to | Code |
|---|---|---|---|
| **L1 Screen** | Breadcrumbs, page title, selected tab, headings, visible tables (incl. data grids and row headers), stat tiles, callouts and error messages, description lists, form values (never password / token fields), code editors (e.g. Console), open flyouts. Text only, 12,000 characters, sensitive values masked. | Every page | `public/screen.ts` |
| **L2 Search state** | Time range resolved to absolute bounds when asked, the user's time zone, `histogram:barTarget`, query, filters, dashboard control selections and time slider, Security page filters and time range, APM `rangeFrom`/`rangeTo` | Every page | `public/context.ts` |
| **L3 Charts on the page** | The table each chart draws (Lens tables adapter: after formulas, time shifts, post-processing), with total / min / max / average per value column; charts are found through the panel notification trigger on any page that renders panels | Dashboards and every app rendering panels | `public/live_panels.ts` |
| **L4 Page provider** | Data behind the page and related context, loaded as the user (Elasticsearch APIs and searches, Kibana APIs with the user's credentials, rules / cases clients, saved objects), shaped and size-limited per call | Every row of the inventory (route patterns) | `server/lib/page_providers.ts`, `page_objects.ts`, `dashboard_insights.ts` |
| **L5 Read-only API tool** | `read_api`: allow-listed read-only Elasticsearch and Kibana GET APIs, as the user, secrets removed | All pages | `server/lib/readonly_api.ts` |

**What Tocharian AI sees** (inspect icon next to the context in the chat) shows the sections exactly as the model gets them, after masking and the size limit (`POST /internal/tocharian_ai/page_context/preview`; no model call).

**Size limits.** System prompt about 60 000 characters: page sections are cut by priority (screen text first; chart data and the page's own data last). Charts: 24 000 characters, at least 900 per chart. Each provider: 14 000 characters. Older tool results are shortened when the whole conversation exceeds 140 000 characters.

L1 makes every page readable even before it has a provider; L4 makes it correct and complete; L5 covers whatever the page links to.

### L5: read-only API allow-list

Only `GET` (and search-style `POST` that cannot change anything); no endpoint that returns secrets.

- **Elasticsearch:** `_cluster/health`, `_cluster/stats`, `_cluster/allocation/explain`, `_cat/*` (indices, shards, nodes, allocation, thread_pool, pending_tasks, recovery, segments, aliases, templates), `_nodes/stats`, `_nodes/hot_threads`, `<index>/_stats`, `<index>/_settings`, `<index>/_mapping`, `_data_stream`, `_index_template`, `_component_template`, `_ilm/policy`, `<index>/_ilm/explain`, `_ingest/pipeline`, `_snapshot`, `_slm/policy`, `_slm/stats`, `_transform`, `_transform/_stats`, `_rollup/job`, `_ccr/stats`, `_remote/info`, `_enrich/policy`, `_ml/anomaly_detectors` (+ `_stats`, results: buckets, records, influencers, categories, model snapshots), `_ml/datafeeds` (+ `_stats`, `_preview`), `_ml/data_frame/analytics` (+ `_stats`), `_ml/trained_models` (+ `_stats`), `_ml/info`, `_ml/memory/_stats`, `_ml/calendars`, `_ml/filters`, `_inference`, `_watcher/watch` (+ `_stats`), `_tasks`, `_license`, `_xpack/usage`, `_security/_authenticate`, `_security/user/_privileges`, `_migration/deprecations`, `_health_report`.
- **Kibana:** alerting rules and rule types, connectors (without secrets) and connector types, cases, SLOs, synthetics monitors, Fleet agents / policies / packages / data streams, saved objects (find, get), spaces, data views, tags, reporting jobs, maintenance windows, Kibana status, upgrade assistant status, task manager health.
- **Never:** API keys' values, connectors' secrets, user passwords, `_security/api_key` listing of other users, `_nodes/settings`, keystore, `_cluster/settings` with secure settings, encrypted saved objects.

## Inventory

Columns: **User sees** = what the page shows (read through L1–L3). **AI also gets** = related context not on the screen (L4 / L5).

### Analytics

| Page | Route | User sees | AI also gets |
|---|---|---|---|
| Home | `/app/home` | Get started cards, recently viewed | Recently viewed objects resolved to titles and types; which solutions have data |
| Kibana overview | `/app/kibana_overview` | Analytics overview cards, recent | Same as Home |
| Discover | `/app/discover` | Query / ES\|QL, time range, filters, data view, hit count, histogram, document table, field list, open document | ✓ open document fetched by id; data view profile; histogram data; field statistics of the shown fields; the exact query as evidence |
| Discover: saved search | `/app/discover#/view/<id>` | Same, saved title and columns | Saved search definition; which dashboards use it |
| Dashboards: list | `/app/dashboards#/list` | Dashboard titles, descriptions, tags | Panel count, data sources, last updated, owner |
| Dashboard | `/app/dashboards#/view/<id>` | Panels with data, controls, filters, time range | ✓ every panel's definition; ✓ panels re-run with change detection (spikes, drops, shifts, vs previous period); control selections; drilldowns |
| Dashboard: edit mode | `/app/dashboards#/view/<id>?_a=(viewMode:edit)` | Same, unsaved changes | Unsaved panel changes (from the live container) |
| Visualize library | `/app/visualize` | Visualizations list with types | Type, data source, which dashboards use each |
| Visualization editor (legacy, TSVB, Vega, Timelion) | `/app/visualize#/edit/<id>`, `/create` | Editor options and the chart | Its definition (aggs, TSVB series, Vega spec, Timelion expression) and the data it renders (L3) |
| Lens editor | `/app/lens#/edit/<id>`, `/create` | Chart, dimensions, layers, formula, query | Full Lens state (also unsaved), the data shown, the request Lens sends (inspector) |
| Maps: list | `/app/maps` | Maps list | Layers per map, data sources |
| Map | `/app/maps/map/<id>` | Layers, extent, tooltips | Layer definitions, document counts per layer in the current extent and time range, join results |
| Canvas: list / workpad | `/app/canvas#/`, `#/workpad/<id>` | Workpad pages and elements | Element expressions (ES\|QL / SQL / essql) and their data |
| Graph | `/app/graph#/workspace/<id>` | Vertices, connections, selected nodes | Workspace settings, significance terms, the exploration requests |
| Tocharian AI app | `/app/tocharianAi` | Its own conversations and catalog | — |

### Machine Learning (`/app/ml`)

| Page | Route | User sees | AI also gets |
|---|---|---|---|
| Overview | `/overview` | Anomaly detection jobs (status, max anomaly score, latest timestamp), data frame analytics jobs, trained models, nodes summary | All jobs with job state, datafeed state, datafeed lag (latest record vs now), memory status, errors / audit messages, last 24 h highest anomalies per job; DFA progress and errors; model deployment status |
| Anomaly Detection: job list | `/jobs` | Jobs table, expanded job details (config, counts, messages) | Same as above plus model snapshots, calendars and filters used, datafeed preview |
| Anomaly explorer | `/explorer` | Swim lanes, selected cell, anomalies table, influencers, charts | ✓ job, detectors, top anomaly records (for the selected cell); influencers; categorization examples; source data around the anomaly |
| Single metric viewer | `/timeseriesexplorer` | Actual vs typical, model bounds, annotations, forecasts | ✓ job, detector, entity; forecast results; annotations |
| Supplied configurations | `/supplied_configurations` | Preconfigured job groups | Which apply to the user's data (matching indices) |
| Create / clone job wizards | `/jobs/new_job/*` | Wizard step, chosen index, detectors, bucket span | Field cardinality, data range and gaps of the chosen index; estimated model memory; validation messages |
| Data frame analytics: list | `/data_frame_analytics` | Jobs, progress, type | Stats, errors, destination index |
| Results explorer | `/data_frame_analytics/exploration` | Results table, evaluation (confusion matrix, ROC, R²), feature importance | Evaluation metrics computed via `_ml/data_frame/_evaluate`; top influential features |
| Analytics map | `/data_frame_analytics/map` | Job / index / model graph | Lineage with states |
| Trained models | `/trained_models` | Models, deployment state, allocations | Inference stats, pipelines using each model, memory |
| Nodes | `/nodes` | ML nodes and memory | Node memory breakdown, allocations |
| Memory usage | `/memory_usage` | Memory treemap | Biggest consumers, headroom |
| Settings: calendars, filter lists | `/settings*` | Calendars, events, filter items | Jobs using each |
| AIOps: log rate analysis | `/aiops/log_rate_analysis*` | Histogram, baseline / deviation windows, significant items table | The analysis result (significant terms and groups) and its request |
| AIOps: log pattern analysis | `/aiops/log_categorization*` | Patterns with counts | Categories, examples, sparkline data |
| AIOps: change point detection | `/aiops/change_point_detection*` | Change points per split | Change point results (type, p-value, time) |
| Notifications | `/notifications` | ML messages and errors | Full messages grouped by job |
| Data visualizer (index, ES\|QL, file) | `/datavisualizer*`, `/filedatavisualizer` | Field statistics, distributions | Same statistics as evidence; for files: the detected structure and mapping |
| Data drift | `/data_drift*` | Reference vs comparison distributions | Drift scores per field |

### Security (`/app/security`)

| Page | Route | User sees | AI also gets |
|---|---|---|---|
| Dashboards: Overview | `/overview` | Alert trend, events by category, host / network summaries | Alert counts by rule, severity, host, user for the time range; top changes |
| Detection & Response | `/detection_response` | Open alerts by severity, hosts / users by alert severity, recent cases | Same data with rules behind each and case status |
| Kubernetes | `/kubernetes` | Clusters, sessions, process tree | Session details, risky processes |
| Cloud Security Posture | `/cloud_security_posture/dashboard` | Compliance score, failed findings by benchmark | Top failing rules and resources |
| Vulnerability management | `/cloud_security_posture/vulnerability_dashboard` | Vulnerabilities by severity, top images | CVE details, affected resources |
| Entity analytics | `/entity_analytics` | Host / user risk scores, anomalies | Risk score inputs (contributing alerts), trend |
| Data quality | `/data_quality` | ECS compatibility per index | Incompatible fields and examples |
| Alerts | `/alerts` | Alerts table (with the page filters and grouping), trend, counts by rule | Totals per rule / severity / host / user / status for the current filters; rules behind the alerts with last run and errors; ✓ open alert flyout: the alert and the same rule's history |
| Alert flyout (anywhere in Security) | `?flyout=(…)` | Alert details, highlighted fields, correlations, prevalence, entities | ✓ the alert; correlated alerts (same session / ancestry / source event), prevalence of its fields, related cases, entity risk |
| Attack discovery | `/attack_discovery` | Generated attack narratives | The alerts behind each discovery |
| Findings | `/cloud_security_posture/findings` | Misconfigurations and vulnerabilities | Rule details, remediation, resource |
| Cases (list, detail, create, settings) | `/cases*` | Cases table / case activity / settings | ✓ case detail; attached alerts resolved; connector and push status |
| Timelines / templates / timeline | `/timelines*`, timeline flyout | Saved timelines, the open timeline query and events | The timeline query and its results, notes, pinned events |
| Intelligence | `/threat_intelligence/indicators` | Indicators table | Indicator matches in recent events |
| Explore: hosts, all hosts, uncommon processes, anomalies, events, host risk, sessions | `/hosts*` | Host tables and tabs | Per host: OS, last seen, alerts, risk, anomalies; host details page (`/hosts/name/<host>`) and host flyout |
| Explore: network, flows, DNS, HTTP, TLS, anomalies, events | `/network*` | Network tables and map | Top talkers, DNS / HTTP / TLS details; IP details page (`/network/ip/<ip>`) |
| Explore: users, all users, authentications, anomalies, user risk, events | `/users*` | User tables | Per user: auth success / failure, risk, alerts; user details page and flyout |
| Rules: landing, detection rules list | `/rules/landing`, `/rules` | Rules table (status, last run, gaps), monitoring tab | Failing rules with errors, rules with gaps, noisy rules (alert counts), disabled prebuilt rules with updates |
| Rule details | `/rules/id/<id>` | Definition, alerts, exceptions, execution results | ✓ rule and alerts; execution log with errors and durations; exceptions content |
| Add rules / create rule | `/rules/add_rules`, `/rules/create` | Prebuilt rules to install / form | For the form: the query's dry-run result; for add rules: which match the user's data sources |
| Shared exception lists | `/exceptions` | Lists and items | Rules using each list |
| Benchmarks | `/cloud_security_posture/benchmarks` | Benchmark rules | Pass / fail counts |
| MITRE ATT&CK coverage | `/rules_coverage_overview` | Coverage matrix | Gaps by tactic, enabled vs disabled rules per technique |
| Get started | `/get_started` | Onboarding steps | Which data sources are present |
| Manage: endpoints, policies, trusted apps, event filters, host isolation exceptions, blocklist | `/administration/*` | Endpoint list / policy / artifact lists | Endpoint health, policy status, isolation state; artifacts in effect |
| Entity risk score / entity store | `/entity_analytics_management`, `/entity_analytics_entity_store` | Engine status, settings | Engine errors, last run |
| Response actions history | `/administration/response_actions_history` | Actions log | Action results and outputs |
| Container workload protection | `/cloud_defend/policies` | Policies | Policy details |
| Notes | `/administration/notes` | Notes | Linked alerts / timelines |

### Observability

| Page | Route | User sees | AI also gets |
|---|---|---|---|
| Overview | `/app/observability` | Alerts, logs, hosts, APM, uptime summaries | Same numbers with the top contributors and what changed |
| Alerts | `/app/observability/alerts` | Alerts table and summary | Totals per rule / status / group for the filters; rules behind them |
| Alert details | `/app/observability/alerts/<id>` | Alert, chart, related | ✓ alert; the rule's condition evaluated around the alert time; related alerts |
| Rules list / rule details | `/app/observability/alerts/rules*` | Rules, status, history | ✓ rule; execution log, errors |
| Cases | `/app/observability/cases*` | Cases | ✓ as in Security |
| SLOs: list / detail | `/app/slos`, `/app/slos/<id>` | SLOs, status, error budget, burn rate | SLI definition, budget consumption trend, burn-rate alerts, the queries behind the SLI |
| Synthetics: monitors / monitor / certificates | `/app/synthetics*` | Monitor status, history, errors, steps | Failing steps with errors and screenshots metadata, locations, certificate expiry |
| Uptime (legacy): monitors, down monitors, certificates, settings | `/app/uptime*` | Same for legacy uptime | Same |
| Logs Explorer | `/app/observability-logs-explorer` | Log table, query, data source, degraded docs | Query, sample, log level distribution, degraded / ignored fields |
| Logs: stream, anomalies, categories, settings | `/app/logs/*` | Live stream, ML log anomalies and categories | Anomaly jobs and top anomalies; new categories |
| Infrastructure: inventory | `/app/metrics/inventory` | Waffle map of hosts / pods / containers | Metric per node for the chosen metric; outliers |
| Hosts | `/app/metrics/hosts` | Hosts table, KPIs, metric charts; host flyout | ✓ host flyout: CPU, memory, load, disk, logs; process list, alerts per host |
| Metrics explorer | `/app/metrics/explorer` | Chosen metrics and group-by charts | The series and their outliers |
| Asset details | `/app/metrics/detail/<type>/<id>` | Overview, metadata, metrics, processes, logs | ✓ host; for pods / containers the same metrics; metadata |
| Infrastructure settings | `/app/metrics/settings` | Indices, fields | Effective settings |
| Inventory (entities) | `/app/inventory` | Entities by type | Entity health and alerts |
| APM: service inventory / groups | `/app/apm/services`, `/service-groups` | Services with latency, throughput, failure rate, health | Per service: changes vs previous period, alerts, anomaly scores |
| APM: service pages (overview, transactions, dependencies, errors, metrics, infrastructure, service map, logs, alerts) | `/app/apm/services/<name>/*` | Charts and tables per tab | ✓ throughput, latency, failure rate, busiest transactions, top errors; transaction and error group detail; slowest traces, span breakdown |
| APM: traces / trace | `/app/apm/traces*`, `/link-to/trace/<id>` | Trace list / waterfall | The trace's spans, critical path, errors |
| APM: service map / dependencies | `/service-map`, `/dependencies/*` | Map and dependency metrics | Dependency latency / failures and callers |
| APM: storage explorer / settings / tutorial | `/storage-explorer`, `/settings`, `/tutorial` | Storage by service; agent config, anomaly jobs, custom links | Index sizes and retention; effective agent configuration |
| User experience | `/app/ux` | Core web vitals, page load | Same per page / browser / country, changes |
| Exploratory view | `/app/exploratory-view` | Chosen series and chart | The series definitions and data |
| Observability onboarding | `/app/observabilityOnboarding` | Onboarding flows | Which data arrived |
| Observability AI Assistant | `/app/observabilityAIAssistant` | Elastic's own assistant conversations | — (no access to its conversations) |

### Management

| Page | Route | User sees | AI also gets |
|---|---|---|---|
| Stack Management: Index management (indices, data streams, templates, component templates, enrich policies) | `/app/management/data/index_management/*` | Lists; index details tabs (overview, mappings, settings, stats) | ✓ index from the URL; health, shards, size, ILM phase and errors, mapping, settings, which data views and pipelines use it |
| Index lifecycle policies | `/data/index_lifecycle_management` | Policies, linked indices | Indices stuck in a step with the reason (`_ilm/explain`) |
| Data set quality | `/data/data_quality` | Data sets, degraded docs % | Ignored fields and examples |
| Snapshot and restore | `/data/snapshot_restore` | Snapshots, repositories, policies, restore status | Last success / failure per SLM policy and the failure reason |
| Transforms | `/data/transform` | Transforms, state, stats | Failures, checkpoint lag, destination size |
| Rollup jobs | `/data/rollup_jobs` | Jobs | Status and stats |
| Remote clusters / cross-cluster replication | `/data/remote_clusters`, `/data/cross_cluster_replication` | Connections, follower indices | Connection status, replication lag and errors |
| Migrate | `/data/migrate_data` | Data migration | Status |
| Ingest pipelines | `/ingest/ingest_pipelines` | Pipelines and processors | Pipeline stats (failures per processor), simulate results for a sample document |
| Logstash pipelines | `/ingest/pipelines` | Centrally managed pipelines | Definition |
| Rules | `/insightsAndAlerting/triggersActions` | Rules list / rule details | ✓ rule; execution log and errors; failing and noisy rules |
| Connectors | `/insightsAndAlerting/triggersActionsConnectors` | Connectors, event log | Connector run failures (without secrets) |
| Alerts | `/insightsAndAlerting/triggersActionsAlerts` | Alerts across solutions | Totals per rule / status |
| Cases | `/insightsAndAlerting/cases*` | Cases | ✓ case detail |
| Maintenance windows | `/insightsAndAlerting/maintenanceWindows` | Windows, schedules | Which rules they silence now |
| Watcher | `/insightsAndAlerting/watcher` | Watches, history | Last execution results and errors |
| Reporting | `/insightsAndAlerting/reporting` | Report jobs | Failures with reasons |
| Machine Learning (management link) | `/insightsAndAlerting/jobsListLink` | ML job list | As ML job list |
| Users / roles / API keys / role mappings | `/security/*` | Lists, a user's roles, a role's privileges | Effective privileges explained; for API keys: names, owners, expiry only |
| Spaces | `/kibana/spaces` | Spaces, features | Objects per space |
| Files | `/kibana/filesManagement` | Stored files | Size and owner |
| AI assistants settings | `/kibana/aiAssistantManagementSelection`, `observabilityAiAssistantManagement`, `securityAiAssistantManagement` | Settings | — |
| Advanced settings | `/kibana/settings` | Settings and values | Non-default values and what they change |
| Search sessions | `/kibana/search_sessions` | Sessions | Status |
| Tags | `/kibana/tags` | Tags | Tagged objects |
| Saved objects | `/kibana/objects` | Objects list, relationships, inspect | Relationships, broken references |
| Data views | `/kibana/dataViews` | Data views, fields, runtime fields | ✓ data view profile; matching indices, field conflicts |
| Tocharian AI settings | `/kibana/tocharianAi` | Its own settings | — |
| License management | `/stack/license_management` | License type and expiry | Features available |
| Upgrade assistant | `/stack/upgrade_assistant` | Deprecations | Each deprecation with affected indices / settings and the fix |
| Fleet: agents / agent details | `/app/fleet/agents*` | Agents, status, versions, policies | Unhealthy agents with reasons, outdated versions, last check-in |
| Fleet: agent policies / policy | `/app/fleet/policies*` | Policies and integrations | Agents per policy, integration versions, outputs |
| Fleet: enrollment / uninstall tokens | `/enrollment-tokens`, `/uninstall-tokens` | Tokens list | Names and policies only (never the token values) |
| Fleet: data streams | `/data-streams` | Data streams, size, last activity | Stale data streams |
| Fleet: settings | `/settings` | Outputs, Fleet server hosts | Output health |
| Integrations: browse / installed / integration page | `/app/integrations*` | Packages, versions, policies | Installed version vs latest, data streams receiving data |
| Osquery | `/app/osquery*` | Live queries, packs, saved queries, results | The query and its results |
| Stack monitoring | `/app/monitoring*` | Cluster / node / index / Kibana / Logstash / Beats stats, alerts | Same stats with problems first (hot nodes, unassigned shards, rejections) |
| Dev Tools: Console | `/app/dev_tools#/console` | Typed requests and the response | The request in the editor and the last response; explanation of errors |
| Dev Tools: Search profiler, Painless lab, Grok debugger | `#/searchprofiler`, `#/painless_lab`, `#/grokdebugger` | Inputs and outputs | Same, with explanation of slow parts / errors |
| Server status | `/status` | Plugin status | Degraded plugins with reasons |

### Elasticsearch / Search (classic navigation)

| Page | Route | User sees | AI also gets |
|---|---|---|---|
| Overview | `/app/enterprise_search/overview` | Getting started | Cluster summary |
| Content: indices / index detail, connectors, web crawlers | `/app/enterprise_search/content/*` | Indices, documents, connector sync status | Sync errors and history, crawler results |
| Elasticsearch, vector search, semantic search, AI search guides | `/app/enterprise_search/{elasticsearch,vector_search,semantic_search,ai_search}` | Guides | Which inference endpoints / models exist |
| Build: playground, search applications | `/app/enterprise_search/applications/*` | Playground setup, apps | The queries and indices configured |
| Behavioral analytics | `/app/enterprise_search/analytics` | Collections, events | Top queries / clicks |
| Relevance: inference endpoints | `/app/elasticsearch/relevance/inference_endpoints` | Endpoints | Endpoint status and usage |
| Search experiences, App Search, Workplace Search | `/app/enterprise_search/{search_experiences,app_search,workplace_search}` | Legacy products | Engines and their status (if present) |

### Not covered (and why)

| Page | Reason |
|---|---|
| Login, logout, logged out, overwritten session, access agreement, capture URL, space selector | No flyout before sign-in / outside a space |
| User settings (`/security/account`) | Personal profile only |
| Redirect / legacy routes: `r`, `goto`, `kibana` (legacy URL migration), `reportingRedirect`, `siem`, `ingestManager`, `observability-log-explorer`, `last-used-logs-viewer`, `error` | They redirect to a page listed above, which is then covered |

## Other Kibana versions

The inventory is version-specific. For a new Kibana minor version, read the application registry again and compare with this list; new or moved pages get rows here and in the [manual test checklist](development/testing.md).
