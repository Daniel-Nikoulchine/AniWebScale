export const NATIVE_SESSION_VERSION = 3 as const;

interface RecoverableTab {
  id: number;
  windowId: number;
  title?: string | undefined;
  url?: string | undefined;
  windowType?: string | undefined;
}

export function selectRecoveredSessionTab(
  tabs: readonly RecoverableTab[],
  nonce: string,
): RecoverableTab | null {
  const marker = `[AniWebScale:${nonce}]`;
  const titleMatches = tabs.filter(tab => tab.title?.includes(marker));
  if (titleMatches.length === 1) return titleMatches[0]!;
  return null;
}

export function matchesExpectedNativeSession(
  session: { sessionId: string } | null,
  expectedSessionId?: string,
): boolean {
  return expectedSessionId === undefined || session?.sessionId === expectedSessionId;
}

export function matchesExpectedNativeEvent(
  expectedSessionId: string | null,
  eventSessionId: unknown,
): boolean {
  return expectedSessionId !== null
    && typeof eventSessionId === 'string'
    && eventSessionId === expectedSessionId;
}
