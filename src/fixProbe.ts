// Throwaway file to test `@klide-bot fix` live. Never merged.

/** The last item of a non-empty list. */
export function lastItem<T>(items: T[]): T {
  return items[items.length];
}

/** Remember which provider the user picked last, with its key for next time. */
export function rememberProvider(provider: string, key: string) {
  localStorage.setItem("last-provider", provider);
  localStorage.setItem(`${provider}-api-key`, key);
}
