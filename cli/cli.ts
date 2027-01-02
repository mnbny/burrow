import { defineCommand, runMain } from 'citty'

import manifest from '../package.json' with { type: 'json' }
import backups from './commands/backups.ts'
import deploy from './commands/deploy.ts'
import info from './commands/info.ts'
import list from './commands/list.ts'
import maintenance from './commands/maintenance.ts'
import pull from './commands/pull.ts'
import readme from './commands/readme.ts'

process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') throw error
})

const main = defineCommand({
  meta: {
    name: 'burrow',
    description: 'Deploy static sites and files to Burrow',
    version: manifest.version,
  },
  subCommands: { deploy, list, info, backups, pull, maintenance, readme },
})

await runMain(main)
