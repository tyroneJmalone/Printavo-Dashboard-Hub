import type { ConnectorComment, VerifiedOwner } from "./missiveComments";

/**
 * Read-only access to ONE selected Missive conversation through the existing
 * Missive connection (the per-teammate tokens already stored as secrets).
 * GET requests only, through the shared paced client. Only the conversation's
 * shared-label ids are read (never personal labels, which the API does not
 * expose); no message bodies are read, nothing is posted, no new credential.
 *
 * Owner verification: for each configured account, the connector's own user
 * list marks the token owner with `me: true`. The owner is the account whose
 * `me` user has the owner email in Missive's directory. Comment authors are
 * then matched by that user id only.
 */
type Json = Record<string, unknown>;

export interface ReaderAccount { label: string; token: string | undefined }

export interface MissiveReaderDeps {
  get: <T>(path: string, accountToken?: string) => Promise<T>;
  accounts: () => ReaderAccount[];
}

export interface OwnerAccount extends VerifiedOwner { account: ReaderAccount }

const PAGE_LIMIT = 10;
const MAX_PAGES = 10;

const str = (v: unknown) => (typeof v === "string" ? v : "");
const arr = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x): x is Json => typeof x === "object" && x !== null) : []);
function epoch(v: unknown): Date | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v ? Number(v) : NaN;
  if (!Number.isFinite(n)) return null;
  const d = new Date(n < 10_000_000_000 ? n * 1000 : n);
  return Number.isNaN(d.getTime()) ? null : d;
}
function textOf(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<blockquote\b[\s\S]*?<\/blockquote>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&gt;/gi, ">")
    .replace(/&lt;/gi, "<")
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

export function createMissiveReader(deps: MissiveReaderDeps) {
  return {
    /** Finds which configured account belongs to the owner, by the connector's own `me` flag. */
    async resolveOwner(ownerEmail: string): Promise<OwnerAccount | null> {
      const wanted = ownerEmail.trim().toLowerCase();
      for (const account of deps.accounts()) {
        if (!account.token) continue; // connector fallback transport is not used for this
        const orgs = arr((await deps.get<Json>("/v1/organizations", account.token)).organizations);
        for (const org of orgs) {
          const orgId = str(org.id);
          if (!orgId) continue;
          for (let offset = 0, page = 0; page < 20; page++) {
            const users = arr((await deps.get<Json>(`/v1/users?organization=${encodeURIComponent(orgId)}&limit=200&offset=${offset}`, account.token)).users);
            const me = users.find((u) => u.me === true);
            if (me) {
              const email = str(me.email ?? me.address).trim().toLowerCase();
              const userId = str(me.id);
              // This account's own user is someone else: stop looking in it.
              if (email !== wanted || !userId) break;
              return { userId, email, account };
            }
            if (users.length < 200) break;
            offset += users.length;
          }
        }
      }
      return null;
    },

    /** Shared-label ids on ONE conversation, read with the owner's token. Unreadable → empty (fail closed). */
    async conversationLabelIds(conversationId: string, owner: OwnerAccount): Promise<string[]> {
      const payload = await deps.get<Json>(`/v1/conversations/${encodeURIComponent(conversationId)}`, owner.account.token);
      const conv = arr(payload.conversations)[0] ?? ((typeof payload.conversation === "object" && payload.conversation) ? (payload.conversation as Json) : null);
      if (!conv || str(conv.id) !== conversationId) return [];
      return arr(conv.shared_labels).map((l) => str(l.id)).filter(Boolean);
    },

    /** Id, subject and shared-label ids of ONE conversation (GET only). Null when unreadable. */
    async conversationSummary(conversationId: string, owner: OwnerAccount): Promise<{ id: string; subject: string; labelIds: string[] } | null> {
      const payload = await deps.get<Json>(`/v1/conversations/${encodeURIComponent(conversationId)}`, owner.account.token);
      const conv = arr(payload.conversations)[0] ?? null;
      if (!conv || str(conv.id) !== conversationId) return null;
      return { id: conversationId, subject: str(conv.subject ?? conv.latest_message_subject), labelIds: arr(conv.shared_labels).map((l) => str(l.id)).filter(Boolean) };
    },

    /** Owner-visible comments on one conversation, newest pages first, stopping at `since`. */
    async listComments(conversationId: string, owner: OwnerAccount, since: Date): Promise<ConnectorComment[]> {
      const out: ConnectorComment[] = [];
      let until: number | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const qs = `limit=${PAGE_LIMIT}${until !== undefined ? `&until=${until}` : ""}`;
        const payload = await deps.get<Json>(`/v1/conversations/${encodeURIComponent(conversationId)}/comments?${qs}`, owner.account.token);
        const items = arr(payload.comments);
        let oldestRaw: number | undefined;
        let reachedSince = false;
        for (const item of items) {
          const id = str(item.id);
          const created = epoch(item.created_at);
          const raw = typeof item.created_at === "number" ? item.created_at : Number(item.created_at);
          if (Number.isFinite(raw)) oldestRaw = oldestRaw === undefined ? raw : Math.min(oldestRaw, raw);
          if (!id || !created) continue;
          if (created < since) { reachedSince = true; continue; }
          const author = (typeof item.author === "object" && item.author) ? (item.author as Json)
            : (typeof item.user === "object" && item.user) ? (item.user as Json) : {};
          out.push({
            id,
            conversationId,
            authorUserId: str(author.id) || null,
            authorName: str(author.name) || null,
            createdAt: created,
            text: textOf(str(item.body ?? item.text)),
          });
        }
        if (reachedSince || items.length < PAGE_LIMIT || oldestRaw === undefined || oldestRaw === until) break;
        until = oldestRaw;
      }
      return out;
    },

    /**
     * App-added posts on one conversation (Missive "posts" API). Posts carry
     * no author identity; the Voice Quote Queue accepts them by Tyler's
     * explicit decision (2026-12-08). Newest pages first, stopping at `since`.
     */
    async listPosts(conversationId: string, owner: OwnerAccount, since: Date): Promise<ConnectorComment[]> {
      const out: ConnectorComment[] = [];
      let until: number | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const qs = `limit=${PAGE_LIMIT}${until !== undefined ? `&until=${until}` : ""}`;
        const payload = await deps.get<Json>(`/v1/conversations/${encodeURIComponent(conversationId)}/posts?${qs}`, owner.account.token);
        const items = arr(payload.posts);
        let oldestRaw: number | undefined;
        let reachedSince = false;
        for (const item of items) {
          const id = str(item.id);
          const created = epoch(item.created_at);
          const raw = typeof item.created_at === "number" ? item.created_at : Number(item.created_at);
          if (Number.isFinite(raw)) oldestRaw = oldestRaw === undefined ? raw : Math.min(oldestRaw, raw);
          if (!id || !created) continue;
          if (created < since) { reachedSince = true; continue; }
          const body = str(item.markdown) || str(item.text) || str((item.notification as Json | undefined)?.body);
          out.push({ id, conversationId, authorUserId: null, authorName: str(item.username) || null, createdAt: created, text: textOf(body), kind: "post" });
        }
        if (reachedSince || items.length < PAGE_LIMIT || oldestRaw === undefined || oldestRaw === until) break;
        until = oldestRaw;
      }
      return out;
    },
  };
}

export type MissiveReader = ReturnType<typeof createMissiveReader>;
