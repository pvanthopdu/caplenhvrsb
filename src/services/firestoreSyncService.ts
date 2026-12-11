/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { User as FirebaseUser } from 'firebase/auth';
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  onSnapshot,
  serverTimestamp,
  Unsubscribe,
} from 'firebase/firestore';
import { auth, db, OperationType, FirestoreErrorInfo } from '../firebase';
import { UserAccount } from '../types';
import { repository, REPOSITORY_STORAGE_KEYS } from './repository';
import { isSuperAdminEmail } from './firebaseAuthService';

export type SharedStateBucketId =
  | 'trips'
  | 'catalog'
  | 'operations'
  | 'config'
  | 'bp_records'
  | 'kpi'
  | 'audit_logs';

interface BucketDefinition {
  id: SharedStateBucketId;
  keys: Record<string, string>; // fieldName inside Firestore `data` map -> repository STORAGE_KEYS value
}

const SHARED_BUCKETS: readonly BucketDefinition[] = [
  {
    id: 'trips',
    keys: {
      trips: REPOSITORY_STORAGE_KEYS.TRIPS,
      incomingDossiers: REPOSITORY_STORAGE_KEYS.INCOMING_DOSSIERS,
      incomingConfig: REPOSITORY_STORAGE_KEYS.INCOMING_CONFIG,
      orderConfig: REPOSITORY_STORAGE_KEYS.ORDER_CONFIG,
    },
  },
  {
    id: 'catalog',
    keys: {
      vessels: REPOSITORY_STORAGE_KEYS.VESSELS,
      crew: REPOSITORY_STORAGE_KEYS.CREW,
      ports: REPOSITORY_STORAGE_KEYS.PORTS,
      routes: REPOSITORY_STORAGE_KEYS.ROUTES,
    },
  },
  {
    id: 'operations',
    keys: {
      weather: REPOSITORY_STORAGE_KEYS.WEATHER,
      shifts: REPOSITORY_STORAGE_KEYS.SHIFTS,
      notifications: REPOSITORY_STORAGE_KEYS.NOTIFICATIONS,
    },
  },
  {
    id: 'config',
    keys: {
      rules: REPOSITORY_STORAGE_KEYS.RULES,
      adminConfig: REPOSITORY_STORAGE_KEYS.ADMIN_CONFIG,
      bpConfig: REPOSITORY_STORAGE_KEYS.BP_CONFIG,
    },
  },
  {
    id: 'bp_records',
    keys: {
      bpDeNghiDung: REPOSITORY_STORAGE_KEYS.BP_DE_NGHI_DUNG,
      bpKiemSoat: REPOSITORY_STORAGE_KEYS.BP_KIEM_SOAT,
      bpAccessLogs: REPOSITORY_STORAGE_KEYS.BP_ACCESS_LOGS,
    },
  },
  {
    id: 'kpi',
    keys: {
      kpiEvents: REPOSITORY_STORAGE_KEYS.KPI_EVENTS,
      kpiExclusions: REPOSITORY_STORAGE_KEYS.KPI_EXCLUSIONS,
      kpiWarnings: REPOSITORY_STORAGE_KEYS.KPI_WARNINGS,
      kpiConfig: REPOSITORY_STORAGE_KEYS.KPI_CONFIG,
      kpiAuditLogs: REPOSITORY_STORAGE_KEYS.KPI_AUDIT_LOGS,
    },
  },
  {
    id: 'audit_logs',
    keys: {
      auditLogs: REPOSITORY_STORAGE_KEYS.AUDIT_LOGS,
    },
  },
];

const STORAGE_KEY_TO_BUCKET = new Map<string, SharedStateBucketId>();
const BUCKET_BY_ID = new Map<SharedStateBucketId, BucketDefinition>();
SHARED_BUCKETS.forEach((b) => {
  BUCKET_BY_ID.set(b.id, b);
  Object.values(b.keys).forEach((storageKey) => {
    STORAGE_KEY_TO_BUCKET.set(storageKey, b.id);
  });
});

const SCHEMA_VERSION = 3;
const BUCKET_WRITE_DEBOUNCE_MS: Record<SharedStateBucketId, number> = {
  trips: 2500,
  catalog: 3500,
  operations: 4000,
  config: 2500,
  bp_records: 3000,
  kpi: 8000,
  audit_logs: 15_000,
};
// Firestore Enterprise bills 1 write unit per 1 KiB of max(old, new) doc size.
// Stripping inline base64 previews from shared_state docs reduces payload sizes by ~95%+;
// full images/PDFs stay in IndexedDB (storageKey), server archive (serverUrl), and /issued_permits.
const MAX_QR_IMAGE_CHARS = 28_000;
const MAX_BUCKET_JSON_CHARS = 250_000;
const MAX_AUDIT_LOGS_SYNCED = 80;
const MAX_NOTIFICATIONS_SYNCED = 60;
const MAX_BP_ACCESS_LOGS_SYNCED = 80;
const QUOTA_COOLDOWN_MS = 10 * 60 * 1000;

function isQuotaExhaustedError(error: unknown): boolean {
  const errObj = error as { code?: unknown; message?: unknown } | null;
  const code = typeof errObj?.code === 'string' ? errObj.code.toLowerCase() : '';
  const msg =
    error instanceof Error
      ? error.message
      : typeof errObj?.message === 'string'
      ? errObj.message
      : String(error || '');
  return (
    code === 'resource-exhausted' ||
    /resource-exhausted|quota\s+(limit\s+)?exceeded|free daily write units/i.test(msg)
  );
}

function computePayloadDigest(payload: Record<string, unknown>): string {
  try {
    const serialized = JSON.stringify(payload);
    // FNV-1a 32-bit hash + length for fast, collision-resistant no-op write detection
    let hash = 0x811c9dc5;
    for (let i = 0; i < serialized.length; i += 1) {
      hash ^= serialized.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return `${serialized.length}:${(hash >>> 0).toString(16)}`;
  } catch {
    return `${Date.now()}:${Math.random()}`;
  }
}

function logStructuredFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string
): void {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Sync Error: ', JSON.stringify(errInfo));
}

function sanitizeForFirestore(value: unknown, keyName = ''): unknown {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (value === null) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value.startsWith('data:')) {
      // Chỉ giữ ảnh QR thanh toán nhỏ trong cấu hình; loại bỏ toàn bộ ảnh base64 khác
      // để cơ sở dữ liệu Firestore chỉ lưu đường dẫn tệp trên máy chủ.
      if (keyName === 'paymentQrImageUrl' && value.length <= MAX_QR_IMAGE_CHARS) {
        return value;
      }
      return undefined;
    }
    return value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const cleaned = sanitizeForFirestore(item, keyName);
      if (cleaned !== undefined) {
        out.push(cleaned);
      }
    }
    return out;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const cleaned = sanitizeForFirestore(v, k);
      if (cleaned !== undefined) {
        out[k] = cleaned;
      }
    }
    return out;
  }
  return undefined;
}

class FirestoreSyncService {
  private activeUid: string | null = null;
  private activeEmail: string | null = null;
  private activeRole: UserAccount['role'] | null = null;
  private unsubscribers: Unsubscribe[] = [];
  private hydratedBuckets = new Set<SharedStateBucketId>();
  private bucketExistsMap = new Map<SharedStateBucketId, boolean>();
  private bucketRevisionMap = new Map<SharedStateBucketId, number>();
  private lastSentWriteId = new Map<SharedStateBucketId, string>();
  private lastSyncedDigestMap = new Map<SharedStateBucketId, string>();
  private pendingWriteTimers = new Map<SharedStateBucketId, number>();
  private inFlightPushes = new Set<SharedStateBucketId>();
  private pendingDirtyBeforeHydration = new Set<SharedStateBucketId>();
  private writeCounter = 0;
  private tabPrefix = `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  private flushListenerAttached = false;
  private quotaPausedUntil = 0;
  private quotaWarningLogged = false;
  private readonly hydrationWaiters = new Map<SharedStateBucketId, Set<() => void>>();

  private resolveHydrationWaiters(bucketId: SharedStateBucketId): void {
    const waiters = this.hydrationWaiters.get(bucketId);
    if (!waiters || waiters.size === 0) return;
    this.hydrationWaiters.delete(bucketId);
    waiters.forEach((resolve) => {
      try {
        resolve();
      } catch {
        // ignore
      }
    });
  }

  public waitForBucketHydrated(
    bucketId: SharedStateBucketId,
    timeoutMs = 6000
  ): Promise<boolean> {
    if (this.hydratedBuckets.has(bucketId)) {
      return Promise.resolve(true);
    }
    if (!this.activeUid) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (hydrated: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        const set = this.hydrationWaiters.get(bucketId);
        if (set) {
          set.delete(onHydrated);
          if (set.size === 0) this.hydrationWaiters.delete(bucketId);
        }
        resolve(hydrated);
      };
      const onHydrated = () => done(true);
      const timer = window.setTimeout(() => done(this.hydratedBuckets.has(bucketId)), timeoutMs);
      let set = this.hydrationWaiters.get(bucketId);
      if (!set) {
        set = new Set();
        this.hydrationWaiters.set(bucketId, set);
      }
      set.add(onHydrated);
    });
  }

  public isQuotaPaused(): boolean {
    return Date.now() < this.quotaPausedUntil;
  }

  public getQuotaPauseRemainingMs(): number {
    return Math.max(0, this.quotaPausedUntil - Date.now());
  }

  private tripQuotaCircuitBreaker(): void {
    const wasAlreadyPaused = this.isQuotaPaused();
    this.quotaPausedUntil = Date.now() + QUOTA_COOLDOWN_MS;
    this.pendingWriteTimers.forEach((timerId) => window.clearTimeout(timerId));
    this.pendingWriteTimers.clear();
    if (!wasAlreadyPaused || !this.quotaWarningLogged) {
      this.quotaWarningLogged = true;
      console.warn(
        '[FirestoreSync] Hạn mức ghi Firestore hàng ngày đã tạm hết (resource-exhausted). Tạm dừng đồng bộ ghi đám mây trong 10 phút; dữ liệu vẫn được lưu an toàn cục bộ và trên máy chủ.'
      );
    }
  }

  private readonly handleFlushOnHide = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') return;
    this.flushPendingWrites();
  };

  private readonly handlePageHide = (): void => {
    this.flushPendingWrites();
  };

  private attachFlushListeners(): void {
    if (this.flushListenerAttached || typeof window === 'undefined') return;
    this.flushListenerAttached = true;
    document.addEventListener('visibilitychange', this.handleFlushOnHide);
    window.addEventListener('pagehide', this.handlePageHide);
  }

  private detachFlushListeners(): void {
    if (!this.flushListenerAttached || typeof window === 'undefined') return;
    this.flushListenerAttached = false;
    document.removeEventListener('visibilitychange', this.handleFlushOnHide);
    window.removeEventListener('pagehide', this.handlePageHide);
  }

  private flushPendingWrites(): void {
    if (this.pendingWriteTimers.size === 0 || this.isQuotaPaused()) return;
    const dueBuckets = Array.from(this.pendingWriteTimers.keys());
    for (const bucketId of dueBuckets) {
      const timerId = this.pendingWriteTimers.get(bucketId);
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
        this.pendingWriteTimers.delete(bucketId);
      }
      void this.pushBucketToFirestore(bucketId);
    }
  }

  private canWriteBucket(bucketId: SharedStateBucketId): boolean {
    if (this.isQuotaPaused()) return false;
    if (!this.activeUid || !this.activeEmail || !this.activeRole) return false;
    if (this.activeRole === 'UNASSIGNED') return false;
    if (bucketId === 'config') {
      return (
        this.activeRole === 'ADMIN' ||
        this.activeRole === 'BP_CHIHUY' ||
        isSuperAdminEmail(this.activeEmail)
      );
    }
    return true;
  }

  private nextWriteId(bucketId: SharedStateBucketId): string {
    this.writeCounter += 1;
    return `${this.tabPrefix}-${bucketId}-${this.writeCounter}`.slice(0, 128);
  }

  private buildBucketData(bucketId: SharedStateBucketId): Record<string, unknown> {
    const def = BUCKET_BY_ID.get(bucketId);
    if (!def) return {};
    const payload: Record<string, unknown> = {};
    for (const [fieldName, storageKey] of Object.entries(def.keys)) {
      let rawVal = repository.getSyncedStorageValue(storageKey);
      if (rawVal === undefined) continue;

      if (storageKey === REPOSITORY_STORAGE_KEYS.AUDIT_LOGS && Array.isArray(rawVal)) {
        rawVal = rawVal.slice(0, MAX_AUDIT_LOGS_SYNCED);
      } else if (storageKey === REPOSITORY_STORAGE_KEYS.NOTIFICATIONS && Array.isArray(rawVal)) {
        rawVal = rawVal.slice(0, MAX_NOTIFICATIONS_SYNCED);
      } else if (storageKey === REPOSITORY_STORAGE_KEYS.BP_ACCESS_LOGS && Array.isArray(rawVal)) {
        rawVal = rawVal.slice(0, MAX_BP_ACCESS_LOGS_SYNCED);
      }

      const sanitized = sanitizeForFirestore(rawVal, fieldName);
      if (sanitized !== undefined) {
        payload[fieldName] = sanitized;
      }
    }

    // Guard against Firestore 1 MiB document ceiling by trimming high-volume log arrays if needed
    try {
      let serializedLen = JSON.stringify(payload).length;
      if (serializedLen > MAX_BUCKET_JSON_CHARS) {
        const trimTargets: Array<[string, number]> = [
          ['auditLogs', 80],
          ['notifications', 60],
          ['bpAccessLogs', 80],
          ['kpiAuditLogs', 80],
        ];
        for (const [key, limit] of trimTargets) {
          if (serializedLen <= MAX_BUCKET_JSON_CHARS) break;
          if (Array.isArray(payload[key]) && (payload[key] as unknown[]).length > limit) {
            payload[key] = (payload[key] as unknown[]).slice(0, limit);
            serializedLen = JSON.stringify(payload).length;
          }
        }
        // Đối với bucket trips: rút gọn dần previewUrl base64 ở các hồ sơ cũ nhất để không vượt ngưỡng 1 MiB Firestore
        if (serializedLen > MAX_BUCKET_JSON_CHARS && Array.isArray(payload.trips)) {
          const tripsArr = (payload.trips as Array<Record<string, any>>).map((t) => ({
            ...t,
            uploadedDocuments: Array.isArray(t.uploadedDocuments)
              ? t.uploadedDocuments.map((d: Record<string, any>) => ({ ...d }))
              : t.uploadedDocuments,
          }));
          for (let i = tripsArr.length - 1; i >= 0 && serializedLen > MAX_BUCKET_JSON_CHARS; i -= 1) {
            const docs = tripsArr[i].uploadedDocuments;
            if (!Array.isArray(docs)) continue;
            let stripped = false;
            for (const docItem of docs) {
              if (typeof docItem?.previewUrl === 'string' && docItem.previewUrl.startsWith('data:')) {
                docItem.previewUrl = '';
                stripped = true;
              }
            }
            if (stripped) {
              payload.trips = tripsArr;
              serializedLen = JSON.stringify(payload).length;
            }
          }
        }
      }
    } catch {
      // ignore size check serialization errors
    }

    return payload;
  }

  private applyBucketSnapshot(
    bucketId: SharedStateBucketId,
    remoteData: Record<string, unknown>
  ): void {
    const def = BUCKET_BY_ID.get(bucketId);
    if (!def || !remoteData || typeof remoteData !== 'object') return;

    const entries: Record<string, unknown> = {};
    for (const [fieldName, storageKey] of Object.entries(def.keys)) {
      if (Object.prototype.hasOwnProperty.call(remoteData, fieldName)) {
        entries[storageKey] = remoteData[fieldName];
      }
    }

    if (Object.keys(entries).length > 0) {
      repository.applyRemoteKeyValues(entries);
    }
    this.lastSyncedDigestMap.set(bucketId, computePayloadDigest(this.buildBucketData(bucketId)));
  }

  private async pushBucketToFirestore(bucketId: SharedStateBucketId, force = false): Promise<void> {
    if (!this.canWriteBucket(bucketId)) return;
    const uid = this.activeUid;
    const email = this.activeEmail;
    if (!uid || !email) return;

    const docPath = `shared_state/${bucketId}`;
    const docRef = doc(db, 'shared_state', bucketId);
    const bucketData = this.buildBucketData(bucketId);
    if (Object.keys(bucketData).length === 0) return;

    const digest = computePayloadDigest(bucketData);
    if (!force && this.bucketExistsMap.get(bucketId) === true && this.lastSyncedDigestMap.get(bucketId) === digest) {
      return;
    }

    const writeId = this.nextWriteId(bucketId);
    const currentRev = this.bucketRevisionMap.get(bucketId) || 0;
    const nextRev = Math.min(1_000_000_000, currentRev + 1);
    this.lastSentWriteId.set(bucketId, writeId);

    const updateFields = {
      schemaVersion: SCHEMA_VERSION,
      revision: nextRev,
      clientWriteId: writeId,
      updatedByUid: uid,
      updatedByEmail: email,
      data: bucketData,
      updatedAt: serverTimestamp(),
    };

    this.inFlightPushes.add(bucketId);
    try {
      let existsOnServer = this.bucketExistsMap.get(bucketId) === true;
      if (!existsOnServer) {
        const snap = await getDoc(docRef);
        existsOnServer = snap.exists();
        if (existsOnServer) {
          const serverRev = Number(snap.data()?.revision || 0);
          if (Number.isFinite(serverRev) && serverRev >= nextRev) {
            updateFields.revision = Math.min(1_000_000_000, serverRev + 1);
          }
        }
      }

      if (existsOnServer) {
        try {
          await updateDoc(docRef, updateFields);
          this.bucketExistsMap.set(bucketId, true);
          this.bucketRevisionMap.set(bucketId, updateFields.revision);
          this.lastSyncedDigestMap.set(bucketId, digest);
          return;
        } catch (updateErr: any) {
          if (updateErr?.code !== 'not-found') {
            throw updateErr;
          }
        }
      }

      await setDoc(docRef, {
        bucketId,
        ...updateFields,
        createdAt: serverTimestamp(),
      });
      this.bucketExistsMap.set(bucketId, true);
      this.bucketRevisionMap.set(bucketId, updateFields.revision);
      this.lastSyncedDigestMap.set(bucketId, digest);
    } catch (error) {
      if (isQuotaExhaustedError(error)) {
        this.tripQuotaCircuitBreaker();
      } else {
        logStructuredFirestoreError(error, OperationType.WRITE, docPath);
      }
    } finally {
      this.inFlightPushes.delete(bucketId);
    }
  }

  private scheduleBucketPush(bucketId: SharedStateBucketId): void {
    if (!this.canWriteBucket(bucketId)) return;

    if (!this.hydratedBuckets.has(bucketId)) {
      this.pendingDirtyBeforeHydration.add(bucketId);
      return;
    }

    const existingTimer = this.pendingWriteTimers.get(bucketId);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
    }

    const debounceMs = BUCKET_WRITE_DEBOUNCE_MS[bucketId] ?? 3000;
    const timerId = window.setTimeout(() => {
      this.pendingWriteTimers.delete(bucketId);
      void this.pushBucketToFirestore(bucketId);
    }, debounceMs);

    this.pendingWriteTimers.set(bucketId, timerId);
  }

  public start(firebaseUser: FirebaseUser, profile: UserAccount): void {
    const uid = (firebaseUser.uid || '').trim();
    const email = (firebaseUser.email || '').trim().toLowerCase();
    if (!uid || !email || !firebaseUser.emailVerified) {
      this.stop();
      return;
    }
    if (profile.role === 'UNASSIGNED' || profile.status === 'LOCKED') {
      this.stop();
      return;
    }

    const alreadyActiveSameSession =
      this.activeUid === uid &&
      this.activeEmail === email &&
      this.activeRole === profile.role &&
      this.unsubscribers.length === SHARED_BUCKETS.length;

    if (alreadyActiveSameSession) {
      return;
    }

    this.stop();

    this.quotaPausedUntil = 0;
    this.quotaWarningLogged = false;
    this.activeUid = uid;
    this.activeEmail = email;
    this.activeRole = profile.role;
    this.attachFlushListeners();

    // Hook all local repository writes into debounced Firestore pushes
    repository.setStorageWriteHook((storageKey) => {
      const bucketId = STORAGE_KEY_TO_BUCKET.get(storageKey);
      if (bucketId) {
        this.scheduleBucketPush(bucketId);
      }
    });

    for (const bucket of SHARED_BUCKETS) {
      const docPath = `shared_state/${bucket.id}`;
      const docRef = doc(db, 'shared_state', bucket.id);

      const unsub = onSnapshot(
        docRef,
        (snap) => {
          const isFirstHydration = !this.hydratedBuckets.has(bucket.id);
          this.hydratedBuckets.add(bucket.id);

          if (!snap.exists()) {
            this.bucketExistsMap.set(bucket.id, false);
            this.bucketRevisionMap.set(bucket.id, 0);
            // Seed the initial shared state document in Firestore if this user is permitted to write it
            if (isFirstHydration && this.canWriteBucket(bucket.id)) {
              void this.pushBucketToFirestore(bucket.id);
            }
            this.pendingDirtyBeforeHydration.delete(bucket.id);
            this.resolveHydrationWaiters(bucket.id);
            return;
          }

          this.bucketExistsMap.set(bucket.id, true);
          const payload = snap.data() as Record<string, any>;
          const remoteRev = Number(payload?.revision || 0);
          const remoteSchemaVersion = Number(payload?.schemaVersion || 1);
          if (Number.isFinite(remoteRev) && remoteRev > (this.bucketRevisionMap.get(bucket.id) || 0)) {
            this.bucketRevisionMap.set(bucket.id, remoteRev);
          }

          // Upgrade schemaVersion < SCHEMA_VERSION: preserve config & non-empty catalog, push restored catalog, clear dossier buckets
          if (remoteSchemaVersion < SCHEMA_VERSION) {
            if (bucket.id === 'config' && payload?.data && typeof payload.data === 'object') {
              const cfgData = { ...(payload.data as Record<string, unknown>) };
              if (
                cfgData.adminConfig &&
                typeof cfgData.adminConfig === 'object' &&
                (cfgData.adminConfig as Record<string, unknown>).permitNextSequence === 106
              ) {
                cfgData.adminConfig = {
                  ...(cfgData.adminConfig as Record<string, unknown>),
                  permitNextSequence: 1,
                };
              }
              this.applyBucketSnapshot(bucket.id, cfgData);
            } else if (bucket.id === 'catalog' && payload?.data && typeof payload.data === 'object') {
              const remoteCatalog = payload.data as Record<string, unknown>;
              const remoteVessels = Array.isArray(remoteCatalog.vessels) ? remoteCatalog.vessels : [];
              const remoteCrew = Array.isArray(remoteCatalog.crew) ? remoteCatalog.crew : [];
              if (remoteVessels.length > 0 && remoteCrew.length > 0) {
                this.applyBucketSnapshot(bucket.id, remoteCatalog);
              }
            }
            if (this.canWriteBucket(bucket.id)) {
              void this.pushBucketToFirestore(bucket.id);
            }
            this.pendingDirtyBeforeHydration.delete(bucket.id);
            this.resolveHydrationWaiters(bucket.id);
            return;
          }

          // Ignore our own local optimistic write, echo of our writeId, or stale snapshot arriving while a local edit is queued/in-flight
          const isSelfEcho =
            snap.metadata.hasPendingWrites ||
            (typeof payload?.clientWriteId === 'string' &&
              payload.clientWriteId === this.lastSentWriteId.get(bucket.id));
          const hasUncommittedLocalWrite =
            this.pendingWriteTimers.has(bucket.id) || this.inFlightPushes.has(bucket.id);

          if (!isSelfEcho && !hasUncommittedLocalWrite && payload?.data && typeof payload.data === 'object') {
            this.applyBucketSnapshot(bucket.id, payload.data as Record<string, unknown>);
          }

          if (this.pendingDirtyBeforeHydration.has(bucket.id)) {
            this.pendingDirtyBeforeHydration.delete(bucket.id);
            if (!isFirstHydration) {
              this.scheduleBucketPush(bucket.id);
            }
          }
          this.resolveHydrationWaiters(bucket.id);
        },
        (error) => {
          if (isQuotaExhaustedError(error)) {
            this.tripQuotaCircuitBreaker();
          } else {
            logStructuredFirestoreError(error, OperationType.GET, docPath);
          }
        }
      );

      this.unsubscribers.push(unsub);
    }
  }

  public async flushBucketNow(bucketId: SharedStateBucketId): Promise<void> {
    const existingTimer = this.pendingWriteTimers.get(bucketId);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      this.pendingWriteTimers.delete(bucketId);
    }
    if (this.canWriteBucket(bucketId)) {
      await this.pushBucketToFirestore(bucketId);
    }
  }

  public async forcePushAllWritableBuckets(): Promise<void> {
    this.quotaPausedUntil = 0;
    this.quotaWarningLogged = false;
    for (const bucket of SHARED_BUCKETS) {
      if (this.canWriteBucket(bucket.id)) {
        await this.pushBucketToFirestore(bucket.id, true);
      }
    }
  }

  public stop(): void {
    this.detachFlushListeners();
    repository.setStorageWriteHook(null);
    this.unsubscribers.forEach((u) => {
      try {
        u();
      } catch {
        // ignore
      }
    });
    this.unsubscribers = [];
    this.pendingWriteTimers.forEach((timerId) => window.clearTimeout(timerId));
    this.pendingWriteTimers.clear();
    this.inFlightPushes.clear();
    this.pendingDirtyBeforeHydration.clear();
    this.hydratedBuckets.clear();
    this.hydrationWaiters.forEach((waiters) => waiters.forEach((resolve) => resolve()));
    this.hydrationWaiters.clear();
    this.bucketExistsMap.clear();
    this.bucketRevisionMap.clear();
    this.lastSentWriteId.clear();
    this.lastSyncedDigestMap.clear();
    this.activeUid = null;
    this.activeEmail = null;
    this.activeRole = null;
  }
}

export const firestoreSyncService = new FirestoreSyncService();
