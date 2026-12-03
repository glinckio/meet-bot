/**
 * Environment handed to the Claude Code process the Agent SDK spawns.
 *
 * The SDK's `env` option REPLACES the child's environment, so only what is listed here reaches
 * the agent: the Anthropic credentials it needs and the OS basics a Node process needs to run
 * (paths, temp dirs, locale, proxy and CA settings). Everything else (Recall, ElevenLabs,
 * webhook secret, ADMIN_TOKEN, cloud credentials…) stays in this process only.
 */

/** Exact names forwarded when present. */
export const AGENT_ENV_ALLOWLIST: readonly string[] = [
  // Anthropic API access used by the agent itself
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  // Process basics (POSIX)
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  // Process basics (Windows dev machines)
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'HOMEDRIVE',
  'HOMEPATH',
  // Network: corporate proxies and custom CAs
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  // Where Claude Code keeps its (isolated) config/state
  'CLAUDE_CONFIG_DIR',
]

/** Identifies MeetBot in the SDK's User-Agent. */
export const CLIENT_APP = 'meetbot/0.1'

/** Builds the agent's environment from `source` using only the allow-list. */
export function buildAgentEnv(
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of AGENT_ENV_ALLOWLIST) {
    const value = source[name]
    if (typeof value === 'string' && value !== '') env[name] = value
  }
  env.CLAUDE_AGENT_SDK_CLIENT_APP = CLIENT_APP
  return env
}
