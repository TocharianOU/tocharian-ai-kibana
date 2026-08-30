# Contributing

Issues and pull requests are welcome.

- **Bugs:** open an issue with the plugin version, the Kibana version, what you asked or did, what happened and the relevant Kibana log lines (`plugins.tocharianAi`). Remove data, host names and keys you do not want to publish.
- **Pull requests:** keep them small and about one thing. One code base serves every supported Kibana version: put version differences in `public/compat.ts` (prefer feature detection over version checks) or, for code that exists for one minor only, in `lines/<minor>/`. See [docs/kibana-versions.md](docs/kibana-versions.md).
- **Checks:** every pull request runs the static checks and the release check of the primary Kibana version (type check, unit tests, build, API and browser checks on a running Kibana). How to run them yourself: [tools/tests/README.md](tools/tests/README.md).
- **UI text** is English.
- **License:** by sending a pull request you agree that your contribution is licensed under the Elastic License 2.0, like the rest of this repository.
