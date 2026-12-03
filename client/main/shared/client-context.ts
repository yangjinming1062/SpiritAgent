import os from 'node:os'

interface ClientContextResult {
  client_context: {
    environment_hints: string
    platform_hints: string
  }
}

export function buildClientContext(spiritagentHome: string): ClientContextResult {
  const platform = process.platform
  const arch = process.arch

  const lines = [
    `${platform} ${os.release()}`,
    `arch=${arch}`,
    `node=${process.versions.node}`,
    `spiritagent_home=${spiritagentHome}`
  ]

  return {
    client_context: {
      environment_hints: lines.join('; '),
      platform_hints: `SpiritAgentDesktop (${platform}; ${arch})`
    }
  }
}
