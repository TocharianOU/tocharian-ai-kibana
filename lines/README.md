# Code for newer Kibana versions only

One code base serves every supported Kibana version; differences in what Kibana offers are
handled in `public/compat.ts`. A folder here holds the few files that need a Kibana package
older versions do not have, so they cannot even be compiled there.

`line.json` names the first Kibana minor (`from`) and the optional plugins to add to
`kibana.json`. Before a build, `tools/apply_line.py <kibana version>` copies the folders
that apply over the plugin; files with the same name are replaced. The release check does this
itself, on its own copy. Nothing here is part of a build for an older version.
