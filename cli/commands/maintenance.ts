import { defineCommand } from 'citty'

import { existingDeployArgs, fail, requestFromDeploy } from '../utils/server.ts'

export default defineCommand({
  meta: {
    description: 'Take a deploy offline while you change its data, or bring it back',
    name: 'maintenance',
  },
  args: {
    state: { description: 'on or off', required: true, type: 'positional' },
    ...existingDeployArgs,
  },
  async run(context) {
    const { args } = context
    if (args.state !== 'on' && args.state !== 'off') fail('Use burrow maintenance on or burrow maintenance off.')
    await requestFromDeploy(args, 'maintenance', { method: args.state === 'on' ? 'PUT' : 'DELETE' })
    console.log(
      args.state === 'on'
        ? 'Maintenance is on. The next successful deploy, or burrow maintenance off, ends it.'
        : 'Maintenance is off.',
    )
  },
})
