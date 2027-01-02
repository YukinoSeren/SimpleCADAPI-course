// Never persist messages, geometry, reports or apply receipts in browser storage.
const pendingKey = "simplecad.ai.pending.v1";
const boardKey = "simplecad.ai.board.v1";
const token = /^[a-f0-9]{32}$/;
const randomToken = () => crypto.randomUUID().replaceAll("-", "");

function resume() {
  try {
    // A new tab might inherit sessionStorage from its opener. Only a reload can
    // continue a page, and only when its original request remains unresolved.
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (navigation?.type !== "reload") return;
    const pending = JSON.parse(sessionStorage.getItem(pendingKey) ?? "null");
    if (pending && typeof pending.pageId === "string" && token.test(pending.pageId)
      && typeof pending.key === "string" && token.test(pending.key)) {
      return pending as { pageId: string; key: string };
    }
  } catch { /* No persistent permission when storage is disabled. */ }
}

const pending = resume();
export const pageId = pending?.pageId ?? randomToken();
export const pendingRequest = pending?.key;

export function rememberRequest(key: string) {
  try {
    sessionStorage.setItem(pendingKey, JSON.stringify({pageId, key}));
  } catch { /* An in-memory job can still be explicitly cancelled. */ }
}

export function forgetRequest() {
  try { sessionStorage.removeItem(pendingKey); } catch { /* memory-only */ }
}

export async function boardIdentity(): Promise<string> {
  const provision = () => {
    const stored = localStorage.getItem(boardKey);
    if (stored && token.test(stored)) return stored;
    const fresh = randomToken();
    localStorage.setItem(boardKey, fresh);
    return fresh;
  };
  try {
    // Concurrent first use in two tabs must not create two unrelated lists.
    return navigator.locks ? await navigator.locks.request(boardKey, provision) : provision();
  } catch {
    throw new Error("本地存储不可用，无法确认本机清单身份。");
  }
}

export const boardChangedKey = "simplecad.ai.changed.v1";
export function notifyBoardChange() {
  // This is a refresh hint. Only the server's signed-in board state is authoritative.
  try { localStorage.setItem(boardChangedKey, randomToken()); } catch { /* optional */ }
}
