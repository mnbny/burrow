export type Deploy = {
  project: string
  slug: string
  file: string
  title: string
  deployedAt: string
  expiresAt: string | null
  hasPassword: boolean
  isInMaintenance: boolean
  dataSize: number | null
  databaseSize: number | null
}

function formatDate(date: string) {
  // Swedish dates are written year-month-day.
  return new Date(date).toLocaleDateString('sv-SE')
}

/** Turns what the server reports about a deploy into the text that commands print. */
export function summarizeDeploy(host: string, deploy: Deploy) {
  const { project, slug, file, title, deployedAt, expiresAt, hasPassword } = deploy
  const root = `${host}/${project}/${slug}/`
  return {
    root,
    url: root + encodeURIComponent(file),
    title: title || '-',
    deployed: formatDate(deployedAt),
    expires: expiresAt ? formatDate(expiresAt) : 'never',
    password: hasPassword ? 'yes' : 'no',
  }
}
