import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Collection, Db, Document } from 'mongodb';

const FIRST_ADMIN_ID = 'primary';
const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;

interface AdminDocument extends Document {
  _id: string;
  email: string;
  displayName: string;
  passwordHash: string;
  createdAt: Date;
  updatedAt: Date;
}

interface SessionDocument extends Document {
  tokenHash: string;
  adminId: string;
  createdAt: Date;
  expiresAt: Date;
}

export interface AdminIdentity {
  id: string;
  email: string;
  displayName: string;
}

export interface AdminCredentials {
  email: string;
  password: string;
}

export interface AdminBootstrapInput extends AdminCredentials {
  displayName: string;
}

export interface AdminSessionResult {
  admin: AdminIdentity;
  token: string;
}

export type AdminAuthFailure = 'admin_exists';
type AdditionalAdminResult = 'created' | 'email_exists' | 'setup_required';

export interface AdminAuthService {
  getStatus(): Promise<{ adminExists: boolean }>;
  bootstrap(input: AdminBootstrapInput): Promise<{ ok: true; value: AdminSessionResult } | { ok: false; reason: AdminAuthFailure }>;
  login(input: AdminCredentials): Promise<AdminSessionResult | undefined>;
  getSession(token: string | undefined): Promise<AdminIdentity | undefined>;
  logout(token: string | undefined): Promise<void>;
  readonly cookieSecure: boolean;
}

function normalizeEmail(email: string): string {
  return email.trim().toLocaleLowerCase('en-US');
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function identity(admin: AdminDocument): AdminIdentity {
  return { id: admin._id, email: admin.email, displayName: admin.displayName };
}

export class MongoAdminAuthService implements AdminAuthService {
  private readonly admins: Collection<AdminDocument>;
  private readonly sessions: Collection<SessionDocument>;
  readonly cookieSecure: boolean;

  constructor(database: Db, options: { cookieSecure: boolean }) {
    this.admins = database.collection<AdminDocument>('admins');
    this.sessions = database.collection<SessionDocument>('admin_sessions');
    this.cookieSecure = options.cookieSecure;
  }

  async initialize(): Promise<void> {
    await Promise.all([
      this.admins.createIndex({ email: 1 }, { unique: true, name: 'admin_email_unique' }),
      this.sessions.createIndex({ tokenHash: 1 }, { unique: true, name: 'admin_session_hash_unique' }),
      this.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'admin_session_ttl' }),
      this.sessions.createIndex({ adminId: 1, expiresAt: 1 }, { name: 'admin_session_lookup' })
    ]);
  }

  async getStatus(): Promise<{ adminExists: boolean }> {
    const adminExists = Boolean(await this.admins.findOne({}, { projection: { _id: 1 } }));
    return { adminExists };
  }

  async bootstrap(input: AdminBootstrapInput): Promise<{ ok: true; value: AdminSessionResult } | { ok: false; reason: AdminAuthFailure }> {
    if ((await this.getStatus()).adminExists) {
      return { ok: false, reason: 'admin_exists' };
    }

    const admin = await this.insertAdmin(FIRST_ADMIN_ID, input);
    if (!admin) return { ok: false, reason: 'admin_exists' };

    return { ok: true, value: await this.createSession(admin) };
  }

  async createAdditionalAdmin(input: AdminBootstrapInput): Promise<AdditionalAdminResult> {
    if (!(await this.getStatus()).adminExists) return 'setup_required';

    return await this.insertAdmin(randomUUID(), input) ? 'created' : 'email_exists';
  }

  private async insertAdmin(id: string, input: AdminBootstrapInput): Promise<AdminDocument | undefined> {
    const now = new Date();
    const admin: AdminDocument = {
      _id: id,
      email: normalizeEmail(input.email),
      displayName: input.displayName.trim(),
      passwordHash: await Bun.password.hash(input.password),
      createdAt: now,
      updatedAt: now
    };

    try {
      await this.admins.insertOne(admin);
    } catch (error) {
      if (isDuplicateKey(error)) return undefined;
      throw error;
    }

    return admin;
  }

  async login(input: AdminCredentials): Promise<AdminSessionResult | undefined> {
    const admin = await this.admins.findOne({ email: normalizeEmail(input.email) });
    if (!admin) return undefined;
    let valid = false;
    try {
      valid = await Bun.password.verify(input.password, admin.passwordHash);
    } catch {
      valid = false;
    }
    if (!valid) return undefined;
    return this.createSession(admin);
  }

  async getSession(token: string | undefined): Promise<AdminIdentity | undefined> {
    if (!token || token.length > 256) return undefined;
    const session = await this.sessions.findOne({ tokenHash: tokenHash(token), expiresAt: { $gt: new Date() } });
    if (!session) return undefined;
    const admin = await this.admins.findOne({ _id: session.adminId });
    return admin ? identity(admin) : undefined;
  }

  async logout(token: string | undefined): Promise<void> {
    if (!token || token.length > 256) return;
    await this.sessions.deleteOne({ tokenHash: tokenHash(token) });
  }

  private async createSession(admin: AdminDocument): Promise<AdminSessionResult> {
    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    await this.sessions.insertOne({
      tokenHash: tokenHash(token),
      adminId: admin._id,
      createdAt: now,
      expiresAt: new Date(now.getTime() + SESSION_LIFETIME_MS)
    });
    return { admin: identity(admin), token };
  }
}

function isDuplicateKey(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}

export function readManagerOrigin(env: Record<string, string | undefined> = Bun.env): string | undefined {
  const value = env.MANAGER_ORIGIN?.trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const localHttp = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
    if (url.protocol !== 'https:' && !localHttp) {
      throw new Error('MANAGER_ORIGIN must use HTTPS outside local development.');
    }
    if (url.pathname !== '/' || url.search || url.hash) {
      throw new Error('MANAGER_ORIGIN must contain only the origin, without a path or query.');
    }
    return url.origin;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('MANAGER_ORIGIN')) throw error;
    throw new Error('MANAGER_ORIGIN must be a valid origin URL.');
  }
}

export function isAllowedManagerOrigin(request: Request, configuredOrigin: string | undefined): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return false;
  let normalized: string;
  try {
    normalized = new URL(origin).origin;
  } catch {
    return false;
  }
  if (configuredOrigin) return normalized === configuredOrigin;
  try {
    return normalized === new URL(request.url).origin;
  } catch {
    return false;
  }
}

export function readAdminSessionToken(cookieHeader: string | null): string | undefined {
  for (const part of cookieHeader?.split(';') ?? []) {
    const [name, ...rest] = part.trim().split('=');
    if (name !== 'itc_admin_session') continue;
    const token = rest.join('=');
    return token || undefined;
  }
  return undefined;
}

export const ADMIN_SESSION_COOKIE_NAME = 'itc_admin_session';
export const ADMIN_SESSION_MAX_AGE_SECONDS = SESSION_LIFETIME_MS / 1000;
