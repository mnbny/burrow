import { defineCommand } from 'citty'

import { type Deploy, summarizeDeploy } from '../utils/deploys.ts'
import { existingDeployArgs, requestFromDeploy, resolveServer } from '../utils/server.ts'

function formatSize(bytes: number) {
  return bytes < 1e6 ? `${(bytes / 1e3).toFixed(1)} KB` : `${(bytes / 1e6).toFixed(1)} MB`
}

export default defineCommand({
  meta: {
    description: 'Show the links, settings, and saved data of a deploy',
    name: 'info',
  },
  args: existingDeployArgs,
  async run(context) {
    const { args } = context
    const { host } = resolveServer(args)
    const { body } = await requestFromDeploy(args, 'info')
    const deploy = JSON.parse(body.toString()) as Deploy & { backups: number }
    const { root, url, title, deployed, expires, password } = summarizeDeploy(host, deploy)
    const { isInMaintenance, dataSize, databaseSize, backups } = deploy
    const details = {
      URL: url,
      Title: title,
      Deployed: deployed,
      Expires: expires,
      Password: password,
      Maintenance: isInMaintenance ? 'on' : 'off',
      'JSON data': dataSize === null ? 'none' : `${root}_burrow/data (${formatSize(dataSize)})`,
      SQL: databaseSize === null ? 'none' : `${root}_burrow/sql (${formatSize(databaseSize)})`,
      Backups: backups,
    }
    for (const [label, value] of Object.entries(details)) console.log(`${label.padEnd(13)}${value}`)
  },
})
