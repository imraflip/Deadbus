import { view } from '@forge/bridge';

export async function enableJiraTheme(): Promise<void> {
  try {
    await view.theme.enable();
  } catch {
    // Allow standalone local preview outside a Jira iframe without crashing.
  }
}
