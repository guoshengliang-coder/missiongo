import { createHash, randomBytes, randomUUID } from "node:crypto";

import { MIN_PASSWORD_LENGTH } from "@missiongo/domain";

import { conflict, invalidInput, MissionGoError, notFound } from "./errors.js";
import { hashPassword, verifyPassword, type AccountRole } from "./admin-auth.js";
import type { MissionGoDatabase } from "./storage/database.js";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export { MIN_PASSWORD_LENGTH };
export const MAX_PASSWORD_LENGTH = 1_024;
/**
 * How long a nickname may be. It signs comments and timeline events, where a
 * long one pushes the timestamp off the line; the same 40 a machine nickname
 * gets, counted the same way (`String.length`), so the console never offers a
 * name the server would then refuse.
 */
export const MAX_ACCOUNT_NICKNAME_LENGTH = 40;
/**
 * The console's type size (AND-247).
 *
 * Three named steps rather than a free number or a percentage: the setting is
 * one multiplier over the whole type scale, and a name is what a reader can pick
 * without having to guess what "115%" will look like.
 */
export const FONT_SCALES = ["small", "medium", "large"] as const;
export type FontScale = (typeof FONT_SCALES)[number];
export const DEFAULT_FONT_SCALE: FontScale = "medium";

export function isFontScale(value: unknown): value is FontScale {
  return typeof value === "string" && (FONT_SCALES as readonly string[]).includes(value);
}

/** A font size on its way into the table, or a 400 for anything off the list. */
export function normalizeFontScale(value: unknown): FontScale {
  if (!isFontScale(value)) throw invalidInput("Font size must be small, medium or large.");
  return value;
}

/**
 * The Agent console chat body's own size (AND-254).
 *
 * The same three steps as FONT_SCALES, but a separate column: the setting is a
 * second preference, not a scaled copy of the first, so the transcript can be
 * read larger than the rest of the console or smaller without moving the other
 * choice. Medium is the base and leaves today's rendering unchanged.
 */
export const DEFAULT_CONSOLE_FONT_SCALE: FontScale = "medium";

/** A chat body size on its way into the table, or a 400 for anything off the list. */
export function normalizeConsoleFontScale(value: unknown): FontScale {
  if (!isFontScale(value)) throw invalidInput("Console chat font size must be small, medium or large.");
  return value;
}

/** How stale "last used" is allowed to get, so reading does not cost a write every time. */
export const AI_AUTHORIZATION_TOUCH_INTERVAL_MS = 5 * 60_000;

/**
 * What an account may do with one product.
 *
 * Three independent switches, not a ranked scale. "Read it in the console but
 * keep AI clients out of it" is a real answer, and a scale cannot say it.
 * `operate` and `ai` each imply `view`, which is enforced when a permission is
 * written rather than when it is read, so a stored row always makes sense on
 * its own.
 */
export interface ProductPermission {
  readonly productId: string;
  readonly canView: boolean;
  readonly canOperate: boolean;
  readonly canUseAi: boolean;
}

export type ProductCapability = "view" | "operate" | "ai";

/**
 * Just enough of an account to name it in the product-side editor.
 *
 * Deliberately not an AccountSnapshot. A product's creator can read this list
 * now (AND-58), and `credentialsChangedAt` says when some other account last
 * changed its password or was suspended. Choosing which rows a member may see
 * while still sending that column would give away the thing the choosing was
 * for.
 */
export interface AccountSummary {
  readonly id: string;
  readonly email: string;
  readonly role: AccountRole;
}

/**
 * One account the product-access picker may offer (AND-390).
 *
 * A product's creator can now search the accounts they could grant, so the
 * picker needs a name to show next to the address. That is the nickname and
 * nothing else: no role, no suspension state, no credential timestamps.
 */
export interface GrantableAccountSummary {
  readonly id: string;
  readonly email: string;
  readonly nickname?: string;
}

/** Enough for the picker to open on "everyone" without growing with the workspace. */
export const MAX_GRANTABLE_ACCOUNT_RESULTS = 50;

/** One account's standing on one product, as the product-side editor shows it. */
export interface ProductAccessEntry {
  readonly aiScope: "all" | "selected" | "none";
  readonly account: AccountSummary;
  readonly permission: ProductPermission;
  /** True for an administrator, who reaches the product whatever the row says. */
  readonly reachesByRole: boolean;
  /**
   * What the account can actually do with this product, as `allows` decides it
   * (AND-63). For a member it is the row. For an administrator view and operate
   * are always on, and AI is on unless the administrator's AI reach has been
   * narrowed to other products -- so an editor can draw what is true instead of
   * a row that an administrator almost never has.
   */
  readonly effective: Omit<ProductPermission, "productId">;
}

export interface AccountSnapshot {
  readonly aiScope: "all" | "selected" | "none";
  readonly id: string;
  readonly email: string;
  /** What this account calls itself. Absent means "use the address". */
  readonly nickname?: string;
  /** The console's type size for this account. Always one of the three. */
  readonly fontScale: FontScale;
  /** The Agent console chat body's own type size, chosen independently of fontScale. */
  readonly consoleFontScale: FontScale;
  readonly role: AccountRole;
  /** Set when the account is suspended. Its sessions and AI tokens stop working. */
  readonly disabledAt?: string;
  /**
   * When the password last changed or the account was suspended. Sessions and AI
   * tokens issued before this are refused, which is how "sign out everywhere"
   * works without a sessions table.
   */
  readonly credentialsChangedAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface AccountRow {
  ai_scope: "all" | "selected" | "none";
  id: string;
  email: string;
  nickname: string | null;
  font_scale: string;
  console_font_scale: string;
  password_scrypt: string;
  role: AccountRole;
  credentials_changed_at: string;
  disabled_at: string | null;
  created_at: string;
  updated_at: string;
}

/** One AI client's standing authorization, as the console lists it. */
export interface AiAuthorizationSnapshot {
  readonly id: string;
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly lastUsedAt?: string;
  /** 'pat' rows were minted in the console, not granted through a browser. */
  readonly kind?: "oauth" | "pat";
  /** The name the account gave this personal access token. */
  readonly name?: string;
  /**
   * SHA-256 of a PAT's plaintext, hex. A hash cannot sign anything, so handing
   * it to the account's own machines (AND-306: the node matches the token in an
   * agent config against this list to learn its expiry) leaks nothing a
   * database copy would not already hold. Undefined for OAuth rows.
   */
  readonly tokenHash?: string;
}

interface AiAuthorizationRow {
  id: string;
  client_id: string;
  scopes_json: string;
  issued_at: string;
  expires_at: string;
  last_used_at: string | null;
  kind?: "oauth" | "pat";
  name?: string | null;
  token_hash?: string | null;
}

interface PermissionRow {
  product_id: string;
  can_view: number;
  can_operate: number;
  can_use_ai: number;
}

// Deliberately loose. The point is to catch a typo, not to adjudicate what the
// RFC permits; a real address proves itself by receiving mail, and nothing here
// sends any.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

export function normalizeEmail(value: string): string {
  const email = value.trim();
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) throw invalidInput("Enter a valid email address.");
  return email;
}

/**
 * A nickname on its way into the table.
 *
 * Blank of any kind means "no nickname" rather than an empty one, so a row never
 * holds a name that renders as nothing. Whitespace is folded because this is a
 * byline: it goes on one line next to a timestamp, and a newline in it would
 * break that line rather than say anything.
 */
export function normalizeNickname(value: string | null): string | null {
  const nickname = (value ?? "").replaceAll(/\s+/gu, " ").trim();
  if (!nickname) return null;
  if (nickname.length > MAX_ACCOUNT_NICKNAME_LENGTH) {
    throw invalidInput(`A nickname must be ${MAX_ACCOUNT_NICKNAME_LENGTH} characters or fewer.`);
  }
  for (let position = 0; position < nickname.length; position += 1) {
    const code = nickname.charCodeAt(position);
    if (code <= 0x1f || code === 0x7f) throw invalidInput("A nickname cannot contain control characters.");
  }
  return nickname;
}

/**
 * What to call this account on screen.
 *
 * The one place the fallback is written. Nothing is backfilled into the table,
 * so an account that never set a nickname is named from its address here and
 * follows the address if it is corrected later. A nickname is self-declared and
 * not unique -- it says who wrote something, it does not prove it.
 */
export function accountDisplayName(account: Pick<AccountSnapshot, "email" | "nickname">): string {
  return account.nickname?.trim() || account.email.split("@")[0] || account.email;
}

function assertPassword(value: string): string {
  if (value.length < MIN_PASSWORD_LENGTH) {
    throw invalidInput(`Use a password of at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  if (value.length > MAX_PASSWORD_LENGTH) throw invalidInput("Password is too long.");
  return value;
}

export class AccountStore {
  constructor(private readonly database: MissionGoDatabase) {}

  /**
   * Put the configured administrator in the table, once, and give it everything
   * the environment used to grant it directly.
   *
   * This is not a schema migration. The id, email and password hash come from
   * the server's configuration, which the database layer cannot see, and a
   * migration row would record "done" for a database that never received one.
   * It runs on every start instead and does nothing once any account exists --
   * so an administrator who later changes their own password or email keeps the
   * change across restarts, and the environment does not quietly put it back.
   *
   * The id is reused rather than generated. `nodes`, `dispatches`,
   * `work_item_events` and `work_item_comments` already carry it; a fresh id
   * would orphan every machine, every dispatch and every attribution recorded
   * so far.
   */
  seedBootstrapAdmin(input: {
    readonly id: string;
    readonly email: string;
    readonly passwordScrypt: string;
    readonly authorizedProductIds?: readonly string[];
  }): void {
    const existing = this.database.connection
      .prepare("SELECT COUNT(*) AS total FROM accounts")
      .get() as unknown as { total: number };
    if (existing.total > 0) return;

    const now = new Date().toISOString();
    this.database.transaction(() => {
      this.database.connection
        .prepare(
          `INSERT INTO accounts (id, email, password_scrypt, role, credentials_changed_at, created_at, updated_at)
           VALUES (?, ?, ?, 'admin', ?, ?, ?)`,
        )
        .run(input.id, input.email.trim(), input.passwordScrypt, now, now, now);
      this.database.connection.prepare("UPDATE accounts SET ai_scope=? WHERE id=?").run(input.authorizedProductIds ? "selected" : "all",input.id);
      // Everything already in the database was created by the only account that
      // existed, so it owns all of it.
      this.database.connection
        .prepare("UPDATE products SET created_by_account_id = ? WHERE created_by_account_id IS NULL")
        .run(input.id);
      this.database.connection.prepare("INSERT OR IGNORE INTO product_administrators SELECT id,?,?,? FROM products WHERE created_by_account_id=?").run(input.id,input.id,now,input.id);
      // ADMIN_AUTHORIZED_PRODUCT_IDS narrowed what AI clients could read. It
      // becomes permission rows and stops being consulted; leaving it in two
      // places is how the two drift apart. An unset variable meant every
      // product, and an administrator reaches every product by role, so there
      // is nothing to write in that case.
      for (const productId of input.authorizedProductIds ?? []) {
        this.database.connection
          .prepare(
            `INSERT OR IGNORE INTO account_products
               (account_id, product_id, can_view, can_operate, can_use_ai, created_at, updated_at)
             VALUES (?, ?, 1, 1, 1, ?, ?)`,
          )
          .run(input.id, productId, now, now);
      }
    });
  }

  listAccounts(): readonly AccountSnapshot[] {
    const rows = this.database.connection
      .prepare("SELECT * FROM accounts ORDER BY role = 'member', email")
      .all() as unknown as AccountRow[];
    return rows.map((row) => mapAccount(row));
  }

  /**
   * Display names for a batch of account ids, in one query.
   *
   * A timeline asks about every event at once, so resolving them one at a time
   * would cost a statement per row. An item's events come from a handful of
   * people, and the whole table is created by hand, so the id list is short and
   * an IN clause does not need paging.
   *
   * Suspended and demoted accounts are included on purpose: the question here is
   * who wrote something, not who may sign in today, and filtering them would
   * quietly turn their history back into "human". An id with no row -- a deleted
   * account -- is simply absent, and the caller falls back.
   */
  displayNames(accountIds: readonly string[]): ReadonlyMap<string, string> {
    const ids = [...new Set(accountIds)];
    if (ids.length === 0) return new Map();
    const rows = this.database.connection
      .prepare(`SELECT id, email, nickname FROM accounts WHERE id IN (${ids.map(() => "?").join(", ")})`)
      .all(...ids) as unknown as Array<{ id: string; email: string; nickname: string | null }>;
    return new Map(rows.map((row) => [
      row.id,
      accountDisplayName({ email: row.email, ...(row.nickname ? { nickname: row.nickname } : {}) }),
    ]));
  }

  getAccount(accountId: string): AccountSnapshot {
    const row = this.row(accountId);
    if (!row) throw notFound("Account");
    return mapAccount(row);
  }

  createAccount(input: { email: string; password: string; role: AccountRole }): AccountSnapshot {
    const email = normalizeEmail(input.email);
    const password = assertPassword(input.password);
    if (input.role !== "admin" && input.role !== "member") throw invalidInput("Account role must be admin or member.");
    const now = new Date().toISOString();
    const id = randomUUID();
    try {
      this.database.connection
        .prepare(
          `INSERT INTO accounts (id, email, password_scrypt, role, credentials_changed_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, email, hashPassword(password), input.role, now, now, now);
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw conflict("account_email_conflict", "That email address already has an account.");
      }
      throw error;
    }
    return this.getAccount(id);
  }

  /**
   * Change role, suspend, or reset the password on someone else's behalf.
   *
   * Suspending and resetting both move `credentials_changed_at`: an account that
   * has just been suspended still holds a signed session cookie, and a password
   * the owner did not choose has to invalidate whatever the old one issued.
   */
  updateAccount(
    accountId: string,
    input: { email?: string; nickname?: string | null; role?: AccountRole; disabled?: boolean; password?: string },
  ): AccountSnapshot {
    const current = this.getAccount(accountId);
    if (input.role !== undefined && input.role !== "admin" && input.role !== "member") {
      throw invalidInput("Account role must be admin or member.");
    }
    const now = new Date().toISOString();
    if (input.email !== undefined) this.writeEmail(accountId, normalizeEmail(input.email), now);
    // Deliberately not folded into the credentials stamp below: a name is not a
    // credential, and correcting somebody's would otherwise sign them out of
    // every device they own.
    if (input.nickname !== undefined) this.writeNickname(accountId, normalizeNickname(input.nickname), now);
    const role = input.role ?? current.role;
    const disabledAt = input.disabled === undefined
      ? current.disabledAt ?? null
      : input.disabled ? current.disabledAt ?? now : null;
    const credentialsChangedAt = input.password !== undefined || (input.disabled && !current.disabledAt)
      ? now
      : current.credentialsChangedAt;

    if ((role !== "admin" || disabledAt) && current.role === "admin" && !current.disabledAt) {
      this.assertNotLastActiveAdmin(accountId);
    }

    if (input.password !== undefined) {
      this.database.connection
        .prepare("UPDATE accounts SET password_scrypt = ? WHERE id = ?")
        .run(hashPassword(assertPassword(input.password)), accountId);
    }
    this.database.connection
      .prepare("UPDATE accounts SET role = ?, disabled_at = ?, credentials_changed_at = ?, updated_at = ? WHERE id = ?")
      .run(role, disabledAt, credentialsChangedAt, now, accountId);
    return this.getAccount(accountId);
  }

  /** Check the target shown in the confirmation and change only its role under one write lock. */
  changeSystemRole(
    accountId: string,
    role: AccountRole,
    expected: Pick<AccountSnapshot, "email" | "updatedAt" | "aiScope">,
  ): AccountSnapshot {
    return this.database.transaction(() => {
      const current = this.getAccount(accountId);
      if (current.updatedAt !== expected.updatedAt || current.email !== expected.email ||
          current.aiScope !== expected.aiScope || current.role === role || (role === "admin" && current.disabledAt)) {
        throw conflict("role_target_changed", "The account changed. Review the account before changing its role.");
      }
      return this.updateAccount(accountId, { role });
    });
  }

  deleteAccount(accountId: string): void {
    const account = this.getAccount(accountId);
    if (account.role === "admin" && !account.disabledAt) this.assertNotLastActiveAdmin(accountId);
    // Products the account created outlive it. Their created_by_account_id keeps
    // pointing at an id nothing resolves, which reads as "nobody owns this"
    // rather than as a dangling reference -- the alternative is deleting a
    // product, and its work items, because a person left.
    this.database.connection.prepare("DELETE FROM accounts WHERE id = ?").run(accountId);
  }

  /**
   * Change your own sign-in address.
   *
   * The current password is required for the same reason changing a password is:
   * the address is what you sign in with, so taking it over is taking over the
   * account, and a borrowed unlocked browser should not be enough.
   *
   * Credentials are deliberately left alone. The address is an identifier, not a
   * secret -- bumping the stamp would sign every other session out for what is,
   * to the owner, a correction.
   */
  changeOwnEmail(accountId: string, currentPassword: string, email: string): AccountSnapshot {
    const row = this.row(accountId);
    if (!row || row.disabled_at) throw notFound("Account");
    if (!verifyPassword(row.password_scrypt, currentPassword)) {
      throw new MissionGoError("invalid_credentials", "The current password is not correct.", 401);
    }
    this.writeEmail(accountId, normalizeEmail(email), new Date().toISOString());
    return this.getAccount(accountId);
  }

  /**
   * Change your own display name.
   *
   * No password, unlike the address next door. That one is what you sign in
   * with, so taking it over is taking over the account; a nickname is a label on
   * comments, and asking for a password to edit a label only teaches people to
   * type it wherever they are asked. Credentials are untouched for the same
   * reason -- nobody is signed out over a name.
   */
  changeOwnNickname(accountId: string, nickname: string | null): AccountSnapshot {
    const row = this.row(accountId);
    if (!row || row.disabled_at) throw notFound("Account");
    this.writeNickname(accountId, normalizeNickname(nickname), new Date().toISOString());
    return this.getAccount(accountId);
  }

  /**
   * Change the type size you read the console at.
   *
   * Like the nickname and unlike the address, no password and no credential
   * stamp: it is a display preference, and nobody is signed out over how large
   * they like their text. Storing it on the account rather than the browser is
   * the point of the item -- the same reader gets the same size on every device.
   */
  changeOwnFontScale(accountId: string, fontScale: FontScale): AccountSnapshot {
    const row = this.row(accountId);
    if (!row || row.disabled_at) throw notFound("Account");
    this.writeFontScale(accountId, normalizeFontScale(fontScale), new Date().toISOString());
    return this.getAccount(accountId);
  }

  /**
   * Change how large the Agent console's chat body reads (AND-254).
   *
   * A second column rather than a value derived from fontScale: the two settings
   * are independent, so this one is stored and validated on its own. Like the
   * console-wide size it is a display preference, so no password and no
   * credential stamp.
   */
  changeOwnConsoleFontScale(accountId: string, consoleFontScale: FontScale): AccountSnapshot {
    const row = this.row(accountId);
    if (!row || row.disabled_at) throw notFound("Account");
    this.writeConsoleFontScale(accountId, normalizeConsoleFontScale(consoleFontScale), new Date().toISOString());
    return this.getAccount(accountId);
  }

  /**
   * Change your own password. Holding the session cookie is not enough -- the
   * current password has to be typed, so a borrowed unlocked browser cannot lock
   * its owner out.
   *
   * Moving credentials_changed_at signs out every other session, including the
   * one that made this change; the caller reissues a cookie for itself.
   */
  changeOwnPassword(accountId: string, currentPassword: string, newPassword: string): AccountSnapshot {
    const row = this.row(accountId);
    if (!row || row.disabled_at) throw notFound("Account");
    if (!verifyPassword(row.password_scrypt, currentPassword)) {
      throw new MissionGoError("invalid_credentials", "The current password is not correct.", 401);
    }
    const password = assertPassword(newPassword);
    if (verifyPassword(row.password_scrypt, password)) {
      throw invalidInput("Choose a password different from the current one.");
    }
    const now = new Date().toISOString();
    this.database.connection
      .prepare("UPDATE accounts SET password_scrypt = ?, credentials_changed_at = ?, updated_at = ? WHERE id = ?")
      .run(hashPassword(password), now, now, accountId);
    return this.getAccount(accountId);
  }

  /** Verify a sign-in. Returns nothing for a wrong password, an unknown email, or a suspended account. */
  verifyCredentials(email: string, password: string): AccountSnapshot | undefined {
    const row = this.database.connection
      .prepare("SELECT * FROM accounts WHERE email = ? COLLATE NOCASE")
      .get(email.trim()) as unknown as AccountRow | undefined;
    if (!row || row.disabled_at) return undefined;
    if (!verifyPassword(row.password_scrypt, password)) return undefined;
    return mapAccount(row);
  }

  /**
   * Whether a signed session or AI token is still good for this account.
   *
   * The signature only proves the server minted it. Everything that should end a
   * session early -- the account was deleted, suspended, or its credentials
   * changed -- is recorded here, not in the token.
   *
   * `credentialsAt` is the stamp the token was signed under, and it has to match
   * exactly. "Issued after the change" would be wrong in both directions at
   * once: tokens carry whole seconds, so it would refuse the replacement cookie
   * minted in the same second as the password change, and admit a stale one from
   * that same second.
   */
  resolveActive(accountId: string, credentialsAt: number): AccountSnapshot | undefined {
    const row = this.row(accountId);
    if (!row || row.disabled_at) return undefined;
    if (Date.parse(row.credentials_changed_at) !== credentialsAt) return undefined;
    return mapAccount(row);
  }

  /**
   * The account behind a personal access token (AND-288): alive is the only
   * question. A PAT is the machine's own credential, not a session of the
   * person's -- a password change must not silently stop every CI job, so the
   * credentials stamp is deliberately not compared. Revoking the token or
   * disabling the account is the explicit off switch.
   */
  activeAccount(accountId: string): AccountSnapshot | undefined {
    const row = this.row(accountId);
    if (!row || row.disabled_at) return undefined;
    return mapAccount(row);
  }

  /** The stamp to sign into a token so `resolveActive` will accept it. */
  credentialsStamp(account: AccountSnapshot): number {
    return Date.parse(account.credentialsChangedAt);
  }

  /**
   * The account, if it still exists and is still enabled.
   *
   * For credentials that stand on their own rather than on a password -- a
   * machine's node token, which the console can revoke individually. Changing a
   * password must not silently unpair every Mac, so `credentials_changed_at` is
   * deliberately not consulted here.
   */
  findActive(accountId: string): AccountSnapshot | undefined {
    const row = this.row(accountId);
    return !row || row.disabled_at ? undefined : mapAccount(row);
  }

  listPermissions(accountId: string): readonly ProductPermission[] {
    const rows = this.database.connection
      .prepare("SELECT product_id, can_view, can_operate, can_use_ai FROM account_products WHERE account_id = ?")
      .all(accountId) as unknown as PermissionRow[];
    return rows.map((row) => ({
      productId: row.product_id,
      canView: row.can_view === 1,
      canOperate: row.can_operate === 1,
      canUseAi: row.can_use_ai === 1,
    }));
  }

  /**
   * The accounts a product's creator may pick from when granting access
   * (AND-390).
   *
   * Only accounts that can be granted something: a suspended account is not
   * grantable, so it never appears. Matching is a case-insensitive substring of
   * the address or the nickname, which is what a picker's search box sends.
   *
   * The result is capped: the picker lists everyone on an empty query, and an
   * unbounded answer would grow with the workspace rather than with what one
   * person can read. Typing narrows it, so the cap only hides accounts nobody
   * searched for.
   */
  listGrantableAccounts(query: string, limit = MAX_GRANTABLE_ACCOUNT_RESULTS): readonly GrantableAccountSummary[] {
    const needle = query.trim().toLocaleLowerCase();
    return this.listAccounts()
      .filter((account) => !account.disabledAt)
      .map((account) => ({
        id: account.id,
        email: account.email,
        ...(account.nickname ? { nickname: account.nickname } : {}),
      }))
      .filter((account) => !needle
        || account.email.toLocaleLowerCase().includes(needle)
        || (account.nickname ?? "").toLocaleLowerCase().includes(needle))
      .sort((left, right) => (left.nickname ?? left.email).localeCompare(right.nickname ?? right.email)
        || left.email.localeCompare(right.email))
      .slice(0, limit);
  }

  /**
   * The same relation read from the product's side: every account, and what it
   * holds on this one product.
   *
   * Administrators are included and marked, because a list of "who can reach
   * this product" that silently omits the people who reach everything is a list
   * that misleads.
   *
   * `rosterHidden` is for a caller who may administer this product without being
   * allowed to know who else has an account here -- a product's creator
   * (AND-58). It keeps the accounts that actually hold something on this
   * product, plus the administrators, and drops everyone else: an account with
   * no row is not part of the answer to "who can reach this product", and
   * listing it would hand a member the whole roster of emails. Administrators
   * stay for the reason above; they are the one group a member learns about, and
   * they are who a member goes to for an account in the first place.
   *
   * The caller passes this rather than the store deciding, because the store
   * does not know which door the request came through.
   */
  listProductAccess(productId: string, options: { rosterHidden?: boolean } = {}): readonly ProductAccessEntry[] {
    const accounts = this.listAccounts();
    const rows = this.database.connection
      .prepare("SELECT account_id, can_view, can_operate, can_use_ai FROM account_products WHERE product_id = ?")
      .all(productId) as unknown as Array<PermissionRow & { account_id: string }>;
    const byAccount = new Map(rows.map((row) => [row.account_id, row]));
    return accounts
      .filter((account) => !options.rosterHidden || account.role === "admin" || byAccount.has(account.id) || this.isProjectAdministrator(account,productId))
      .map((account) => {
        const row = byAccount.get(account.id);
        return {
          aiScope: account.aiScope,
          effective: {
            canView: this.allows(account, productId, "view"),
            canOperate: this.allows(account, productId, "operate"),
            canUseAi: this.allows(account, productId, "ai"),
          },
          account: { id: account.id, email: account.email, role: account.role },
          permission: {
            productId,
            canView: row?.can_view === 1,
            canOperate: row?.can_operate === 1,
            canUseAi: row?.can_use_ai === 1,
          },
          reachesByRole: account.role === "admin",
        };
      });
  }

  /**
   * The account to hand a product permission to, found by the email someone
   * typed.
   *
   * `COLLATE NOCASE`, like `verifyCredentials`, because the column is unique
   * that way and `normalizeEmail` only trims: without it "Member@Example.com"
   * comes back empty and the caller is told the address has no account, which is
   * a lie that looks like a typo.
   *
   * A suspended account is not grantable and comes back undefined -- the same
   * answer as an address nobody holds. Writing the row would show up in the
   * editor as if it had worked while the account's sessions and tokens stay
   * refused, and telling the caller "suspended" instead of "no such account"
   * would leak a fact about an account they are not allowed to enumerate.
   */
  findGrantableByEmail(email: string): AccountSnapshot | undefined {
    const row = this.database.connection
      .prepare("SELECT * FROM accounts WHERE email = ? COLLATE NOCASE")
      .get(email.trim()) as unknown as AccountRow | undefined;
    if (!row || row.disabled_at) return undefined;
    return mapAccount(row);
  }

  /**
   * Set who reaches one product, from the product's side.
   *
   * Only this product's rows are touched: the caller is looking at one product
   * and cannot see what else an account holds, so replacing the whole set --
   * the way the account-side editor does -- would silently revoke permissions
   * that were never on screen.
   */
  replaceProductAccess(productId: string, entries: readonly { accountId: string; permission: Omit<ProductPermission, "productId"> }[], actorId?:string): void {
    const now = new Date().toISOString();
    this.database.transaction(() => {
      const accessSnapshot=()=>({permissions:this.database.connection.prepare("SELECT account_id,can_view,can_operate,can_use_ai FROM account_products WHERE product_id=? ORDER BY account_id").all(productId),
        scopes:entries.map(entry=>({accountId:entry.accountId,aiScope:this.getAccount(entry.accountId).aiScope}))});
      const before=accessSnapshot();
      for (const entry of entries) {
        this.getAccount(entry.accountId);
        const canOperate = entry.permission.canOperate;
        const canUseAi = entry.permission.canUseAi;
        const canView = entry.permission.canView || canOperate || canUseAi;
        if (!canView) {
          this.database.connection
            .prepare("DELETE FROM account_products WHERE account_id = ? AND product_id = ?")
            .run(entry.accountId, productId);
          continue;
        }
        this.database.connection
          .prepare(
            `INSERT INTO account_products
               (account_id, product_id, can_view, can_operate, can_use_ai, created_at, updated_at)
             VALUES (?, ?, 1, ?, ?, ?, ?)
             ON CONFLICT (account_id, product_id) DO UPDATE SET
               can_view = 1,
               can_operate = excluded.can_operate,
               can_use_ai = excluded.can_use_ai,
               updated_at = excluded.updated_at`,
          )
          .run(entry.accountId, productId, canOperate ? 1 : 0, canUseAi ? 1 : 0, now, now);
      }
      this.auditAccess("product",productId,before,accessSnapshot(),actorId);
    });
  }

  /** Replace an account's whole permission set. Rows not listed are removed. */
  replacePermissions(accountId: string, permissions: readonly ProductPermission[], aiScope: "all" | "selected" | "none" = "selected", actorId?:string): readonly ProductPermission[] {
    const before={aiScope:this.getAccount(accountId).aiScope,permissions:this.listPermissions(accountId)};
    const now = new Date().toISOString();
    this.database.transaction(() => {
      this.database.connection.prepare("UPDATE accounts SET ai_scope=? WHERE id=?").run(aiScope,accountId);
      this.database.connection.prepare("DELETE FROM account_products WHERE account_id = ?").run(accountId);
      for (const permission of permissions) {
        // Operating on a product you cannot see, or reading it through an AI
        // client you cannot read it yourself, are not states worth storing.
        const canOperate = permission.canOperate;
        const canUseAi = permission.canUseAi;
        const canView = permission.canView || canOperate || canUseAi;
        if (!canView) continue;
        this.database.connection
          .prepare(
            `INSERT INTO account_products
               (account_id, product_id, can_view, can_operate, can_use_ai, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(accountId, permission.productId, 1, canOperate ? 1 : 0, canUseAi ? 1 : 0, now, now);
      }
      this.auditAccess("account",accountId,before,{aiScope,permissions:this.listPermissions(accountId)},actorId);
    });
    return this.listPermissions(accountId);
  }

  private auditAccess(kind:string,id:string,before:unknown,after:unknown,actorId?:string):void {
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    this.database.connection.prepare("INSERT INTO account_access_audit VALUES (?,?,?,?,?,?,?,?)").run(randomUUID(),actorId ? "human" : "system",actorId ?? null,kind,id,JSON.stringify(before),JSON.stringify(after),new Date().toISOString());
  }

  /**
   * Give the creator of a new product full reach over it.
   *
   * Without this a member creates a product and immediately cannot see it,
   * which looks exactly like the creation having failed.
   */
  grantCreatorPermissions(accountId: string, productId: string): void {
    const now = new Date().toISOString();
    this.database.connection.prepare("INSERT OR IGNORE INTO product_administrators VALUES (?,?,?,?)").run(productId,accountId,accountId,now);
    if (this.getAccount(accountId).role === "admin") return;
    this.database.connection
      .prepare(
        `INSERT INTO account_products
           (account_id, product_id, can_view, can_operate, can_use_ai, created_at, updated_at)
         VALUES (?, ?, 1, 1, 1, ?, ?)
         ON CONFLICT (account_id, product_id)
         DO UPDATE SET can_view = 1, can_operate = 1, can_use_ai = 1, updated_at = excluded.updated_at`,
      )
      .run(accountId, productId, now, now);
  }

  /** Explicit project roles are independent of the ordinary capability rows. */
  projectAdministratorIds(productId: string): string[] {
    return (this.database.connection.prepare("SELECT account_id FROM product_administrators WHERE product_id=? ORDER BY account_id")
      .all(productId) as unknown as Array<{account_id:string}>).map(row => row.account_id);
  }

  isProjectAdministrator(account: AccountSnapshot, productId: string): boolean {
    return !account.disabledAt && Boolean(this.database.connection.prepare("SELECT 1 FROM product_administrators WHERE product_id=? AND account_id=?").get(productId,account.id));
  }

  administeredProductIds(accountId: string): string[] {
    return (this.database.connection.prepare("SELECT product_id FROM product_administrators WHERE account_id=? ORDER BY product_id")
      .all(accountId) as unknown as Array<{product_id:string}>).map(row => row.product_id);
  }

  replaceProjectAdministrators(productId: string, accountIds: string[], expectedAccountIds: string[], grantedBy: string): string[] {
    return this.database.transaction(() => {
      if (JSON.stringify(this.projectAdministratorIds(productId)) !== JSON.stringify([...new Set(expectedAccountIds)].sort())) {
        throw conflict("project_administrators_changed", "项目管理员已发生变化，请刷新后重试。");
      }
      const before = this.projectAdministratorIds(productId);
      const ids = [...new Set(accountIds)].sort();
      this.database.connection.prepare("INSERT INTO project_role_audit VALUES (?,?,?,?,?,?)").run(randomUUID(),productId,grantedBy,JSON.stringify(before),JSON.stringify(ids),new Date().toISOString());
      for (const id of ids) if (!this.findActive(id) && !this.projectAdministratorIds(productId).includes(id)) throw invalidInput("请选择未停用的账号作为项目管理员。");
      this.database.connection.prepare("DELETE FROM product_administrators WHERE product_id=?").run(productId);
      const insert = this.database.connection.prepare("INSERT INTO product_administrators(product_id,account_id,granted_by,created_at) VALUES (?,?,?,?)");
      for (const id of ids) insert.run(productId,id,grantedBy,new Date().toISOString());
      return ids;
    });
  }

  /** Current roles grant project governance; AI scope is an explicit independent setting. */
  allows(account: AccountSnapshot, productId: string, capability: ProductCapability): boolean {
    if (account.disabledAt) return false;
    if (capability === "ai") {
      if (account.aiScope === "none") return false;
      if (account.aiScope === "all") return this.allows(account,productId,"view");
    }
    if (account.role === "admin" && !(capability === "ai" && this.hasAiLimit(account.id))) return true;
    if (capability !== "ai" && this.isProjectAdministrator(account,productId)) return true;
    const row = this.database.connection
      .prepare("SELECT can_view, can_operate, can_use_ai FROM account_products WHERE account_id = ? AND product_id = ?")
      .get(account.id, productId) as unknown as PermissionRow | undefined;
    if (!row) return false;
    if (capability === "operate") return row.can_operate === 1;
    if (capability === "ai") return row.can_use_ai === 1;
    return row.can_view === 1 || row.can_operate === 1 || row.can_use_ai === 1;
  }

  /** The products this account reaches, or `"*"` for everything. See `allows`. */
  reachableProductIds(account: AccountSnapshot, capability: ProductCapability): "*" | readonly string[] {
    if (account.disabledAt) return [];
    if (capability === "ai" && account.aiScope === "none") return [];
    if (capability === "ai" && account.aiScope === "all") return this.reachableProductIds(account,"view");
    if (account.role === "admin" && capability !== "ai") return "*";
    const column = capability === "operate" ? "can_operate" : capability === "ai" ? "can_use_ai" : "can_view";
    const rows = this.database.connection
      .prepare(`SELECT product_id FROM account_products WHERE account_id = ? AND ${column} = 1`)
      .all(account.id) as unknown as Array<{ product_id: string }>;
    const administered = capability !== "ai" && !account.disabledAt
      ? this.database.connection.prepare("SELECT product_id FROM product_administrators WHERE account_id=?").all(account.id) as unknown as Array<{product_id:string}> : [];
    return [...new Set([...rows,...administered].map(row => row.product_id))];
  }

  /** Explicitly bounded AI scope, including an empty selection or a complete prohibition. */
  hasAiLimit(accountId: string): boolean {
    return this.getAccount(accountId).aiScope !== "all";
  }

  /** Record an authorization as it is handed out, so it can later be listed and revoked. */
  recordAiAuthorization(input: {
    readonly tokenId: string;
    readonly accountId: string;
    readonly clientId: string;
    readonly scopes: readonly string[];
    readonly issuedAt: number;
    readonly expiresAt: number;
  }): void {
    this.database.connection
      .prepare(
        `INSERT OR REPLACE INTO ai_authorizations
           (id, account_id, client_id, scopes_json, issued_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.tokenId,
        input.accountId,
        input.clientId,
        JSON.stringify([...input.scopes]),
        new Date(input.issuedAt * 1_000).toISOString(),
        new Date(input.expiresAt * 1_000).toISOString(),
      );
  }

  /**
   * Whether this authorization has been cut off.
   *
   * Only a row that exists and carries a revocation refuses. A token with no row
   * predates the table and stays valid until it expires -- shipping revocation
   * must not itself revoke everything.
   */
  aiAuthorizationRevoked(tokenId: string): boolean {
    const row = this.database.connection
      .prepare("SELECT revoked_at FROM ai_authorizations WHERE id = ?")
      .get(tokenId) as unknown as { revoked_at: string | null } | undefined;
    return row?.revoked_at != null;
  }

  /**
   * Note that an authorization was used, at most once every few minutes.
   *
   * "Last used" is what tells a reader which of five connected clients is the
   * one they forgot about. Writing it on every MCP call would put a database
   * write in front of every read for a field nobody needs to the second.
   */
  touchAiAuthorization(tokenId: string, now = Date.now()): void {
    const stamp = new Date(now).toISOString();
    this.database.connection
      .prepare(
        `UPDATE ai_authorizations
         SET last_used_at = ?
         WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)`,
      )
      .run(stamp, tokenId, new Date(now - AI_AUTHORIZATION_TOUCH_INTERVAL_MS).toISOString());
  }

  /** Live authorizations for one account, newest first. Expired and revoked ones are left out. */
  listAiAuthorizations(accountId: string, now = Date.now()): readonly AiAuthorizationSnapshot[] {
    const rows = this.database.connection
      .prepare(
        `SELECT id, client_id, scopes_json, issued_at, expires_at, last_used_at, kind, name, token_hash
         FROM ai_authorizations
         WHERE account_id = ? AND revoked_at IS NULL AND expires_at > ?
         ORDER BY issued_at DESC`,
      )
      .all(accountId, new Date(now).toISOString()) as unknown as AiAuthorizationRow[];
    return rows.map((row) => ({
      id: row.id,
      clientId: row.client_id,
      scopes: JSON.parse(row.scopes_json) as string[],
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
      ...(row.kind && row.kind !== "oauth" ? { kind: row.kind } : {}),
      ...(row.kind === "pat" && row.name ? { name: row.name } : {}),
      ...(row.token_hash ? { tokenHash: row.token_hash } : {}),
    }));
  }

  /** Cut one authorization off. The client has to be authorized again to come back. */
  revokeAiAuthorization(accountId: string, tokenId: string): void {
    const changes = this.database.connection
      .prepare("UPDATE ai_authorizations SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL")
      .run(new Date().toISOString(), tokenId, accountId);
    // Scoped to the account on purpose: revoking by id alone would let one
    // account cut off another's client, and answering "not found" keeps it from
    // learning whether the id exists.
    if (Number(changes.changes) === 0) throw notFound("Authorization");
  }

  // ---- Personal access tokens (AND-288) ----

  /**
   * Mint a personal access token for an account: a named, console-created
   * credential for machines that cannot complete a browser flow. The plaintext
   * is returned exactly once; only its SHA-256 is stored, so the console can
   * never show it again and a leaked database copy cannot sign in.
   */
  createPersonalAccessToken(input: {
    readonly accountId: string;
    readonly name: string;
    readonly scopes: readonly string[];
    readonly expiresAt: Date;
  }): { readonly id: string; readonly token: string; readonly expiresAt: string } {
    const name = input.name.trim().slice(0, 80);
    if (!name) throw invalidInput("Give the token a name.");
    const id = randomUUID();
    const token = `mgpat_${randomBytes(32).toString("base64url")}`;
    const now = new Date().toISOString();
    this.database.connection
      .prepare(
        `INSERT INTO ai_authorizations (id, account_id, client_id, scopes_json, issued_at, expires_at, kind, name, token_hash)
         VALUES (?, ?, ?, ?, ?, ?, 'pat', ?, ?)`,
      )
      .run(id, input.accountId, "pat", JSON.stringify([...input.scopes]), now, input.expiresAt.toISOString(), name, sha256Hex(token));
    return { id, token, expiresAt: input.expiresAt.toISOString() };
  }

  /**
   * Why a `mgpat_` token did not resolve (AND-306). Revocation and expiry are
   * the holder's own facts and safe to name; every other miss -- wrong hash,
   * wrong kind, not a PAT at all -- stays one vague "invalid".
   */
  inspectPersonalAccessToken(token: string, now = Date.now()):
    | { readonly account: { readonly accountId: string; readonly tokenId: string; readonly scopes: readonly string[]; readonly expiresAt: number }; readonly failure?: undefined }
    | { readonly account?: undefined; readonly failure: "token_invalid" | "token_revoked" | "token_expired" } {
    if (!token.startsWith("mgpat_")) return { failure: "token_invalid" };
    const row = this.database.connection
      .prepare(
        `SELECT id, account_id, scopes_json, expires_at, revoked_at FROM ai_authorizations
         WHERE token_hash = ? AND kind = 'pat'`,
      )
      .get(sha256Hex(token)) as unknown as {
      id: string;
      account_id: string;
      scopes_json: string;
      expires_at: string;
      revoked_at: string | null;
    } | undefined;
    if (!row) return { failure: "token_invalid" };
    if (row.revoked_at) return { failure: "token_revoked" };
    if (Date.parse(row.expires_at) <= now) return { failure: "token_expired" };
    return {
      account: {
        accountId: row.account_id,
        tokenId: row.id,
        scopes: JSON.parse(row.scopes_json) as string[],
        expiresAt: Date.parse(row.expires_at) / 1_000,
      },
    };
  }

  /**
   * Resolve a presented `mgpat_` token to its account. Deliberately not bound
   * to credentials_changed_at: a token is the machine's credential, and
   * rotating a human's password should not silently stop every CI job -- the
   * explicit revocations (this row, the account) still stop it on the spot.
   */
  personalAccessTokenAccount(token: string, now = Date.now()): {
    readonly accountId: string;
    readonly tokenId: string;
    readonly scopes: readonly string[];
    readonly expiresAt: number;
  } | undefined {
    return this.inspectPersonalAccessToken(token, now).account;
  }

  // ---- Refresh tokens (AND-288) ----

  /**
   * Issue a one-shot refresh token under an existing authorization. Rotating
   * later marks this row used and issues a fresh one; the authorization row is
   * the family they both belong to, so revoking it in the console ends every
   * refresh with no extra bookkeeping.
   */
  issueRefreshToken(input: {
    readonly authorizationId: string;
    readonly accountId: string;
    readonly clientId: string;
    readonly scopes: readonly string[];
    readonly credentialsAt: number;
    readonly expiresAt: Date;
  }): string {
    const token = `mgrt_${randomBytes(32).toString("base64url")}`;
    this.database.connection
      .prepare(
        `INSERT INTO ai_refresh_tokens (id, authorization_id, token_hash, client_id, scopes_json, credentials_at, issued_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        input.authorizationId,
        sha256Hex(token),
        input.clientId,
        JSON.stringify([...input.scopes]),
        input.credentialsAt,
        new Date().toISOString(),
        input.expiresAt.toISOString(),
      );
    return token;
  }

  /**
   * Exchange a refresh token for a new access token and a fresh refresh.
   *
   * A used token showing up again is a replay -- either the client lost the
   * rotation and kept the old copy, or someone else has it. Both end the whole
   * authorization: the family is only as trustworthy as its weakest copy.
   */
  consumeRefreshToken(input: {
    readonly token: string;
    readonly clientId: string;
  }, now = Date.now()): {
    readonly kind: "issued";
    readonly accountId: string;
    readonly authorizationId: string;
    readonly scopes: readonly string[];
    readonly credentialsAt: number;
  } | { readonly kind: "denied" } {
    if (!input.token.startsWith("mgrt_")) return { kind: "denied" };
    const row = this.database.connection
      .prepare("SELECT * FROM ai_refresh_tokens WHERE token_hash = ?")
      .get(sha256Hex(input.token)) as unknown as {
      id: string;
      authorization_id: string;
      token_hash: string;
      client_id: string;
      scopes_json: string;
      credentials_at: number;
      issued_at: string;
      expires_at: string;
      used_at: string | null;
    } | undefined;
    if (!row) return { kind: "denied" };

    const family = this.database.connection
      .prepare("SELECT account_id, revoked_at FROM ai_authorizations WHERE id = ?")
      .get(row.authorization_id) as unknown as { account_id: string; revoked_at: string | null } | undefined;
    const expired = Date.parse(row.expires_at) <= now;
    if (!family || family.revoked_at != null || row.client_id !== input.clientId || expired) {
      this.database.connection
        .prepare("DELETE FROM ai_refresh_tokens WHERE token_hash = ?")
        .run(row.token_hash);
      return { kind: "denied" };
    }
    if (row.used_at != null) {
      // Replay: burn the family. The honest client still holds the newest
      // refresh and will be told to authorize again, same as a revoked one.
      this.database.connection
        .prepare("UPDATE ai_authorizations SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
        .run(new Date().toISOString(), row.authorization_id);
      this.database.connection
        .prepare("DELETE FROM ai_refresh_tokens WHERE authorization_id = ?")
        .run(row.authorization_id);
      return { kind: "denied" };
    }
    this.database.connection
      .prepare("UPDATE ai_refresh_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL")
      .run(new Date().toISOString(), row.id);
    return {
      kind: "issued",
      accountId: family.account_id,
      authorizationId: row.authorization_id,
      scopes: JSON.parse(row.scopes_json) as string[],
      credentialsAt: row.credentials_at,
    };
  }

  private writeFontScale(accountId: string, fontScale: FontScale, now: string): void {
    this.database.connection
      .prepare("UPDATE accounts SET font_scale = ?, updated_at = ? WHERE id = ?")
      .run(fontScale, now, accountId);
  }

  private writeConsoleFontScale(accountId: string, consoleFontScale: FontScale, now: string): void {
    this.database.connection
      .prepare("UPDATE accounts SET console_font_scale = ?, updated_at = ? WHERE id = ?")
      .run(consoleFontScale, now, accountId);
  }

  private writeNickname(accountId: string, nickname: string | null, now: string): void {
    // No UNIQUE on the column, so there is no conflict to catch here -- which is
    // the whole difference from writeEmail below.
    this.database.connection
      .prepare("UPDATE accounts SET nickname = ?, updated_at = ? WHERE id = ?")
      .run(nickname, now, accountId);
  }

  private writeEmail(accountId: string, email: string, now: string): void {
    try {
      this.database.connection
        .prepare("UPDATE accounts SET email = ?, updated_at = ? WHERE id = ?")
        .run(email, now, accountId);
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw conflict("account_email_conflict", "That email address already has an account.");
      }
      throw error;
    }
  }

  private assertNotLastActiveAdmin(accountId: string): void {
    const remaining = this.database.connection
      .prepare("SELECT COUNT(*) AS total FROM accounts WHERE role = 'admin' AND disabled_at IS NULL AND id <> ?")
      .get(accountId) as unknown as { total: number };
    if (remaining.total === 0) {
      throw conflict("last_admin_required", "The last active administrator cannot be removed or demoted.");
    }
  }

  private row(accountId: string): AccountRow | undefined {
    return this.database.connection
      .prepare("SELECT * FROM accounts WHERE id = ?")
      .get(accountId) as unknown as AccountRow | undefined;
  }
}

function mapAccount(row: AccountRow): AccountSnapshot {
  return {
    id: row.id,
    email: row.email,
    ...(row.nickname ? { nickname: row.nickname } : {}),
    // The column's CHECK keeps this on the list; a value that somehow is not
    // falls back rather than handing an unknown size to the console.
    fontScale: isFontScale(row.font_scale) ? row.font_scale : DEFAULT_FONT_SCALE,
    // A second value on the same list; a junk column falls back rather than
    // handing an unknown size to the console.
    consoleFontScale: isFontScale(row.console_font_scale) ? row.console_font_scale : DEFAULT_CONSOLE_FONT_SCALE,
    role: row.role,
    aiScope: row.ai_scope,
    ...(row.disabled_at ? { disabledAt: row.disabled_at } : {}),
    credentialsChangedAt: row.credentials_changed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
