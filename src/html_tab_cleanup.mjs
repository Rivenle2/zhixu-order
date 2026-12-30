import { extractSessionHintsFromHtmlUrl } from './orca_store.mjs';
import { sameWorkspace, stripWorktreePrefix } from './workspace_id.mjs';

export function toCliWorktreeSelector(rawWorktreeId) {
  const id = stripWorktreePrefix(rawWorktreeId);
  if (/^(folder|id|identity|path):.+/.test(id)) return id;
  if (id.startsWith('/')) return 'path:' + id;
  if (id.includes('::')) return 'id:' + id;
  return '';
}

const sessionIdOf = (session) => session.orcaSessionId || session.sessionId;
const structured = (session) => session?.kind !== 'terminal'
  && session && sessionIdOf(session) && !sessionIdOf(session).startsWith('term-');

export async function findLinkedBrowserPagesForClosedSessions({
  closedSessions, openBrowserPages, remainingOpenSessions, store, readHeadMeta = true,
}) {
  const closed = closedSessions.filter(structured);
  if (!closed.length) return [];
  const remaining = remainingOpenSessions.filter(structured);
  const knownIds = new Map();
  const references = (session, hints) => store.didSessionReferenceHtmlPath(
    sessionIdOf(session), hints.filePath, hints.url, session.lastAssistantMessage,
  );
  const linked = [];
  for (const page of openBrowserPages) {
    const hints = extractSessionHintsFromHtmlUrl(page.url, { readHeadMeta });
    if (!hints) continue;
    const owners = [];
    for (const session of closed) {
      const sid = sessionIdOf(session);
      if (hints.kind === 'exact_uuid') {
        if (!knownIds.has(sid)) {
          const ids = await store.readSessionAllKnownIds(sid);
          knownIds.set(sid, new Set([...ids, sid, session.nativeId]
            .filter(Boolean).map((id) => String(id).toLowerCase())));
        }
        if (knownIds.get(sid).has(hints.uuid)) owners.push(session);
      } else if (await references(session, hints)) {
        owners.push(session);
      }
    }
    if (!owners.length) continue;
    let shared = false;
    if (hints.kind === 'local_html_file') {
      for (const session of remaining) {
        if (await references(session, hints)) {
          shared = true;
          break;
        }
      }
    }
    if (!shared) linked.push({ ...page, closedSessions: owners });
  }
  return linked;
}

export function createHtmlTabAutoCloser({ store, execFileAsync, orcaBin, isSessionStillClosed, log = () => {} }) {
  const inFlight = new Set();
  const skip = (pageId, reason) => {
    log(`zhixu-order html-tab-cleanup: skipped page=${pageId} reason=${reason}`);
    return { pageId, status: 'skipped', reason };
  };
  return async function closeLinkedHtmlTabs({ closedSessions, remainingOpenSessions, readHeadMeta }) {
    const confirmed = [];
    for (const session of closedSessions) {
      if (await isSessionStillClosed(sessionIdOf(session), session.tabId || '')) confirmed.push(session);
    }
    if (!confirmed.length) return [];
    const pages = await findLinkedBrowserPagesForClosedSessions({
      closedSessions: confirmed, openBrowserPages: await store.readOpenBrowserPages(),
      remainingOpenSessions, store, readHeadMeta,
    });
    return Promise.all(pages.map(async (page) => {
      const { pageId } = page;
      if (inFlight.has(pageId)) return skip(pageId, 'in_flight');
      if (page.isPinned) return skip(pageId, 'pinned');
      const selector = toCliWorktreeSelector(page.worktreeId);
      if (!selector) return skip(pageId, 'invalid_worktree');
      const args = ['--page', pageId, '--worktree', selector, '--json'];
      inFlight.add(pageId);
      try {
        let annotations;
        try {
          const response = await execFileAsync(orcaBin, ['tab', 'annotations', ...args], { timeout: 5000 });
          if (response?.ok === true) annotations = JSON.parse(response.stdout)?.result?.annotations;
        } catch {
          return skip(pageId, 'annotations_unavailable');
        }
        if (!Array.isArray(annotations)) return skip(pageId, 'annotations_unavailable');
        if (annotations.length) return skip(pageId, 'unsent_annotations');

        // During the CLI round trip, the user may pin, navigate or move this page.
        const fresh = (await store.readOpenBrowserPages()).find((item) => item.pageId === pageId);
        if (fresh?.isPinned) return skip(pageId, 'pinned');
        if (!fresh || fresh.url !== page.url || fresh.browserTabId !== page.browserTabId
            || !sameWorkspace(fresh.worktreeId, page.worktreeId)) return skip(pageId, 'page_changed');
        for (const session of page.closedSessions) {
          if (!await isSessionStillClosed(sessionIdOf(session), session.tabId || '')) return skip(pageId, 'session_reopened');
        }
        const response = await execFileAsync(orcaBin, ['tab', 'close', ...args], { timeout: 5000 });
        if (response?.ok !== true) return skip(pageId, 'close_failed');
        return { pageId, status: 'closed' };
      } catch {
        return skip(pageId, 'close_check_failed');
      } finally {
        inFlight.delete(pageId);
      }
    }));
  };
}
