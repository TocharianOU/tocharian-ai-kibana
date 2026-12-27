# Changelog

All notable changes to Tocharian AI for Kibana are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the plugin uses [semantic versioning](https://semver.org/).

## [1.0.5] - 2026-12-27

### Changed

- **Every feature is free.** Sensitive data masking, the read-write limits (which roles can use read-write mode and what it can change) and the built-in audit and usage dashboards no longer need a license or the trial. There is no license key and nothing to activate.
- The settings page has no License block any more, and nothing in the plugin is marked as needing a license.
- The sensitivity column and the "only sensitive fields" filter of the data catalog are always shown.

### Removed

- License files, the 30-day trial and the usage report, with their API routes (`/internal/tocharian_ai/license*`). A license or trial installed with 1.0.4 or earlier is ignored; its saved object type stays registered, so Kibana starts as before.

The same 108 Kibana versions as 1.0.4, 8.17.0 to 9.6.0.

## [1.0.4] - 2026-12-26

### Fixed

- A table written right under a line of text, without a blank line between them, showed as raw `| a | b |` text in the answer. It now shows as a table.
- **Open in Discover** on an ES|QL evidence opened Discover with its default time range (often the last 15 minutes), so Discover showed other numbers than the evidence. It now opens with the time range the query ran with, or a wide one when the query sets its own.
- A line the model marked as not supported in bold (`**UNSUPPORTED:** ...`) showed as plain text instead of a warning.

The same 108 Kibana versions as 1.0.3, 8.17.0 to 9.6.0.

## [1.0.3] - 2026-12-24

### Added

- **Kibana 9.6.0, 8.19.27, 9.5.8 and 9.5.9** (4 versions). A release now has one zip for each Kibana patch from 8.17.0 to 9.6.0, 108 versions.

### Changed

- Kibana 9.6 has no `chrome.navControls`: the header button is registered with `chrome.controls.aiButton` there, next to Kibana's own AI assistants.
- Kibana 9.6 has no panel notification trigger: the live charts of a page are found through the panel badge trigger there.
- EUI 123 (Kibana 9.6) dropped the old names of renamed icons, which drew as empty icons. Renamed icons now use the name this Kibana's EUI knows.

### Fixed

- The button that lifts the read-write limits in the settings had an empty icon in every Kibana version.

Apart from that icon, the plugin works on Kibana 8.17.0 to 9.5.7 as in 1.0.2; upgrading is optional there.

## [1.0.2] - 2026-12-13

### Fixed

- When the model asked the read-only API tool for a path that is not on the allow-list, the answer could report it as a missing permission, for example "cannot list spaces". The tool now says the path is wrong and names the closest allowed paths, such as `api/spaces/space`, so the model retries; only a 401 or 403 from Kibana or Elasticsearch is reported as **No permission**. The tool description also names the paths for spaces, data views, saved objects, connectors, cases and Fleet agents.

## [1.0.1] - 2026-12-05

### Added

- **Kibana 8.19.21 to 8.19.26, 9.4.6 to 9.4.10 and 9.5.3 to 9.5.7** (16 versions). A release now has one zip for each Kibana patch from 8.17.0 to 9.5.7, 104 versions.

### Changed

- The build and the release check install pnpm when the Kibana source uses it (8.19.22, 9.4.8, 9.5.5 and later patches).

The plugin itself is unchanged. On a Kibana version that 1.0.0 already had, upgrading is optional.

## [1.0.0] - 2026-08-30

First public release.

### Added

- **Questions in plain language** about Elasticsearch data, answered with evidence: the exact ES|QL or Query DSL query, its hit count and its result table. Queries run as the signed-in user, with their own privileges.
- **Entry points:** the Tocharian AI app, a header button and flyout on every Kibana page, a dashboard panel action, a Discover document tab and an Index Management tab.
- **Page awareness** in five layers: the text on screen, the search state (time range, time zone, query, filters, controls), the data every chart on the page draws, the data behind the page loaded with the user's privileges, and a read-only API tool. **What Tocharian AI sees** shows exactly what the model receives.
- **Dashboard insights:** dashboard panels are re-run with the same time range, filters and controls to find spikes, drops, level shifts and changes against the previous period.
- **Charts in answers:** a panel of an existing dashboard, rendered by Kibana's dashboard renderer, or a temporary Lens chart of an evidence query. **Open in Lens** saves it. Up to four charts per answer.
- **Conversations** that run on the Kibana server and continue when the page is closed; edit a question and ask again, regenerate the last answer.
- **Background investigations** with more steps and a structured report, and a notification when they are done.
- **Data catalog:** a profile of each dataset (purpose, field meanings, values, time range), synced with data view field descriptions and, optionally, mapping `_meta.description`.
- **Knowledge:** notes and field meanings for everyone, a space or one user, proposed by the model and confirmed by people.
- **Models:** any endpoint with the OpenAI or Anthropic API, including local models. Several saved models, a default and a fallback, per-model proxy, TLS and headers, encrypted API keys, and prices for cost figures.
- **Investigations API** (`POST` and `GET /api/tocharian_ai/investigations`) for scripts and alerting rules.
- **Elastic Workflows step** `tocharian-ai.investigate` on Kibana 9.5 and later.
- **Activity records** in the Kibana log and the `.kibana-tocharian-ai-audit` data stream, with question text as full text, fingerprint or not at all.
- **Sensitive data masking** (licensed): field sensitivity rules and a content scan replace values with code names before anything reaches the model; real values are restored for queries and answers.
- **Read-write mode**, in every edition: proposals for documents, dashboards, cases, alerts, alerting rules and security detection rules, each run only after the user confirms it, with the user's privileges. An administrator turns it on.
- **Read-write controls** (licensed): limit read-write mode to some Elasticsearch roles and to some kinds of change.
- **Built-in audit and usage dashboards** (licensed).
- **Licensing:** offline-verified license files, a 30-day trial per Elasticsearch cluster, a 14-day grace period, and a usage report you export yourself.
- **Kibana 8.17.0 to 9.5.2:** one zip per Kibana patch, 88 versions, each with its checksum in `SHA256SUMS` and `manifest.json`.

[1.0.5]: https://github.com/TocharianOU/tocharian-ai-kibana/releases/tag/v1.0.5
[1.0.4]: https://github.com/TocharianOU/tocharian-ai-kibana/releases/tag/v1.0.4
[1.0.3]: https://github.com/TocharianOU/tocharian-ai-kibana/releases/tag/v1.0.3
[1.0.2]: https://github.com/TocharianOU/tocharian-ai-kibana/releases/tag/v1.0.2
[1.0.1]: https://github.com/TocharianOU/tocharian-ai-kibana/releases/tag/v1.0.1
[1.0.0]: https://github.com/TocharianOU/tocharian-ai-kibana/releases/tag/v1.0.0
