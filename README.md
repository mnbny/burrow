<h1 align="center">Burrow</h1>
<p align="center">A temporary home for static sites.</p>

<p align="center">
  <img width="240" height="240" alt="image" src="https://github.com/user-attachments/assets/51d56bc8-7667-4de2-9b37-b563ca9cb270" />
</p>

I wanted a simple way to share the sites my agents build. Something I could put online without giving every throwaway project a permanent home.

Burrow is a small static host you run on your own server. Its CLI uploads a site or any other static files and gives you a URL. Deploys expire after 30 days by default. You choose how long they stay.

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

### Add persistence to a static page

Your static page might need to save form responses or remember changes to a list. Ask your agent to add [persistence](#persistence). Burrow gives the page its own saved data, without a separate database or backend to set up.

For example, a report can let people mark tasks done and reorder them. Those changes survive reloads and are shared with everyone who can open the page. You can try the page locally with embedded sample data before deploying it. Saved data follows the site's login and expiration, and stays when you update the page.

## CLI

Needs Node.js 22 or later and `tar`. Run the CLI through an exact npm version:

```sh
npx --yes @mnbny/burrow@0.2.1 readme
```

Working with an agent? Give it this prompt:

```text
Run npx --yes @mnbny/burrow@0.2.1 readme and help me set up Burrow.
```

Once your [server](#server) is running, configure its URL and a deploy token:

```sh
export BURROW_HOST=https://static.example.com
export BURROW_TOKEN=your-deploy-token
npx --yes @mnbny/burrow@0.2.1 deploy ./dist --project burrow --slug launch
```

The examples below use `burrow` as shorthand for `npx --yes @mnbny/burrow@0.2.1`.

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
| `--reset-data` | — | Discard saved data and initialize from the new HTML. Requires `--replace`. |
| `--password` | — | Password required to view this deploy. Preserved on replacement when omitted. |
| `--expires` |  | Days from this deploy until deletion. `0` keeps it forever. Default: 30 for a new deploy; the existing expiration date stays unchanged on replacement when omitted. |
| `--host` | ✔\* | Server URL. |
| `--token` | ✔\* | A deploy token. |

\* The `BURROW_HOST` and `BURROW_TOKEN` env vars satisfy these; a flag wins when both are set.

The server slugifies names: `"My Report"` becomes `my-report`. A deployed `index.html` serves at the slug root; any other single file serves at its own name.

A protected deploy asks for a password. A correct password sets a cookie for that deploy only, good for 30 days on that device. A server restart or a change to that deploy's password signs viewers out.

Existing protected deploys keep their current password. Upgrade the server before using `--password`; older servers reject it.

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

For a deploy that already uses [persistence](#persistence), `--replace` keeps saved data and ignores new embedded defaults. Adding, removing, or changing collection/singleton declarations, or removing the config, requires `--replace --reset-data`; otherwise the live deploy stays unchanged. Declaration order and record fields do not count as contract changes. The reset flag also works when declarations are unchanged.

### burrow readme

Prints this guide. Working with an agent? Tell it to run `burrow readme` and it has everything it needs.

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

## Persistence

Add a `burrow-config` JSON block to one root HTML file and load the client from your Burrow instance. Collections hold lists of JSON records; singletons hold one object. This example saves a task's status:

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

Replace the example host with your instance's URL. Locally, edits use an in-memory copy and reload restores the embedded data; the client URL must still be reachable. When deployed, the same calls use saved server data, initialized from the HTML during deployment. API failures reject without falling back to local data.

The config accepts `collections`, `singletons`, and `data`, all optional. For example, `"singletons": ["settings"]` declares an object that can start with `"settings": {"sort": "manual"}` in `data`. Omitted collections start as `[]`, singletons as `{}`. Records have no field schema.

Resource names must be unique, start with a letter or digit, and contain only letters, digits, `_`, or `-` (up to 64 characters). Collection IDs are generated when omitted. Supplied IDs must be unique, trimmed strings of 1–128 characters without slashes, backslashes, or control characters; `.` and `..` are invalid IDs. Updates cannot change or delete an ID.

Updates merge supplied top-level fields. Omitted fields stay unchanged; nested values are replaced whole. `null` is data, `undefined` is omitted, and `burrow.DELETE` removes a field:

```js
await burrow.collection('tasks').update('review', { done: true, note: burrow.DELETE })
```

Reads and writes return promises. Reads return copies; collection lists use insertion order. `create` and `update` return the saved object, while `delete` returns no value.

| Call | Behavior |
| --- | --- |
| `burrow.collection(name)` | `list()`, `get(id)`, `create(record)`, `update(id, patch)`, `delete(id)`. `get` returns `null` for a missing record. |
| `burrow.singleton(name)` | `get()`, `update(patch)`. |
| `burrow.snapshot()` | Returns all resource values keyed by name. |
| `burrow.mount(render)` | Waits for the DOM, calls `render(snapshot)` on load and after successful writes. Resolves to an unmount function. |
| `burrow.refresh()` | Fetches a snapshot, calls mounted renderers, and returns the snapshot. |
| `burrow.mode` | `'local'` or `'hosted'`. |

The page supplies its rendering code. Failed mutations reject without triggering a render. A render failure after a successful write is reported separately. Other viewers see changes on reload or `refresh()`; there is no live synchronization.

Data belongs to the deploy, survives restarts, follows the [replacement rules](#burrow-deploy), and expires with its files. Its viewing password also protects the data API. Without a password, anyone with the URL can read and change data, including through scripts outside the browser. Deploys share one origin, so another page on that origin can use an already-authorized browser session.

Only one root HTML file may declare the config. Other hosted pages in the same deploy can use the client without a config of their own. Without a config there is no data store. The root folder name `_burrow` is reserved, even on static deploys.

JSON requests are limited to 256 KiB, saved data to 5 MiB per deploy, and nesting to 100 levels per record, singleton, or patch. Unknown config keys, undeclared resources in `data`, and `__proto__` keys are rejected.

## Server

One container. Run it behind your reverse proxy, which owns the domain and TLS. Allow request bodies at least as large as the upload cap in the proxy.

This server requires Burrow CLI 0.1.0 or newer. If a deploy reports an incompatible version, update the CLI to the minimum version stated in the error.

```sh
docker compose up -d
```

The container fixes the data path's ownership at start and then drops to an unprivileged user (uid 1000).

The compose file pulls the published image and reads these from the environment or a `.env` file beside it:

| Var | Description |
| --- | --- |
| `IMAGE_URL` | Image to run. Default: the published image. |
| `IMAGE_VERSION` | Image tag. Pin a release version or `<commit>` tag to roll back. Default: `latest`. |
| `DEPLOY_TOKENS` | Comma-separated tokens that may deploy. |
| `MAX_BODY_MB` | Upload cap in MB; extracted content caps at 10x. Default `50`. |
| `HIDE_FOOTER` | Set to `1` to remove the Moon Bunny footer from the Markdown viewer and sign-in page. Shown by default. |
| `DATA_PATH` | Host path for the deployed content. Default `./data`. |
| `PORT` | Published HTTP port. Default `8080`. |

## Development

- Node.js 22 or later and pnpm 11.
- `pnpm install`, then `node cli/setup.mjs --dev` to run your working copy as `burrow`.
- `pnpm validate` formats, lints, typechecks, and rebuilds the committed `*.bundle.mjs` files. They are generated; never edit them.
- The server source imports browser assets that require this build. Run the generated server bundle, not `server/server.mjs` directly.
- `pnpm test` runs the end-to-end harness: the real container behind a real proxy in Docker, deployed to with the real CLI, plus compatibility, npm package, and browser checks. The first run downloads Playwright's Chromium browser.
- `pnpm pack:check` checks the npm package and verifies that its CLI runs outside the checkout.
- `pnpm release` builds the server image for x86_64 and pushes `:latest` plus an immutable `:<commit>` tag. A commit tagged `v<package-version>` also publishes the matching `:<package-version>` image tag. It refuses a dirty tree.
- Use the repository's Woof `npm.version`, `npm.release`, and `docker.release` tokens for version bumps and releases. npm publication and server image publication are separate actions.
