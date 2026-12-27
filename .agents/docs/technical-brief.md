# Technical Brief

## Operating Model

The system is one Node server that accepts deploys, serves deployed files, and stores optional per-deploy JSON data. The server runs in a Docker container on the owner's NAS behind Nginx Proxy Manager. The container copies only the committed server bundle, so the image installs no runtime packages. The proxy owns the public domain and TLS. The server listens on plain HTTP on an internal port.

The server stores deployed content on a mounted volume, organized by project and then by slug. A deploy uploads a gzipped archive of a directory or a single file. By default, a taken slug receives a unique suffix and the existing deploy stays unchanged. Explicit replacement requires a named slug and replaces all files at that slug, or creates the deploy when the slug is absent. The server normalizes project and slug names into URL-safe segments, generates omitted slugs, and supplies default expiration. The response carries the final path, and the CLI prints the URL from that response.

Deploys are ephemeral. Each deploy carries a hidden metadata file with its deploy time, its expiration time, and its optional viewing password. A deploy with dynamic data also carries a hidden per-deploy JSON data store inside its slug directory. A sweep at server start, and once each hour after, deletes every deploy past its expiration together with its metadata and data store. A deploy may opt out of expiration.

Replacement preserves the existing password and the exact expiration date unless the deploy supplies a new value for that setting. When the deploy supplies an expiration value, the server starts a new countdown from replacement. When the deploy omits expiration, a permanent deploy stays permanent. When the declared resource names and kinds stay unchanged, replacement preserves the live saved data. Declaration order and changed initial data do not affect preservation. If a replacement changes or removes declared resources, or removes dynamic data, the server rejects the replacement and leaves live files unchanged. An explicit data reset overrides that rejection. Replacement retains no previous file versions. When a replacement publishes over saved data, the server moves the previous data store into a hidden backups directory inside the slug directory. Later replacements carry the backups forward, and the backups expire with the deploy. The server offers no restore feature.

A deploy extracts into an unservable staging area. The server prepares metadata and saved data in staging and publishes only after both are ready. Publication uses synchronous filesystem changes, so concurrent requests and deploys cannot observe an incomplete replacement. During replacement, the server reads live metadata and live saved data in the same synchronous turn as the directory swap. This synchronous step preserves writes that committed during upload. If publication fails, the server restores the existing deploy. Concurrent replacements finish in publication order and inherit omitted settings and the latest saved data from the previous publication. Downloads already in progress retain their original files.

## Authentication

- A deploy requires a bearer token. The container environment supplies valid tokens in one comma-separated variable at start. There is no runtime token management.
- A deploy may require one shared viewing password, stored in hidden metadata inside the slug directory. There are no viewer accounts or usernames. Without a valid session or password, browser navigation receives a sign-in page, static asset requests receive a bare text refusal, and data API requests receive a bare JSON refusal. Each refusal points to the served guide.
- Scripts and agents may send the password with HTTP Basic auth on any request to a protected deploy, including data requests. The server ignores the username, sets no cookie, and sends no authentication challenge, so browsers continue to use the sign-in page.
- A valid sign-in sets a signed session cookie scoped to that slug and its password. When the password changes, existing sessions become invalid for both static files and data requests. When a replacement keeps the same password, existing sessions stay valid.
- Sign-in reports an incorrect password in a dismissible toast outside the form. Without JavaScript, the message stays visible and the form still works.
- The session signing key lives only in process memory, so a server restart signs every viewer out and leaves no secret on disk. Credential and token comparisons are timing safe.
- The server never serves hidden files whose names start with a dot. This rule protects stored credentials and per-deploy data stores from direct download.
- All deploys share one origin. Path-scoped session cookies separate normal requests per deploy, while another script on the same origin in an authenticated browser can still request that deploy's files or data.

## Hardening

- The server never executes uploaded content. It extracts archives, parses embedded JSON configuration, serves files or built-in pages, and serves fixed JSON data routes. Responses forbid content-type sniffing.
- After extraction, the server removes every entry that is not a directory or a regular file with one hard link. A deploy cannot plant links that read outside its slug.
- The server caps upload archive size and extracted size while the request streams. Oversized uploads and decompression bombs stop before they fill the volume.
- The server removes uploaded copies of server-owned metadata, data-store, and backup files from staging before it writes its own files. Uploaded files never override server state.
- The server reserves the internal endpoint segment at each deploy root. It routes the public client, the served guide, and deploy-scoped data endpoints before generic sign-in and static handlers.
- Every response for deploy content, including refusals and data, tells shared caches not to store it. A proxy cache that identifies files by URL alone would skip the viewing password and keep files after replacement or expiration. Nginx Proxy Manager's asset cache ignores the standard cache-control header, so the server also sends a vary header that this cache obeys. The public browser client and the served guide stay cacheable.
- Data API responses forbid caching and send no permissive cross-origin headers. Data mutations require JSON request bodies and reject cross-site browser fetch metadata and preflight OPTIONS requests. The server caps request body size, per-deploy store size, and JSON nesting depth.
- On data mutations with request bodies, the server checks deploy existence and credentials before it reads the body. After the body arrives, the server checks live deploy existence, credentials, and stored data synchronously before atomic commit. A slow request cannot bypass credential rotation, replacement, or expiration.
- The host serves a robots rule that forbids all crawling. A file at the data root overrides that rule; a deploy cannot create it.
- The server starts as root only to repair data path ownership, then drops to an unprivileged user before it listens.

## CLI

The deploy client is a TypeScript CLI that follows the MAACS CLI conventions. A plain Node launcher registers tsx and runs the TypeScript entry point. The CLI provides two subcommands: one deploys content, and one prints the repository guide so the guide stays the single documentation source for people, agents, and scripts. The server embeds the same guide at build time, serves it publicly, and links to it from every response. An agent that knows only a page URL can find the guide.

The deploy command archives a directory or a single file with tar. It finishes the archive on disk before it uploads, so an archive failure cannot replace a live deploy. It removes the temporary archive after success or failure. The command reads the host URL and token from environment variables or flags, and a flag wins over its environment variable. The command accepts the project, an optional slug, an optional replacement flag, an optional data-reset flag paired with replacement, an optional viewing password, and an optional expiration period. On success, the command prints only the deploy URL to stdout. The CLI is the only deploy client. Browser pages provide sign-in and Markdown viewing, with no management UI.

Each deploy carries the CLI package version. After token verification, the server compares that version against a hardcoded minimum with semantic version ordering. A missing, invalid, or older version fails before archive extraction. Compatibility uses the deploy endpoint and has no separate negotiation system.

Ready-to-run single-file bundles of the CLI and the server live in the repository and need no runtime package installation. The validation command rebuilds both bundles after checks pass. Tooling does not format, lint, or diff generated bundles, and contributors do not edit them by hand.

A setup script links the CLI from a checkout onto the user's search path. It links the committed bundle by default and links the TypeScript source when given its development flag.

## Markdown Viewing

Browser navigation to a Markdown document opens a viewer. Preview is the default, and the URL records the selected preview or source mode. Both modes offer a download of the original file. Non-browser scripts receive the original text, and explicit source requests bypass the viewer. Authentication and expiration apply to the viewer, source, and download. Sign-in preserves the requested mode.

The viewer fetches the original document and renders it in the browser. Marked parses Markdown, and DOMPurify removes unsafe HTML before display. A content security policy permits only the bundled viewer script. Source mode displays literal text. Relative links and images resolve from the document URL. Section links work with generated heading identifiers and sanitized HTML anchors. The uploaded file stays unchanged.

Tailwind and daisyUI supply a dark green color scheme for the viewer controls and sign-in page, while rendered Markdown uses an independent readable palette. Both pages share fonts, borders, and outline controls. The build embeds styles, browser scripts, and fonts in the server bundle so neither page needs a CDN or external asset service. Sign-in works without JavaScript.

Both pages share the Moon Bunny footer with links to the source repository, privacy policy, and terms. A server setting can hide the footer from both pages without modifying deployed files.

## Dynamic Data

To use dynamic data, a page embeds one JSON configuration script in a single root HTML file and loads the host's shared public browser client. Deploys without that configuration remain static. If more than one root HTML file defines a configuration script, the server rejects the deploy. Secondary pages inside a deploy with dynamic data can load the shared client and access the same deploy store without a second configuration.

At deploy time, the server parses root HTML files with parse5 under scripting-enabled browser rules and does not execute uploaded scripts. Comments, template elements, and noscript blocks match browser lookup. The server validates declared collection and singleton names, initial data, record identifiers, unsafe key restrictions, nesting depth, and store size. The server then writes the normalized store into staging before atomic publication.

The shared browser client and server share one platform-neutral validation and CRUD core bundled into both targets. The client exposes the same asynchronous collection, singleton, snapshot, mount, and refresh surface in two modes:

- Local mode: when a page opens outside the host origin, such as a local file preview, the client reads the embedded configuration into a private in-memory copy. Mutations work during the session, reload restores the embedded data, and nothing writes to disk or browser storage.
- Hosted mode: when a page opens on the client's host origin under a valid project and slug path, the client resolves that deploy's fixed data endpoints from the page path. Saved server data is authoritative after deploy-time initialization. When an API request fails, the client rejects the call and does not fall back to embedded data. The client also inserts a visually hidden note for agents. The note points to the data endpoints and the served guide.

Collections store ordered lists of schemaless JSON records with unique, immutable string identifiers generated when omitted. Singletons store schemaless JSON objects. Updates shallow-merge top-level fields, replace nested values whole, keep null as data, omit undefined values, and remove fields through an explicit deletion marker. The validation layer rejects the unsafe prototype-assignment key and permits ordinary JSON field and resource names.

Runtime mutations read, modify, serialize, flush to a same-directory temporary file, and atomically rename the per-deploy store in one synchronous turn. When a stored file is corrupt, reads and ordinary replacements fail and leave the file unchanged. Only an explicit data reset discards or reinitializes a corrupt store. There is no live synchronization across viewers. A mounted render callback runs again after each successful write. Failed mutations reject and do not run render callbacks. Render errors after a committed write surface separately from the write result.

## Distribution

The CLI npm package contains the standalone bundle, the guide, the license, and package metadata, with no runtime dependencies. The project uses the MIT license. The standalone CLI carries the project license and bundled dependency notices when copied on its own. The package runs outside a checkout and reads its packaged guide. Recommended invocations pin an exact package version, and upgrades are deliberate. CLI publication and server image publication are separate actions.

A server release publishes a container image with a moving latest tag and an immutable commit tag. A named Git release also publishes the matching package-version image tag. An image-only commit keeps its own commit tag and does not move a named release tag. A release runs only from a clean, committed tree. The compose file pulls the published image instead of building, so the NAS needs no checkout. A rollback runs a previous commit tag. The test harness builds the image from the working tree so it verifies current source.

An Unraid container template configures the published server image, persistent storage, and deploy tokens through Unraid's interface while the CLI remains the deploy client and the reverse proxy owns the domain and TLS.

## Testing

One end-to-end harness verifies the host. The harness builds the container, places an nginx proxy with Nginx Proxy Manager's asset cache rules in front of it, deploys fixtures with the CLI, and verifies served responses: token rejection, viewing auth, content types, hidden files, traversal, redirects, slug conflicts, slug normalization, proxy caching, expiration, concurrent deploys, decompression bombs, dropped uploads, and hostile metadata or expiration input. Replacement checks cover complete file replacement, retained settings, unchanged expiration dates, explicit expiration renewal, credential changes, failed uploads, concurrent replacements, and downloads in progress. The harness is sandboxed to localhost behind the proxy and removes containers and networks on exit.

The same harness uses Playwright and Chromium to check Markdown views, URL navigation, original downloads, sign-in, sanitization, relative assets, mobile layout, blocked external requests, and JavaScript-disabled downloads.

The harness also runs dynamic data checks in Chromium and over HTTP. Browser checks cover local file previews, hosted reloads, data shared across browsers, secondary pages, deploy isolation, concurrent mounts, overlapping refreshes, and rejected API errors without fallback. Server checks cover collection and singleton CRUD, nesting depth, key rules, cross-site fetch metadata, proxy host rewrites, viewing auth, credential-rotation races, restarts, in-flight replacement writes, uploaded store removal, contract conflicts, explicit resets, corrupt stores, data backups, Basic auth, the served guide, and expiration. The dynamic data checks also run standalone against the local server bundle without Docker.

Compatibility checks verify version ordering and confirm that rejected clients leave deployed files and metadata unchanged. Upload checks cover local archive failures and direct uploads interrupted near completion without proxy buffering. Package checks verify the packed npm artifact, dependency references, notices, and execution outside the checkout.

## Conventions

- Repository-owned Woof tokens define writing, commit, version, and release conventions. The README introduces common workflows for people and keeps exact operational details for agents.
- Keep standalone UI components and browser assets together. Keep tests, fixtures, and repository automation outside runtime code. Import assets from their source modules, and keep small private helpers near their consumers.
- Dependencies are welcome in the server and CLI because each ships as a committed bundle rebuilt by validation, so no runtime installs packages.
- The CLI follows MAACS conventions: citty commands, a tsx launcher, strict TypeScript, and shared Prettier and ESLint configuration. One validation command formats, lints, typechecks, and rebuilds bundles.
- Keep input validation at trust boundaries. Token checks, path segment validation, dotfile blocking, deploy-scoped auth checks, and store validation are not simplification targets.
