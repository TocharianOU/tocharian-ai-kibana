# Tocharian AI for Kibana

Ask your Elasticsearch data questions in plain language, inside Kibana, and get answers you can check: every answer comes with the exact query that ran, the hit count and the result table.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-flyout.dark.png">
  <img alt="Tocharian AI open beside the [Logs] Web Traffic dashboard, answering which destination countries received the most error requests, with a bar chart and its evidence" src="docs/images/dashboard-flyout.light.png" width="880">
</picture>

## What it does

- **Answers with evidence.** Facts in an answer cite their evidence. Open it to see the query, the hits and the rows, or open the query in Discover.
- **Knows the page you are on.** From any Kibana page, it reads what the screen shows, the time range and filters, the data behind every chart, and related objects such as ML jobs, rules or alerts.
- **Shows charts.** It puts a panel of an existing dashboard into the answer, or draws a temporary Lens chart of its own evidence.
- **Learns your data.** A profile of each dataset (purpose, fields, values, time range, sensitive fields) and knowledge your team adds.
- **Keeps your rules.** Queries run as the signed-in user, so people only see what their privileges allow. Sensitive values are masked before the model sees them. Nothing changes until a user confirms it.
- **Works with your model.** Any endpoint that speaks the OpenAI or Anthropic API: hosted services, or a local model that never leaves your network.

It runs entirely inside Kibana. The only outbound call is to the model you configure.

## Supported versions

Kibana **8.17.0 to 9.5.2**, every patch, self-managed (tarball, package, Docker or ECK). A plugin loads only into the exact Kibana version it was built for, so each release has one zip per Kibana version. Elastic Cloud Hosted and Serverless do not allow plugins.

## Quick start

1. Download `tocharianAi-<version>-kibana-<your Kibana version>.zip` from [Releases](../../releases).
2. Install it and restart Kibana:

   ```bash
   bin/kibana-plugin install file:///path/to/tocharianAi-1.0.0-kibana-9.5.2.zip
   ```

3. In **Stack Management → Kibana → Tocharian AI**, add a model, then ask your first question.

The full walkthrough, including the encryption key and sample data, is in [Get started](docs/getting-started.md).

## Editions

| | Free | With a license |
|---|---|---|
| Questions, evidence, charts, page awareness, data catalog, knowledge, background investigations, API | ✓ | ✓ |
| Read-write mode: confirmed changes to documents, dashboards, cases, alerts and rules | ✓ | ✓ |
| Activity records | ✓ | ✓ |
| Sensitive data masking | | ✓ |
| Read-write controls: which roles can use read-write mode, and what it can change | | ✓ |
| Built-in audit and usage dashboards | | ✓ |

Licenses are files verified offline inside Kibana. A 30-day trial starts from the settings page.

## Documentation

| | |
|---|---|
| [Get started](docs/getting-started.md) | Install, connect a model, ask the first question |
| [User guide](docs/user-guide.md) | Asking, evidence, charts, conversations, investigations, confirming changes |
| [Administrator guide](docs/admin-guide.md) | Settings, privileges, models, masking, license, storage, upgrade |
| [Security and privacy](docs/security-privacy.md) | What the model sees, masking, privileges, audit |
| [API](docs/api.md) | Investigations from alerting rules, Elastic Workflows and scripts |
| [Page awareness](docs/page-awareness.md) | What is read on each Kibana page |
| [Kibana versions](docs/kibana-versions.md) | Differences between supported versions |
| [Troubleshooting](docs/troubleshooting.md) | Symptoms, causes and fixes |
| [Changelog](CHANGELOG.md) | What changed in each release |

Building, testing and releasing: [docs/development](docs/development/building.md).

## License

Copyright 2026 Tocharian OÜ. Licensed under the [Elastic License 2.0](LICENSE): free to use, modify and run in your own environment. You may not offer it to third parties as a hosted or managed service, or remove or circumvent the license key functionality. The Tocharian name and logo are not licensed. Third-party material: [NOTICE](NOTICE).

For support, guaranteed updates for new Kibana versions and commercial terms, contact Tocharian OÜ.

Elastic, Elasticsearch and Kibana are trademarks of Elasticsearch B.V. This project is not affiliated with or endorsed by Elasticsearch B.V.

Security issues: [SECURITY.md](SECURITY.md). Issues and pull requests: [CONTRIBUTING.md](CONTRIBUTING.md).
