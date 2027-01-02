<h1 align="center">Burrow</h1>
<p align="center">A temporary home for static sites.</p>

<p align="center">
  <img width="240" height="240" alt="Burrow artwork" src="https://github.com/user-attachments/assets/51d56bc8-7667-4de2-9b37-b563ca9cb270" />
</p>

I wanted a simple way to share the sites my agents build. Something I could put online without giving every throwaway project a permanent home.

Burrow is a small self-hosted server for static sites. Its CLI uploads a site or any other static files and gives you a URL. Deploys expire after 30 days by default. You choose how long they stay.

### Deploy with Burrow

Run the CLI yourself or ask your agent to publish a site:

<img src=".github/assets/readme/publish-site.jpg" alt="you: Publish the site in ./dist with Burrow. agent: runs burrow deploy ./dist --project burrow --slug launch and returns https://static.example.com/burrow/launch/. The site stays online for 30 days.">

Burrow also gives Markdown a readable preview and can put a sign-in page in front of any deploy.

| Markdown preview | Password protection |
| :-: | :-: |
| ![Burrow viewing formatted Markdown](.github/assets/readme/markdown-preview.jpg) | ![Burrow sign-in form](.github/assets/readme/sign-in.jpg) |

### Add a password

If the site isn't public yet, put a password in front of it. Your agent protects the existing link, and visitors enter that password to open it.

<img src=".github/assets/readme/protect-site.jpg" alt="you: Make that site private using the password launch-demo. agent: runs burrow deploy ./dist --project burrow --slug launch --replace --password launch-demo and returns https://static.example.com/burrow/launch/. Visitors now enter that password.">

### Update the site, keep the link

Build the updated site, then ask your agent to replace the deployed version. Everyone keeps using the same URL.

<img src=".github/assets/readme/replace-site.jpg" alt="you: The updated site is in ./dist; replace the version at that link. agent: runs burrow deploy ./dist --project burrow --slug launch --replace and returns https://static.example.com/burrow/launch/. The login and original expiry stay unchanged.">

Replacement swaps all files in that deploy. The login and exact expiration date stay unchanged unless you supply new settings.

### Choose how long it stays

New deploys last 30 days by default. If you still need the site, ask for a fresh countdown. Or keep it permanently.

<img src=".github/assets/readme/expiry-site.jpg" alt="you: Keep the site for another 30 days. agent: runs burrow deploy ./dist --project burrow --slug launch --replace --expires 30; the countdown restarts and the login stays unchanged. you: Keep it permanently instead. agent: runs the same command with --expires 0; the deploy no longer expires. Both commands return https://static.example.com/burrow/launch/.">

### Add dynamic data

Some pages need to change after you deploy them, like a report where people check off tasks or a form that collects answers. Ask your agent to add [dynamic data](#dynamic-data). Burrow saves the changes with the deploy and shares them with everyone who can open the page. There's no database or backend to set up. Agents can read and update the data directly too, even behind a password.

A report with a lot of data can bring its own [SQLite database](#sqlite-databases) instead. Deploy the page and the database file together, and the page reads and changes it with SQL.

### See what's online

A few weeks in, you lose track of what you've put up. Ask your agent what's on your server, when each site expires, and whether it saves any data.

<img src=".github/assets/readme/list-sites.jpg" alt="you: What do I have on Burrow right now? agent: runs burrow list and reports two sites. Launch plan at https://static.example.com/burrow/launch/ has a password and stays online for good. Coverage report at https://static.example.com/ci/pr-123/ is public and gone on January 8. you: Does the launch plan save anything? agent: runs burrow info --project burrow --slug launch and answers yes, the changes people make on the page, at https://static.example.com/burrow/launch/_burrow/data.">

## CLI

Needs Node.js 22 or later and `tar`. Run the CLI through an exact npm version:

```sh
npx --yes @mnbny/burrow@0.4.0 readme
```

Working with an agent? Give it this prompt:

```text
Run npx --yes @mnbny/burrow@0.4.0 readme and help me set up Burrow.
```

Once your [server](#server) is running, configure its URL and a deploy token:

```sh
export BURROW_HOST=https://static.example.com
export BURROW_TOKEN=your-deploy-token
npx --yes @mnbny/burrow@0.4.0 deploy ./dist --project burrow --slug launch
```

The examples below use `burrow` as shorthand for `npx --yes @mnbny/burrow@0.4.0`.

To run from a checkout, link the bundled CLI and put `~/.local/bin` on your `PATH`:

```sh
git clone git@github.com:mnbny/burrow.git
cd burrow
node cli/setup.mjs
```

### burrow deploy

Ships a directory or a single file to the server, then prints the URL and nothing else, so a script can capture it. If the slug is taken, the server picks a new one unless you pass `--replace`. Trust the printed URL over the slug you asked for.

Everything serves from one domain as `/{project}/{slug}/`.

| Flag | Required | Description |
| --- | :-: | --- |
| `--project` | ✔ | First URL path segment. |
| `--slug` |  | Second URL path segment. Default: a random UUID. |
| `--replace` |  | Replace all files at `--slug`, or create it if absent. Requires `--slug`. |
| `--reset-data` | — | Discard saved JSON data and initialize from the new HTML. Requires `--replace`. |
| `--db` | — | SQLite file that the page can use. See [SQLite databases](#sqlite-databases). |
| `--password` | — | Password required to view this deploy. Preserved on replacement when omitted. |
| `--expires` |  | Days from this deploy until deletion. `0` keeps it forever. Default: 30 for a new deploy; the existing expiration date stays unchanged on replacement when omitted. |
| `--host` | ✔\* | Server URL. |
| `--token` | ✔\* | A deploy token. |

\* The `BURROW_HOST` and `BURROW_TOKEN` env vars satisfy these; a flag wins when both are set.

The server slugifies names: `"My Report"` becomes `my-report`. A deployed `index.html` serves at the slug root; any other single file serves at its own name.

A protected deploy asks for a password. A correct password sets a cookie for that deploy only, good for 30 days on that device. A server restart or a change to that deploy's password signs viewers out. Browsers, including headless ones, sign in through the password page.

Scripts and agents can instead send the password with each request using HTTP Basic auth. Burrow ignores the username:

```sh
curl -u :launch-demo https://static.example.com/burrow/launch/
```

Existing protected deploys keep their current password. Upgrade the server before the CLI. A server that is too old for `--password` or `--db` refuses the deploy.

```sh
# password-protected, gone in 7 days
burrow deploy ./coverage --project ci --slug pr-123 --password secret --expires 7

# a single file, kept forever
burrow deploy report.html --project docs --expires 0
```

To update a deploy at the same URL, use an explicit slug and `--replace`:

```sh
burrow deploy ./dist --project burrow --slug launch --replace
```

The same command creates the deploy if it does not exist. Replacement removes all old files, including files absent from the new upload. For a single file, keep its filename unchanged to preserve the full URL. A failed upload leaves the existing deploy intact. There is no version history or rollback.

When you omit `--expires`, replacement preserves the existing expiration date; permanent deploys stay permanent. A 30-day deploy replaced after 15 days still has 15 days left. Supply `--expires 30` to start a new 30-day countdown from replacement.

When you omit a password, replacement preserves the existing one. Supply `--password` to change it. Empty passwords, line breaks, and trailing spaces or tabs are rejected. Content updates retain existing viewer sessions unless the password changes.

For a deploy that already uses [dynamic data](#dynamic-data), `--replace` keeps saved data and ignores new embedded defaults. Adding, removing, or changing collection/singleton declarations, or removing the config, requires `--replace --reset-data`; otherwise the live deploy stays unchanged. Declaration order and record fields do not count as contract changes. The reset flag also works when declarations are unchanged.

### burrow list

Lists every deploy on the server, newest first. It needs the deploy token.

```text
URL                                        TITLE            DEPLOYED    EXPIRES     PASSWORD  DATA
https://static.example.com/ci/pr-123/      Coverage report  2027-01-01  2027-01-08  no        -
https://static.example.com/burrow/launch/  Launch plan      2026-12-20  never       yes       JSON, SQL
```

The title comes from the page's HTML. A single file without one shows its name. `DATA` says what the deploy saves: [JSON](#dynamic-data), a [SQLite database](#sqlite-databases), or both. A deploy in [maintenance](#burrow-maintenance) says so at the end of its line.

### burrow info

Shows one deploy, with links to its data and its number of [backups](#burrow-backups).

```sh
burrow info --project burrow --slug launch
```

```text
URL          https://static.example.com/burrow/launch/
Title        Launch plan
Deployed     2026-12-20
Expires      never
Password     yes
Maintenance  off
JSON data    https://static.example.com/burrow/launch/_burrow/data (0.9 KB)
SQL          https://static.example.com/burrow/launch/_burrow/sql (2.1 MB)
Backups      4
```

The JSON link opens the saved data. If the page has a password, sign in there first. The SQL link is for [queries](#queries), so a browser only shows the database version. Neither command shows the password.

### burrow backups

Lists the backups of a deploy's saved data, newest first. The server makes one on every `--replace`, for both JSON data and a database, so you don't need to save a copy first. Backups are deleted with the deploy.

```sh
burrow backups --project burrow --slug launch
```

### burrow pull

Downloads a deploy's saved data to a file. It needs the deploy token, not the deploy's password.

```sh
burrow pull data.json --project burrow --slug launch
burrow pull live.sqlite --db --project burrow --slug launch
burrow pull old.json --backup 2026-12-30T18-04-11.204Z-replace-1a2b3c4d.json --project burrow --slug launch
```

| Flag       | Description                                                       |
| ---------- | ----------------------------------------------------------------- |
| `--db`     | Download the SQLite database instead of the JSON data.            |
| `--backup` | Download this backup instead. Takes a name from `burrow backups`. |
| `--force`  | Overwrite the file if it exists.                                  |

There is no restore command. To recover JSON data, write the old records back through the [data API](#access-and-limits). To recover a database, [replace it](#replacing-the-database) with the backup.

### burrow maintenance

`burrow maintenance on` shows visitors a notice instead of the page. Its files and data refuse every request, and calls from pages that are already open reject with the code `MAINTENANCE`. `burrow pull` and `burrow backups` still work. `burrow maintenance off` brings the page back, and so does the next successful deploy to that slug.

```sh
burrow maintenance on --project burrow --slug launch
```

### burrow readme

Prints this guide. Working with an agent? Tell it to run `burrow readme` and it has everything it needs.

Each server also serves the guide for its own version at `/_burrow/readme`. Every response links there with a `Link: </_burrow/readme>; rel="help"` header, so an agent with only a page URL can find it.

## Markdown

Open a deployed `.md` or `.markdown` file in a browser to read it in the built-in viewer. Preview is the default. The **Preview / Raw** toggle updates the URL, so shared links, refreshes, and browser history preserve the selected mode. A separate **Download** button in both modes saves the original file.

| URL suffix               | Result                                             |
| ------------------------ | -------------------------------------------------- |
| None, or `?view=preview` | Formatted preview in a browser.                    |
| `?view=raw`              | Original source inside the viewer.                 |
| `?raw=1`                 | Original source as plain text, without the viewer. |
| `?download=1`            | Download the original file.                        |

Scripts that do not request `text/html` receive the original Markdown. The viewer supports tables, task lists, fenced code blocks, and links to document sections. Relative links and images resolve from the document URL; deploy their assets in the same directory structure. The deploy's password protects all modes and downloads.

Markdown previews sanitize embedded HTML and leave the uploaded file unchanged.

## Dynamic data

Add a `burrow-config` JSON block to one root HTML file and load the client from your Burrow instance. Collections hold lists of JSON records; singletons hold one object. For more than a few megabytes, or data you want to query, use a [SQLite database](#sqlite-databases). This example saves a task's status:

```html
<!doctype html>
<title>Launch checklist</title>
<button id="task" disabled>Loading task…</button>
<p id="error" role="alert"></p>
<script id="burrow-config" type="application/json">
  {
    "collections": ["tasks"],
    "data": { "tasks": [{ "id": "review", "done": false }] }
  }
</script>
<script src="https://static.example.com/_burrow/client.js"></script>
<script>
  const button = document.getElementById('task')
  const showError = error => {
    document.getElementById('error').textContent = error.message
  }
  burrow
    .mount(({ tasks }) => {
      const task = tasks[0]
      button.textContent = task.done ? 'Report reviewed. Undo?' : 'Mark report reviewed'
      button.disabled = false
      button.onclick = () => burrow.collection('tasks').update(task.id, { done: !task.done }).catch(showError)
    })
    .catch(showError)
</script>
```

Replace the example host with your instance's URL.

### Config

The config is inline JSON in `<script id="burrow-config" type="application/json">`. It accepts `collections`, `singletons`, and `data`, all optional. `data` holds each resource's embedded data, the values it starts with. Omitted collections start as `[]`, singletons as `{}`. For example, `"singletons": ["settings"]` declares an object that can start with `"settings": {"sort": "manual"}` in `data`. Records have no field schema.

Resource names must be unique, start with a letter or digit, and contain only letters, digits, `_`, or `-` (up to 64 characters). Records without an `id` get a random UUID. Supplied IDs must be unique, trimmed strings of 1–128 characters without slashes, backslashes, or control characters; `.` and `..` are invalid IDs. In local mode, generated IDs change on every load.

Only one `.html` file at the top level of the upload may declare the config. Other hosted pages in the same deploy can use the client without a config of their own. Without a config there is no data store. Unknown config keys, undeclared resources in `data`, and `__proto__` keys are rejected. Changing declarations on an existing deploy follows the [replacement rules](#burrow-deploy).

### Local and hosted

`burrow.mode` is `'hosted'` when the Burrow instance that served `client.js` also serves the page under `/{project}/{slug}/`. Everything else is `'local'`, including `file://` pages and local dev servers. Local mode needs an absolute client URL.

Local mode reads the page's config on first use and keeps the data in memory. Edits last until reload, which restores the embedded data. The client still loads from your instance, so it must be reachable.

Hosted mode uses the deploy's saved data, which the server initialized from the embedded data at deploy time. The client ignores the page's config. Every call is a request, with no client cache. Failed requests reject without falling back to local data.

In hosted mode, the client also adds a visually hidden note for agents at the start of the page body. It points to the data API, says `fetch()` works from the page, and links to this guide.

### Client calls

Reads and writes return promises. Reads resolve to copies. Collections keep insertion order, and no call moves a record.

| Call | Behavior |
| --- | --- |
| `burrow.collection(name)` | `list()`, `get(id)`, `create(record)`, `update(id, patch)`, `delete(id)`. `get` resolves to `null` for a missing record. `create` and `update` resolve to the saved record; `delete` resolves with no value. `update` and `delete` reject a missing record; `create` rejects an existing ID. |
| `burrow.singleton(name)` | `get()`, `update(patch)`. `update` resolves to the saved object. |
| `burrow.snapshot()` | Resolves to every resource keyed by name. |
| `burrow.mount(render)` | Waits for the DOM, calls `render(snapshot)`, then calls it again after every successful write or `refresh()`. Resolves to an unmount function. |
| `burrow.refresh()` | Loads a snapshot, calls mounted renderers, and resolves to the snapshot. |
| `burrow.mode` | `'local'` or `'hosted'`. |
| `burrow.DELETE` | Patch value that removes a field. |

### Saving and rendering

Updates merge supplied top-level fields. Omitted fields stay unchanged; nested values are replaced whole. `null` is data, `undefined` is omitted, and `burrow.DELETE` removes a field. Updates cannot change or delete an ID.

```js
await burrow.collection('tasks').update('review', { done: true, note: burrow.DELETE })
```

The server applies writes one at a time, in arrival order. When two viewers change the same field, the last write wins; changes to different fields both stay. Writes sent at the same time can arrive in either order.

After a successful write, the client loads a new snapshot and calls every mounted renderer with it. The write resolves after those renders finish. Locally, the write and its renders complete before the browser paints. Without mounted renderers, a write skips the snapshot. A refresh or render failure after a successful write is reported separately, and the write still resolves. Failed writes reject without calling renderers.

There is no live sync. Other viewers see changes when they reload or load a new snapshot.

Rejections carry a `status` and a `code`. Invalid input rejects with status 400. A network failure rejects with the browser's own error.

| Code | Status | Meaning |
| --- | --- | --- |
| `AUTH_REQUIRED` | 401 | No valid sign-in or password was sent. In a browser, reloading shows the password page. |
| `RECORD_NOT_FOUND` | 404 | The record does not exist, for example after another viewer deleted it. |
| `COLLECTION_NOT_FOUND`, `SINGLETON_NOT_FOUND` | 404 | The config does not declare that name. |
| `DEPLOY_NOT_FOUND` | 404 | The deploy expired or was removed. |
| `DUPLICATE_ID` | 409 | `create` used an existing ID. |
| `BODY_TOO_LARGE` | 413 | The write request exceeds 256 KiB. |
| `STORE_TOO_LARGE` | 413 | The write would push saved data past 5 MiB. |
| `MAINTENANCE` | 503 | The deploy is in [maintenance](#burrow-maintenance). |

### Access and limits

Data belongs to the deploy, survives restarts, follows the [replacement rules](#burrow-deploy), and expires with its files. The deploy's password also protects its data. Without a password, anyone with the URL can read and change data, including through scripts outside the browser. Deploys share one origin, so another page on that origin can use an already-authorized browser session.

Scripts can call the same endpoints as the client. `{base}` is `/{project}/{slug}/_burrow/data`. Send write bodies as JSON with `Content-Type: application/json`. Responses are JSON; errors return `error` and `code` with the status above.

| Path                             | Methods                                        |
| -------------------------------- | ---------------------------------------------- |
| `{base}`                         | `GET` snapshot.                                |
| `{base}/collections/{name}`      | `GET` list, `POST` create.                     |
| `{base}/collections/{name}/{id}` | `GET` record, `PATCH` update, `DELETE` delete. |
| `{base}/singletons/{name}`       | `GET` object, `PATCH` update.                  |

For a protected deploy, send the password with [Basic auth](#burrow-deploy):

```sh
curl -u :launch-demo https://static.example.com/burrow/launch/_burrow/data
curl -u :launch-demo -X PATCH -H 'Content-Type: application/json' -d '{"done":true}' https://static.example.com/burrow/launch/_burrow/data/collections/tasks/review
```

Limits apply when hosted: 256 KiB per write request, and 5 MiB of saved data per deploy, checked at deploy and on every write. Records, singletons, and patches nest up to 100 levels in both modes. The root folder name `_burrow` is reserved, even on static deploys.

## SQLite databases

Deploy a SQLite file with `--db`, and the page can read and change it with SQL through `/_burrow/client.js`:

```sh
burrow deploy ./dist --project burrow --slug launch --db ./launch.sqlite --password launch-demo
```

```html
<!doctype html>
<title>Launch checklist</title>
<ul id="tasks"></ul>
<p id="error" role="alert"></p>
<script src="/_burrow/client.js"></script>
<script>
  const showError = error => {
    document.getElementById('error').textContent = error.message
  }
  let version

  async function load() {
    const result = await burrow.sql('SELECT id, title, done FROM tasks ORDER BY id')
    version = result.version
    document.getElementById('tasks').replaceChildren(
      ...result.rows.map(task => {
        const button = document.createElement('button')
        button.textContent = `${task.title}: ${task.done ? 'done' : 'open'}`
        button.onclick = () => toggle(task).catch(showError)
        const item = document.createElement('li')
        item.append(button)
        return item
      }),
    )
  }

  async function toggle(task) {
    // "AND done = ?" keeps this click from undoing a change that someone else made first.
    const update = 'UPDATE tasks SET done = ? WHERE id = ? AND done = ?'
    const { changes } = await burrow.sql(update, [!task.done, task.id, task.done])
    await load()
    if (!changes) throw new Error('Someone else changed that task first.')
  }

  async function poll() {
    if ((await burrow.sqlVersion()) !== version) await load()
  }

  load().catch(showError)
  setInterval(() => poll().catch(showError), 5000)
</script>
```

Burrow never runs your code on the server, so the page sends its own SQL. Keep the database file outside the deployed directory. A deploy can use dynamic data and a database at the same time.

These calls only work on a deployed page. To try one first, deploy it to a spare slug with `--expires 1`.

### Queries

| Call | Behavior |
| --- | --- |
| `burrow.sql(sql, params)` | Runs one statement. Resolves to `{ rows, changes, version }`. |
| `burrow.sql([{ sql, params }])` | Runs a list of statements as one transaction, so all of them are saved or none. Resolves to `{ results, version }`, where `results` holds `{ rows, changes }` for each statement. |
| `burrow.sqlVersion()` | Resolves to the current `version` without running a query. |

`params` is an array for `?` placeholders or an object for `:name` placeholders. Values can be strings, numbers, booleans (saved as `1` and `0`), or `null`.

`rows` is a list of objects. A write returns rows only with `RETURNING`. `changes` counts the rows that the statement itself inserted, updated, or deleted, without triggers or cascades. `version` is an id that changes whenever the database does. It can also change without a new edit, for example when the server restarts.

SQL can change the schema and use triggers, views, and full-text search. Foreign keys are enforced. `BEGIN`, `COMMIT`, `ATTACH`, `VACUUM`, and most `PRAGMA`s are refused; `table_list`, `table_info`, `index_list`, `foreign_key_list`, and `user_version` work.

JSON can't carry some values. Select a BLOB with `hex(column)` and write it with `unhex(?)`. Select an integer beyond ±9007199254740991 with `CAST(column AS TEXT)` and send it as a string. Give every result column its own name.

A page's `burrow.sql` calls run one at a time, in order. To load faster, send several statements in one call. In [local mode](#local-and-hosted) the calls reject with the code `HOSTED_ONLY`.

Scripts and agents use the same endpoint, `/{project}/{slug}/_burrow/sql`. `POST` takes `{"sql": "...", "params": [...]}` or `{"statements": [...]}`, and `GET` returns the `version`:

```sh
curl -u :launch-demo -H 'Content-Type: application/json' -d '{"sql":"UPDATE tasks SET done = ? WHERE id = ?","params":[true,3]}' https://static.example.com/burrow/launch/_burrow/sql
```

### Replacing the database

`--replace` without `--db` updates the page and keeps the live database. For small changes, including schema changes, send SQL to the live database.

To change the file itself, prepare and test the change on a pulled copy first. Then take the page offline, so nobody saves something that the new file would lose, and make the same change in a fresh copy:

```sh
burrow pull ./test.sqlite --db --project burrow --slug launch
# prepare and test the change on ./test.sqlite

burrow maintenance on --project burrow --slug launch
burrow pull ./live.sqlite --db --project burrow --slug launch
# make the same change in ./live.sqlite
burrow deploy ./dist --project burrow --slug launch --replace --db ./live.sqlite
```

This keeps the page offline for seconds, however long the change takes to prepare.

A file from your own machine doesn't have the edits that people made on the page. If you generate a newer one, add its new rows to the pulled copy instead of deploying it.

Once a deploy has a database, the server refuses a new one until maintenance is on and the live one was pulled after that. The deploy ends maintenance and keeps the previous database as a [backup](#burrow-backups). To go back to a backup, pull it as well and deploy that file.

### Database access and limits

The deploy's password also protects its database. Everyone who can open the page can run any SQL, so they can read, change, and delete all of it. Leave out anything viewers shouldn't see, and set a password. Browser sessions work as they do for [dynamic data](#access-and-limits).

| Limit | Value |
| --- | --- |
| Database | 50 MB |
| Request | 1 MB of JSON, 5 seconds, 512 MB of memory |
| Result | 10 MB |
| Running at once | One query per deploy, two per server. Others wait up to 5 seconds. A server takes 32 query requests at a time. |

The database must not be in WAL mode. Run `PRAGMA journal_mode=DELETE` on the file before you deploy it.

Rejections carry a `status` and a `code`, and nothing from that request is saved. If the connection drops before an answer arrives, the change may have been saved, so check before you send it again. The [codes for dynamic data](#saving-and-rendering) also apply.

| Code | Status | Meaning |
| --- | --- | --- |
| `SQL_ERROR` | 400 | SQLite or Burrow refused the statement. The message says why. |
| `SQL_CONSTRAINT` | 409 | A unique, foreign key, not null, check, or strict type rule failed. |
| `DATABASE_NOT_FOUND` | 404 | The deploy has no database. |
| `DATABASE_CHANGED` | 409 | The database was replaced, or maintenance started, before the change was saved. |
| `RESULT_TOO_LARGE`, `DATABASE_TOO_LARGE`, `SQL_OUT_OF_MEMORY` | 413 | The query passed a limit above. |
| `SQL_TIMEOUT` | 504 | The query ran for more than 5 seconds. |
| `SQL_BUSY` | 503 | Too many queries are waiting. Try again. |
| `DATABASE_CORRUPT` | 500 | The stored file is damaged. Replace it with a backup. |
| `MAINTENANCE` | 503 | The deploy is in [maintenance](#burrow-maintenance). |

## Server

One container. Run it behind your reverse proxy, which owns the domain and TLS. Allow request bodies at least as large as the upload cap in the proxy.

In Nginx Proxy Manager, leave Cache Assets off for this host. It makes browsers keep images, styles, and scripts for up to a day, even after you replace or remove a deploy.

This server requires Burrow CLI 0.1.0 or newer. If a deploy reports an incompatible version, update the CLI to the minimum version stated in the error.

```sh
docker compose up -d
```

The container fixes the data path's ownership at start and then drops to an unprivileged user (uid 1000). If you limit its memory, leave room for two database queries at 512 MB each, plus the server itself.

The compose file pulls the published image and reads these from the environment or a `.env` file beside it:

| Var | Description |
| --- | --- |
| `IMAGE_URL` | Image to run. Default: the published image. |
| `IMAGE_VERSION` | Image tag. Pin a release version or `<commit>` tag to roll back. Default: `latest`. |
| `DEPLOY_TOKENS` | Comma-separated tokens that may deploy. |
| `MAX_BODY_MB` | Upload cap in MB; extracted content caps at 10x. Default `50`. |
| `HIDE_FOOTER` | Set to `1` to remove the Moon Bunny footer from the Markdown viewer, sign-in page, and maintenance page. Shown by default. |
| `DATA_PATH` | Host path for the deployed content. Default `./data`. |
| `PORT` | Published HTTP port. Default `8080`. |

## Development

- Node.js 24 or later and pnpm 11.
- `pnpm install`, then `node cli/setup.mjs --dev` to run your working copy as `burrow`.
- `pnpm validate` formats, lints, typechecks, and rebuilds the committed `*.bundle.mjs` files. They are generated; never edit them.
- The server source imports browser assets that require this build. Run the generated server bundle, not `server/server.mjs` directly.
- `pnpm test` runs the end-to-end harness: the real container behind a real proxy in Docker, deployed to with the real CLI, plus compatibility, npm package, and browser checks. The first run downloads Playwright's Chromium browser.
- `pnpm pack:check` checks the npm package and verifies that its CLI runs outside the checkout.
- `pnpm release` builds the server image for x86_64 and pushes `:latest` plus an immutable `:<commit>` tag. A commit tagged `v<package-version>` also publishes the matching `:<package-version>` image tag. It refuses a dirty tree.
- Use the repository's Woof `npm.version`, `npm.release`, and `docker.release` tokens for version bumps and releases. npm publication and server image publication are separate actions.
