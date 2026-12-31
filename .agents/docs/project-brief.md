# Project Brief

## Purpose

burrow is a self-hosted host for static sites, built for personal use. The owner and coding agents publish static content programmatically and share it at a URL, such as build reports, demos, and one-off pages. Static pages may use optional dynamic data, a per-deploy JSON store, for task status, toggles, and item order. Data-heavy reports may include a SQLite database that the page reads and changes with SQL. Deploys are ephemeral by design, so the server deletes expired files and saved data automatically.

## Vocabulary

- Project: the first URL path segment. A project groups related deploys.
- Slug: the second URL path segment. A slug identifies one deploy. When the deployer omits a slug, the server generates a random UUID.
- Deploy: the upload of a directory or a single static file to one project and slug. By default, a taken slug receives a unique suffix and the existing deploy stays unchanged. Explicit replacement publishes all new files at the same slug and removes old files. Replacement retains no previous versions. Each deploy expires after 30 days by default, and the server deletes expired deploys together with their saved data. A deploy may opt out of expiration.
- Dynamic data: optional JSON data that belongs to one deploy. Pages read and change the data through the shared browser client.
- Database: an optional SQLite file that belongs to one deploy. Pages send SQL to it through the same client.
- Saved data: the dynamic data and the database of one deploy.
- Backup: a copy of the saved data that a replacement keeps. Backups belong to the deploy and expire with it.
- Maintenance: a temporary state in which one deploy shows a notice and refuses all requests from pages. A deployer uses it to replace a database without the loss of new changes.

## Boundaries

- One domain serves every deploy, addressed by path. The host does not support subdomains. Because deploys share one origin, path-scoped sessions do not isolate one deploy's JavaScript from another deploy in an authenticated browser.
- The host serves static files and optional per-deploy saved data. The host does not build deploys or execute uploaded code on the server. A page that needs a database sends its own SQL. A browser viewer displays Markdown and leaves uploaded files unchanged.
- A deploy requires a bearer token. A deploy may require one shared password to protect both its files and its saved data. Viewers enter the password without a username. Scripts and agents may send the same password with HTTP Basic auth.
- This is a personal tool, not a product. There are no field schemas, migrations, global shared databases, local preview servers, browser storage fallbacks, live synchronization, revisions, rollbacks, analytics, teams, plans, or account management.

## Direction

Simplicity is the durable constraint. The owner adds a capability only for a concrete personal need. The smallest version that works is the correct version.
