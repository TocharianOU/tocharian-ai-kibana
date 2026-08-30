# Security

Please do not report security problems in public issues.

Report them privately through GitHub: **Security** tab of this repository → **Report a vulnerability**. Include the plugin version, the Kibana version and the steps to reproduce. We answer within five working days and publish a fixed release and an advisory once a fix is ready.

Supported: the latest release. Fixes are not back-ported to older plugin versions.

What counts, for example:

- a query or API call that changes data although the plugin is in read-only mode, or a change made without the user's confirmation;
- a user reading data, conversations or profiles they have no privileges for;
- masked values reaching the model, the answer or the activity records unmasked;
- the model API key or other secrets readable by users or written to logs;
- a way around the license checks.

Answers that are wrong, and models that ignore instructions, are not security problems; open a normal issue for them.
