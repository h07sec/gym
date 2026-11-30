import type {
  DbClient,
  DbCollection,
  DbDocRef,
  DbDocSnap,
  DbQuery,
  DbQueryDocSnap,
  DbQuerySnap,
  DbTransaction,
} from '../src/server/firestore-types';

const SERVER_TIMESTAMP_MARKER = '__gymos_firestore_server_timestamp__';

export function firestoreServerTimestamp(): Record<string, true> {
  return { [SERVER_TIMESTAMP_MARKER]: true };
}

type ServiceAccount = {
  project_id: string;
  client_email: string;
  private_key: string;
};

type FirestoreValue = Record<string, unknown>;
type Filter = { field: string; op: string; value: unknown };
type Sort = { field: string; direction: 'ASCENDING' | 'DESCENDING' };

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function pemBytes(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s/g, '');
  const binary = atob(body);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function isServerTimestamp(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as Record<string, unknown>)[SERVER_TIMESTAMP_MARKER] === true,
  );
}

function encodeValue(value: unknown): FirestoreValue {
  if (value === null) return { nullValue: null };
  if (value === undefined) return { nullValue: null };
  if (isServerTimestamp(value)) return { nullValue: null };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? { integerValue: String(value) }
      : { doubleValue: value };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map(encodeValue) } };
  }
  if (typeof value === 'object') {
    const fields: Record<string, FirestoreValue> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (child !== undefined && !isServerTimestamp(child)) fields[key] = encodeValue(child);
    }
    return { mapValue: { fields } };
  }
  return { nullValue: null };
}

function decodeValue(value: FirestoreValue): unknown {
  if ('nullValue' in value) return null;
  if ('stringValue' in value) return value.stringValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('timestampValue' in value) return new Date(String(value.timestampValue));
  if ('referenceValue' in value) return value.referenceValue;
  if ('arrayValue' in value) {
    const values = (value.arrayValue as { values?: FirestoreValue[] })?.values || [];
    return values.map(decodeValue);
  }
  if ('mapValue' in value) {
    const fields = (value.mapValue as { fields?: Record<string, FirestoreValue> })?.fields || {};
    return Object.fromEntries(Object.entries(fields).map(([key, child]) => [key, decodeValue(child)]));
  }
  return undefined;
}

function decodeFields(fields: Record<string, FirestoreValue> | undefined): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields || {}).map(([key, value]) => [key, decodeValue(value)]),
  );
}

function collectTransforms(
  value: Record<string, unknown>,
  prefix = '',
): { fieldPath: string; setToServerValue: 'REQUEST_TIME' }[] {
  const transforms: { fieldPath: string; setToServerValue: 'REQUEST_TIME' }[] = [];
  for (const [key, child] of Object.entries(value)) {
    const fieldPath = prefix ? `${prefix}.${key}` : key;
    if (isServerTimestamp(child)) {
      transforms.push({ fieldPath, setToServerValue: 'REQUEST_TIME' });
    } else if (child && typeof child === 'object' && !Array.isArray(child) && !(child instanceof Date)) {
      transforms.push(...collectTransforms(child as Record<string, unknown>, fieldPath));
    }
  }
  return transforms;
}

function firestoreFields(value: Record<string, unknown>): Record<string, FirestoreValue> {
  const fields: Record<string, FirestoreValue> = {};
  for (const [key, child] of Object.entries(value)) {
    if (child !== undefined && !isServerTimestamp(child)) fields[key] = encodeValue(child);
    else if (child && typeof child === 'object' && !isServerTimestamp(child)) {
      fields[key] = encodeValue(child);
    }
  }
  return fields;
}

function fieldPath(path: string): string {
  if (path === '__name__') return '__name__';
  return path.split('.').map((part) =>
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(part) ? part : `\`${part.replace(/\\/g, '\\\\').replace(/\`/g, '\\`')}\``,
  ).join('.');
}

function documentId(name: string): string {
  return name.split('/').pop() || '';
}

function snapshotData(document: FirestoreValue): Record<string, unknown> {
  return decodeFields(document.fields as Record<string, FirestoreValue> | undefined);
}

class RestDocumentSnapshot implements DbDocSnap, DbQueryDocSnap {
  readonly id: string;
  readonly exists: boolean;
  readonly ref: DbDocRef;
  private readonly value?: Record<string, unknown>;

  constructor(ref: DbDocRef, document?: FirestoreValue) {
    this.ref = ref;
    this.id = ref.id;
    this.exists = Boolean(document);
    this.value = document ? snapshotData(document) : undefined;
  }

  data(): Record<string, unknown> {
    return this.value || {};
  }
}

class RestQuerySnapshot implements DbQuerySnap {
  readonly docs: DbQueryDocSnap[];
  readonly empty: boolean;

  constructor(docs: DbQueryDocSnap[]) {
    this.docs = docs;
    this.empty = docs.length === 0;
  }
}

class RestQuery implements DbQuery {
  constructor(
    readonly client: FirestoreRestClient,
    readonly collectionPath: string,
    readonly filters: Filter[] = [],
    readonly sorts: Sort[] = [],
    readonly maxResults?: number,
    readonly cursor?: unknown[],
  ) {}

  where(field: string, op: '==' | '<=' | '<' | '>' | '>=', value: unknown): DbQuery {
    return new RestQuery(this.client, this.collectionPath, [...this.filters, { field, op, value }], this.sorts, this.maxResults, this.cursor);
  }

  orderBy(field: string, direction: 'asc' | 'desc' = 'asc'): DbQuery {
    return new RestQuery(this.client, this.collectionPath, this.filters, [...this.sorts, { field, direction: direction === 'asc' ? 'ASCENDING' : 'DESCENDING' }], this.maxResults, this.cursor);
  }

  limit(limit: number): DbQuery {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('Firestore query limit must be between 1 and 1000.');
    return new RestQuery(this.client, this.collectionPath, this.filters, this.sorts, limit, this.cursor);
  }

  startAfter(...values: unknown[]): DbQuery {
    return new RestQuery(this.client, this.collectionPath, this.filters, this.sorts, this.maxResults, values);
  }

  async get(): Promise<DbQuerySnap> {
    return this.client.runQuery(this, this.collectionPath, this.filters, this.sorts, this.maxResults, this.cursor);
  }
}

class RestCollection extends RestQuery implements DbCollection {
  doc(path?: string): DbDocRef {
    const id = path || crypto.randomUUID();
    if (!id || id.includes('//') || id.startsWith('/') || id.endsWith('/')) {
      throw new Error('Invalid Firestore document path.');
    }
    return new RestDocumentReference(this.client, `${this.collectionPath}/${id}`);
  }
}

class RestDocumentReference implements DbDocRef {
  readonly id: string;
  readonly path: string;

  constructor(private readonly client: FirestoreRestClient, path: string) {
    this.path = path;
    this.id = documentId(path);
  }

  collection(path: string): DbCollection {
    if (!path || path.includes('/')) throw new Error('A subcollection name is required.');
    return new RestCollection(this.client, `${this.path}/${path}`);
  }

  async get(): Promise<DbDocSnap> {
    const document = await this.client.getDocument(this.path);
    return new RestDocumentSnapshot(this, document);
  }

  async set(data: Record<string, unknown>, options?: { merge?: boolean }): Promise<unknown> {
    return this.client.writeDocument(this.path, data, Boolean(options?.merge), false);
  }

  async update(data: Record<string, unknown>): Promise<unknown> {
    return this.client.writeDocument(this.path, data, true, true);
  }
}

type PendingWrite = { path: string; data: Record<string, unknown>; merge: boolean; update: boolean };

class RestTransaction implements DbTransaction {
  readonly writes: PendingWrite[] = [];

  constructor(private readonly client: FirestoreRestClient, private readonly transactionId: string) {}

  async get(ref: DbDocRef): Promise<DbDocSnap>;
  async get(query: DbQuery): Promise<DbQuerySnap>;
  async get(refOrQuery: DbDocRef | DbQuery): Promise<DbDocSnap | DbQuerySnap> {
    if (refOrQuery instanceof RestDocumentReference) {
      const document = await this.client.getDocument(refOrQuery.path, this.transactionId);
      return new RestDocumentSnapshot(refOrQuery, document);
    }
    if (refOrQuery instanceof RestQuery) {
      return this.client.runQuery(
        refOrQuery,
        refOrQuery['collectionPath'],
        refOrQuery['filters'],
        refOrQuery['sorts'],
        refOrQuery['maxResults'],
        refOrQuery['cursor'],
        this.transactionId,
      );
    }
    throw new Error('Unsupported Firestore transaction read.');
  }

  set(ref: DbDocRef, data: Record<string, unknown>, options?: { merge?: boolean }): void {
    this.writes.push({ path: ref.path, data, merge: Boolean(options?.merge), update: false });
  }

  update(ref: DbDocRef, data: Record<string, unknown>): void {
    this.writes.push({ path: ref.path, data, merge: true, update: true });
  }
}

export class FirestoreRestClient implements DbClient {
  private accessToken?: string;
  private tokenExpiresAt = 0;
  private signingKey?: CryptoKey;
  private readonly root: string;

  constructor(
    private readonly account: ServiceAccount,
    databaseId = '(default)',
  ) {
    if (!account.project_id || !account.client_email || !account.private_key) {
      throw new Error('A valid Firebase service account is required for Firestore REST access.');
    }
    this.root = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/databases/${encodeURIComponent(databaseId)}/documents`;
  }

  collection(path: string): DbCollection {
    if (!path || path.startsWith('/') || path.endsWith('/')) throw new Error('Invalid Firestore collection path.');
    return new RestCollection(this, path);
  }

  private async getSigningKey(): Promise<CryptoKey> {
    if (!this.signingKey) {
      this.signingKey = await crypto.subtle.importKey(
        'pkcs8',
        toArrayBuffer(pemBytes(this.account.private_key)),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign'],
      );
    }
    return this.signingKey;
  }

  private async getAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.tokenExpiresAt - 60_000) return this.accessToken;

    const now = Math.floor(Date.now() / 1000);
    const header = base64Url(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
    const claims = base64Url(new TextEncoder().encode(JSON.stringify({
      iss: this.account.client_email,
      scope: 'https://www.googleapis.com/auth/datastore',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })));
    const unsigned = `${header}.${claims}`;
    const signature = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      await this.getSigningKey(),
      toArrayBuffer(new TextEncoder().encode(unsigned)),
    );
    const assertion = `${unsigned}.${base64Url(new Uint8Array(signature))}`;
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    });
    const payload = await response.json() as { access_token?: string; expires_in?: number; error_description?: string };
    if (!response.ok || !payload.access_token) {
      throw new Error(`Google OAuth token exchange failed: ${payload.error_description || response.statusText}`);
    }
    this.accessToken = payload.access_token;
    this.tokenExpiresAt = Date.now() + Number(payload.expires_in || 3600) * 1000;
    return this.accessToken;
  }

  private async request(path: string, init: RequestInit = {}): Promise<any> {
    const token = await this.getAccessToken();
    const response = await fetch(`${this.root}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
    });
    const text = await response.text();
    const payload = text ? JSON.parse(text) : {};
    if (!response.ok) {
      const error = new Error(payload?.error?.message || `Firestore REST HTTP ${response.status}`) as Error & { code?: number; status?: number };
      error.code = Number(payload?.error?.status === 'ABORTED' ? 10 : response.status);
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  async getDocument(path: string, transactionId?: string): Promise<FirestoreValue | undefined> {
    const query = transactionId ? `?transaction=${encodeURIComponent(transactionId)}` : '';
    try {
      return await this.request(`/${path.split('/').map(encodeURIComponent).join('/')}${query}`);
    } catch (error) {
      if ((error as { status?: number }).status === 404) return undefined;
      throw error;
    }
  }

  async runQuery(
    _query: RestQuery,
    collectionPath: string,
    filters: Filter[],
    sorts: Sort[],
    maxResults?: number,
    cursor?: unknown[],
    transactionId?: string,
  ): Promise<DbQuerySnap> {
    const segments = collectionPath.split('/');
    const collectionId = segments.pop()!;
    const parent = segments.length ? `/${segments.map(encodeURIComponent).join('/')}` : '';
    const effectiveSorts = [...sorts];
    if (cursor?.length && effectiveSorts.length === 0) {
      effectiveSorts.push({ field: '__name__', direction: 'ASCENDING' });
    }

    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId }],
      ...(filters.length === 1
        ? { where: { fieldFilter: this.toFieldFilter(filters[0]) } }
        : filters.length > 1
          ? { where: { compositeFilter: { op: 'AND', filters: filters.map((filter) => ({ fieldFilter: this.toFieldFilter(filter) })) } } }
          : {}),
      ...(effectiveSorts.length ? { orderBy: effectiveSorts.map((sort) => ({ field: { fieldPath: fieldPath(sort.field) }, direction: sort.direction })) } : {}),
      ...(maxResults ? { limit: maxResults } : {}),
    };

    if (cursor?.length) {
      const cursorValues = cursor.map((value, index) => {
        if (value instanceof RestDocumentSnapshot) {
          const data = value.data() || {};
          const order = effectiveSorts[index]?.field;
          if (order === '__name__') return { referenceValue: `projects/${this.account.project_id}/databases/${this.databaseId}/documents/${value.ref.path}` };
          return encodeValue(data[order || 'id']);
        }
        return encodeValue(value);
      });
      (structuredQuery as any).startAt = { values: cursorValues, before: false };
    }

    const result = await this.request(`${parent}:runQuery`, {
      method: 'POST',
      body: JSON.stringify({
        structuredQuery,
        ...(transactionId ? { transaction: transactionId } : {}),
      }),
    });
    const docs: DbQueryDocSnap[] = [];
    for (const item of Array.isArray(result) ? result : []) {
      if (!item.document) continue;
      const path = String(item.document.name || '').split('/documents/')[1];
      if (!path) continue;
      const ref = new RestDocumentReference(this, path);
      docs.push(new RestDocumentSnapshot(ref, item.document));
    }
    return new RestQuerySnapshot(docs);
  }

  private toFieldFilter(filter: Filter): Record<string, unknown> {
    const operators: Record<string, string> = {
      '==': 'EQUAL',
      '<': 'LESS_THAN',
      '<=': 'LESS_THAN_OR_EQUAL',
      '>': 'GREATER_THAN',
      '>=': 'GREATER_THAN_OR_EQUAL',
    };
    return {
      field: { fieldPath: fieldPath(filter.field) },
      op: operators[filter.op],
      value: encodeValue(filter.value),
    };
  }

  async writeDocument(path: string, data: Record<string, unknown>, merge: boolean, update: boolean, transactionId?: string): Promise<unknown> {
    const transforms = collectTransforms(data);
    const fields = firestoreFields(data);
    const write: Record<string, unknown> = {
      update: {
        name: `projects/${this.account.project_id}/databases/${this.databaseId}/documents/${path}`,
        fields,
      },
    };
    if (merge || update) {
      const mask = Object.keys(data).filter((key) => !isServerTimestamp(data[key]));
      if (mask.length) write.updateMask = { fieldPaths: mask.map(fieldPath) };
    }
    if (transforms.length) write.updateTransforms = transforms;
    if (update) write.currentDocument = { exists: true };
    const query = transactionId ? `?transaction=${encodeURIComponent(transactionId)}` : '';
    return this.request(`:commit${query}`, { method: 'POST', body: JSON.stringify({ writes: [write] }) });
  }

  private get databaseId(): string {
    const marker = '/databases/';
    const start = this.root.indexOf(marker) + marker.length;
    return decodeURIComponent(this.root.slice(start).split('/')[0]);
  }

  async runTransaction<T>(callback: (tx: DbTransaction) => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      const started = await this.request(':beginTransaction', {
        method: 'POST',
        body: JSON.stringify({ options: { readWrite: {} } }),
      });
      const tx = new RestTransaction(this, started.transaction);
      try {
        const result = await callback(tx);
        if (tx.writes.length) {
          const writes = tx.writes.map((pending) => {
            const transforms = collectTransforms(pending.data);
            const write: Record<string, unknown> = {
              update: {
                name: `projects/${this.account.project_id}/databases/${this.databaseId}/documents/${pending.path}`,
                fields: firestoreFields(pending.data),
              },
            };
            if (pending.merge || pending.update) {
              const mask = Object.keys(pending.data).filter((key) => !isServerTimestamp(pending.data[key]));
              if (mask.length) write.updateMask = { fieldPaths: mask.map(fieldPath) };
            }
            if (transforms.length) write.updateTransforms = transforms;
            if (pending.update) write.currentDocument = { exists: true };
            return write;
          });
          await this.request(':commit', {
            method: 'POST',
            body: JSON.stringify({ writes, transaction: started.transaction }),
          });
        } else {
          await this.request(':rollback', {
            method: 'POST',
            body: JSON.stringify({ transaction: started.transaction }),
          }).catch(() => undefined);
        }
        return result;
      } catch (error) {
        lastError = error;
        await this.request(':rollback', {
          method: 'POST',
          body: JSON.stringify({ transaction: started.transaction }),
        }).catch(() => undefined);
        const code = (error as { code?: number }).code;
        if (code !== 10 && code !== 409 && attempt < 2) throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Firestore transaction failed.');
  }
}
