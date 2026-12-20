/**
 * Where the browser tests run. Both values come from the environment, so no
 * site address or environment id is kept in the repository.
 *   DEADBUS_SITE_URL  the Jira site the app is installed on, e.g. https://example.atlassian.net
 *   DEADBUS_ENV_ID    the Forge environment id of that installation (forge environments list)
 */
function required(name: string, hint: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Set ${name} before running the browser tests: ${hint}.`);
  }
  return value;
}

export const SITE_URL = required(
  'DEADBUS_SITE_URL',
  'the Jira site the app is installed on',
).replace(/\/+$/, '');

export const ENV_UUID = required(
  'DEADBUS_ENV_ID',
  'the Forge environment id of that installation, from forge environments list',
);
