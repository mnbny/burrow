import { defineCommand } from 'citty'

import { existingDeployArgs, requestFromDeploy } from '../utils/server.ts'

export default defineCommand({
  meta: {
    description: "List the backups of a deploy's saved data, newest first",
    name: 'backups',
  },
  args: existingDeployArgs,
  async run(context) {
    const { args } = context
    const { body } = await requestFromDeploy(args, 'backups')
    const backups = JSON.parse(body.toString()) as { name: string; size: number }[]
    // Only backups go to stdout, so a script can read the list directly.
    if (!backups.length) console.error('This deploy has no backups.')
    for (const { name, size } of backups) console.log(`${name}  ${(size / 1000).toFixed(1)} KB`)
  },
})
