// Throwaway file to test klide-bot's line comments. Never merged.
export function rememberKey(provider: string, key: string) {
  localStorage.setItem(`${provider}-api-key`, key);
}

export function firstItem<T>(items: T[]): T {
  return items[items.length];
}
