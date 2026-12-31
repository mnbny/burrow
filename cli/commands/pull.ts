import ansis from 'ansis'
import { defineCommand } from 'citty'
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { constants, copyFile, rename, rm, writeFile } from 'node:fs/promises'

import { existingDeployArgs, fail, requestFromDeploy } from '../utils/server.ts'

const MAINTENANCE_HEADER = 'x-burrow-maintenance'

export default defineCommand({
  meta: {
    description: "Download a deploy's saved JSON data, its database, or a backup",
    name: 'pull',
  },
  args: {
    file: { description: 'Where to save the download', required: true, type: 'positional' },
    ...existingDeployArgs,
    db: { description: 'Download the SQLite database instead of the JSON data', type: 'boolean' },
    backup: { description: 'Download this backup instead, by its name from burrow backups', type: 'string' },
    force: { description: 'Overwrite the file if it exists', type: 'boolean' },
  },
  async run(context) {
    const { args } = context
    if (args.db && args.backup !== undefined) fail('Use either --db or --backup, not both.')
    const exists = `${args.file} already exists. Pass --force to overwrite it, or save under another name.`
    if (!args.force && existsSync(args.file)) fail(exists)

    const saved = args.db ? 'db' : 'data'
    const resource = args.backup === undefined ? saved : `backups/${encodeURIComponent(args.backup)}`
    const { body, headers } = await requestFromDeploy(args, resource)

    const partial = `${args.file}.${randomUUID()}.partial`
    try {
      // SQLite would apply these unfinished changes to the downloaded database.
      for (const leftover of [`${args.file}-journal`, `${args.file}-wal`]) {
        if (statSync(leftover, { throwIfNoEntry: false })?.size)
          fail(`${leftover} belongs to another database. Close the program that uses it, or save under another name.`)
      }
      // A full disk must not leave half a file, or destroy the one that was there.
      await writeFile(partial, body)
      // Another program can create the file during the download, and only a copy can refuse to replace it.
      if (args.force) await rename(partial, args.file)
      else await copyFile(partial, args.file, constants.COPYFILE_EXCL)
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException
      await rm(partial, { force: true })
      fail(code === 'EEXIST' ? exists : `Could not write ${args.file}: ${message}`)
    }
    await rm(partial, { force: true })

    // The server only lets a deploy replace its database after hearing that the live one was saved here.
    const maintenance = headers.get(MAINTENANCE_HEADER)
    if (maintenance)
      await requestFromDeploy(args, 'pulled', { headers: { [MAINTENANCE_HEADER]: maintenance }, method: 'PUT' })
    console.log(args.file)
    if (args.db && !maintenance) {
      console.error(
        ansis.yellow(
          'If you plan to change this file and deploy it back, test the change on this copy first. Then run burrow maintenance on, pull again, apply the change to the new copy, and deploy that one. The server refuses a copy from before maintenance, because it can miss newer edits.',
        ),
      )
    }
  },
})
