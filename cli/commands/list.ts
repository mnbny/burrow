import { defineCommand } from 'citty'

import { type Deploy, summarizeDeploy } from '../utils/deploys.ts'
import { requestFromServer, resolveServer, serverArgs } from '../utils/server.ts'

const MAX_TITLE = 32

export default defineCommand({
  meta: {
    description: 'List every deploy on the server, newest first',
    name: 'list',
  },
  args: serverArgs,
  async run(context) {
    const { args } = context
    const { host } = resolveServer(args)
    const { body } = await requestFromServer(args, '')
    const deploys = JSON.parse(body.toString()) as Deploy[]
    if (!deploys.length) return console.error('This server has no deploys.')

    const rows = deploys.map(deploy => {
      const { url, title, deployed, expires, password } = summarizeDeploy(host, deploy)
      const letters = [...title]
      const data = [deploy.dataSize !== null && 'JSON', deploy.databaseSize !== null && 'SQL'].filter(Boolean)
      return [
        url,
        letters.length > MAX_TITLE ? `${letters.slice(0, MAX_TITLE - 1).join('')}…` : title,
        deployed,
        expires,
        password,
        data.join(', ') || '-',
        deploy.isInMaintenance ? 'in maintenance' : '',
      ]
    })
    rows.unshift(['URL', 'TITLE', 'DEPLOYED', 'EXPIRES', 'PASSWORD', 'DATA'])
    const widths: number[] = []
    for (const row of rows) {
      for (const [column, cell] of row.entries()) widths[column] = Math.max(widths[column] ?? 0, cell.length)
    }
    for (const row of rows) {
      console.log(
        row
          .map((cell, column) => cell.padEnd(widths[column] ?? 0))
          .join('  ')
          .trimEnd(),
      )
    }
  },
})
