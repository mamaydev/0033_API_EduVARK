import { Client } from 'pg';
import { RESET_DB_SQL } from './reset-sql';
import {
  UnsafeRaceTargetError,
  assertPoolTarget as assertPoolMatchesTarget,
  assertTargetSafe,
  markTargetUnsafe,
  readUnsafeMarker,
  resolveDisposableRaceTarget,
  writeUnsafeMarker,
  type RaceTarget,
} from './race-target';

export {
  DisposableRaceTargetError,
  UnsafeRaceTargetError,
  resolveDisposableRaceTarget,
  type RaceTarget,
} from './race-target';

/**
 * Lifecycle khusus regresi konkurensi arsip/pengiriman. Semua koneksi tes,
 * fixture DDL, kontrol lock, observasi, dan cleanup memakai satu target yang
 * sudah lolos guard efektif. `ALLOW_TEST_DB_RESET` sengaja tidak pernah dibaca
 * di sini.
 */

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/i;

export interface RaceQueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number | null;
}

export interface RaceClient {
  connect(): Promise<void>;
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<RaceQueryResult<T>>;
  end(): Promise<void>;
}

export interface BlockingTriggerInput {
  functionName: string;
  triggerName: string;
  table: string;
  timing: 'BEFORE' | 'AFTER';
  /** `INSERT`, `DELETE`, atau `UPDATE` / `UPDATE OF kolom`. */
  event: string;
  when?: string;
  advisoryKey: number;
}

export interface RaceLifecycleOptions {
  env?: NodeJS.ProcessEnv;
  createClient?: (target: RaceTarget) => Promise<RaceClient>;
  /** Batas menunggu request HTTP yang dilacak selesai saat teardown. */
  requestTimeoutMs?: number;
  /** Batas menunggu bukti pekerjaan server setelah transport request gagal. */
  serverWorkTimeoutMs?: number;
  /** Batas menunggu backend transaksi tenang sebelum DDL cleanup. */
  quiescenceTimeoutMs?: number;
  /** Batas menunggu backend tertentu terlihat diblokir. */
  blockedTimeoutMs?: number;
  /** Batas satu percobaan koneksi ke target. */
  connectionTimeoutMs?: number;
  /** Batas satu query observer/penanda target. */
  observerQueryTimeoutMs?: number;
  /** Jumlah sampel kosong berurutan sebelum status server dianggap tenang. */
  quiescenceConfirmations?: number;
  /** Lama jendela kosong minimum sebelum status server dianggap tenang. */
  quiescenceStableMs?: number;
  pollIntervalMs?: number;
  /** Simpan penanda target belum aman ke database agar suite lain ikut tahu. */
  persistUnsafeMarker?: boolean;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 4_000;
const DEFAULT_SERVER_WORK_TIMEOUT_MS = 4_000;
const DEFAULT_QUIESCENCE_TIMEOUT_MS = 3_000;
const DEFAULT_BLOCKED_TIMEOUT_MS = 5_000;
const DEFAULT_CONNECTION_TIMEOUT_MS = 3_000;
const DEFAULT_OBSERVER_QUERY_TIMEOUT_MS = 1_000;
const DEFAULT_QUIESCENCE_CONFIRMATIONS = 3;
const DEFAULT_QUIESCENCE_STABLE_MS = 200;
const DEFAULT_POLL_INTERVAL_MS = 25;

const BUSY_BACKENDS_SQL = `
  SELECT pid, state, wait_event_type, wait_event, application_name
  FROM pg_stat_activity
  WHERE datname = current_database()
    AND backend_type = 'client backend'
    AND pid <> pg_backend_pid()
    AND (
      state = 'active'
      OR state LIKE 'idle in transaction%'
      OR backend_xid IS NOT NULL
    )
  ORDER BY pid
`;

async function createPgClient(target: RaceTarget): Promise<RaceClient> {
  const client = new Client({
    connectionString: target.connectionString,
    connectionTimeoutMillis: DEFAULT_CONNECTION_TIMEOUT_MS,
  });
  try {
    await client.connect();
    await client.query("SET statement_timeout = '10000ms'");
  } catch (error) {
    await client.end().catch(() => undefined);
    throw error;
  }
  return client as unknown as RaceClient;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(label + ' melewati batas ' + timeoutMs + ' ms'));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface TrackedRequest {
  label: string;
  promise: Promise<unknown>;
  settled: boolean;
}

interface TrackedWork {
  label: string;
  promise: Promise<unknown>;
  settled: boolean;
}

interface BusyBackend {
  pid: number;
  state: string;
  wait_event_type: string | null;
  wait_event: string | null;
  application_name: string | null;
}

/**
 * Menunggu semua promise selesai dalam batas waktu. `false` berarti masih ada
 * promise yang belum selesai; pemanggil wajib memperlakukan status server
 * sebagai belum pasti dan tidak menjalankan DDL cleanup.
 */
async function waitForAll(
  promises: Promise<unknown>[],
  timeoutMs: number,
): Promise<boolean> {
  if (promises.length === 0) return true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const settled = Promise.allSettled(promises).then(() => true as const);
  const result = await Promise.race([settled, timeout]);
  if (timer) clearTimeout(timer);
  return result;
}

function formatBusy(backends: BusyBackend[]): string {
  return backends
    .map((backend) => {
      const wait = backend.wait_event_type
        ? ' wait=' +
          backend.wait_event_type +
          (backend.wait_event ? '/' + backend.wait_event : '')
        : '';
      const app = backend.application_name
        ? ' app=' + backend.application_name
        : '';
      return 'pid ' + backend.pid + ' state=' + backend.state + wait + app;
    })
    .join(', ');
}

export class RaceLifecycle {
  private readonly env: NodeJS.ProcessEnv;
  private readonly createClient: (target: RaceTarget) => Promise<RaceClient>;
  private readonly requestTimeoutMs: number;
  private readonly serverWorkTimeoutMs: number;
  private readonly quiescenceTimeoutMs: number;
  private readonly blockedTimeoutMs: number;
  private readonly connectionTimeoutMs: number;
  private readonly observerQueryTimeoutMs: number;
  private readonly quiescenceConfirmations: number;
  private readonly quiescenceStableMs: number;
  private readonly pollIntervalMs: number;
  private readonly persistUnsafeMarker: boolean;

  private target: RaceTarget | null = null;
  private active = false;
  private observer: RaceClient | null = null;
  private control: RaceClient | null = null;
  private advisoryKey: number | null = null;
  private requests = new Set<TrackedRequest>();
  private requestFailures: Array<{ label: string }> = [];
  private serverWork = new Set<TrackedWork>();
  private serverWorkFailures: Array<{ label: string }> = [];
  private triggers: Array<{ name: string; table: string }> = [];
  private functions: string[] = [];

  constructor(options: RaceLifecycleOptions = {}) {
    this.env = options.env ?? process.env;
    this.createClient = options.createClient ?? createPgClient;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.serverWorkTimeoutMs =
      options.serverWorkTimeoutMs ?? DEFAULT_SERVER_WORK_TIMEOUT_MS;
    this.quiescenceTimeoutMs =
      options.quiescenceTimeoutMs ?? DEFAULT_QUIESCENCE_TIMEOUT_MS;
    this.blockedTimeoutMs =
      options.blockedTimeoutMs ?? DEFAULT_BLOCKED_TIMEOUT_MS;
    this.connectionTimeoutMs =
      options.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS;
    this.observerQueryTimeoutMs =
      options.observerQueryTimeoutMs ?? DEFAULT_OBSERVER_QUERY_TIMEOUT_MS;
    this.quiescenceConfirmations =
      options.quiescenceConfirmations ?? DEFAULT_QUIESCENCE_CONFIRMATIONS;
    this.quiescenceStableMs =
      options.quiescenceStableMs ?? DEFAULT_QUIESCENCE_STABLE_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.persistUnsafeMarker = options.persistUnsafeMarker ?? true;
  }

  /**
   * Guard berjalan sebelum koneksi pertama. Target yang sudah ditandai belum
   * aman ditolak dari registry tanpa membuka koneksi baru.
   */
  async start(): Promise<void> {
    if (this.active) {
      throw new Error('RaceLifecycle sudah aktif; panggil teardown() lebih dulu.');
    }
    if (this.target) {
      throw new Error(
        'RaceLifecycle menyimpan target dari sesi sebelumnya; panggil teardown() lebih dulu.',
      );
    }

    const target = resolveDisposableRaceTarget(this.env);
    assertTargetSafe(target);
    this.target = target;
    this.active = true;
    try {
      this.observer = await this.openClient(target, 'observer');
      await this.assertPersistentSafe(this.observer, target);
    } catch (error) {
      this.active = false;
      await this.closeClient(this.observer);
      this.observer = null;
      throw error;
    }
  }

  getTarget(): RaceTarget {
    return this.requireTarget();
  }

  /** Membandingkan target efektif pool aplikasi dengan target tervalidasi. */
  assertPoolTarget(pool: { options: { connectionString?: string } }): void {
    assertPoolMatchesTarget(this.requireTarget(), pool);
  }

  /** Reset memakai koneksi target tervalidasi, bukan pool/DATABASE_URL mentah. */
  async resetDatabase(): Promise<void> {
    const client = await this.connect();
    try {
      await client.query(RESET_DB_SQL);
    } finally {
      await this.closeClient(client);
    }
  }

  /**
   * Catat request HTTP sejak dimulai. Promise yang gagal sebelum `await`
   * terakhir tetap dilacak; kegagalan transport tidak dianggap bukti bahwa
   * handler server sudah selesai.
   */
  trackRequest<T>(
    request: PromiseLike<T> | Promise<T>,
    label: string,
  ): Promise<T> {
    this.requireTarget();
    const promise = Promise.resolve(request);
    const tracked: TrackedRequest = {
      label,
      promise: promise as Promise<unknown>,
      settled: false,
    };
    this.requests.add(tracked);
    const markSettled = (): void => {
      tracked.settled = true;
      this.requests.delete(tracked);
    };
    promise.then(markSettled, () => {
      markSettled();
      this.requestFailures.push({ label });
    });
    return promise;
  }

  /**
   * Bukti penyelesaian pekerjaan di sisi server. Dipakai ketika respons HTTP
   * gagal/terputus: DDL hanya boleh berjalan setelah bukti ini selesai.
   */
  trackServerWork<T>(
    work: PromiseLike<T> | Promise<T>,
    label: string,
  ): Promise<T> {
    this.requireTarget();
    const promise = Promise.resolve(work);
    const tracked: TrackedWork = {
      label,
      promise: promise as Promise<unknown>,
      settled: false,
    };
    this.serverWork.add(tracked);
    const markSettled = (): void => {
      tracked.settled = true;
      this.serverWork.delete(tracked);
    };
    promise.then(markSettled, () => {
      markSettled();
      this.serverWorkFailures.push({ label });
    });
    return promise;
  }

  /**
   * Membuat function + trigger fixture. Setiap objek dicatat hanya setelah
   * perintah pembuatannya berhasil, sehingga setup yang gagal sebagian tidak
   * menghapus objek yang bukan milik tes.
   */
  async createBlockingTrigger(input: BlockingTriggerInput): Promise<void> {
    this.assertIdentifier(input.functionName, 'functionName');
    this.assertIdentifier(input.triggerName, 'triggerName');
    this.assertIdentifier(input.table, 'table');
    if (!/^(INSERT|DELETE|UPDATE( OF [a-z_][a-z0-9_]*)?)$/i.test(input.event)) {
      throw new Error('event trigger tidak didukung: ' + input.event);
    }
    if (!Number.isSafeInteger(input.advisoryKey)) {
      throw new Error('advisoryKey harus bilangan bulat aman.');
    }
    if (input.when !== undefined && /[;]/.test(input.when)) {
      throw new Error('when tidak boleh memuat titik koma.');
    }

    const client = await this.connect();
    try {
      await client.query(`
        CREATE FUNCTION ${input.functionName}()
        RETURNS trigger
        LANGUAGE plpgsql
        AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(${input.advisoryKey});
          RETURN NEW;
        END;
        $$
      `);
      this.functions.push(input.functionName);

      await client.query(`
        CREATE TRIGGER ${input.triggerName}
        ${input.timing} ${input.event} ON ${input.table}
        FOR EACH ROW
        ${input.when ? 'WHEN (' + input.when + ')' : ''}
        EXECUTE FUNCTION ${input.functionName}()
      `);
      this.triggers.push({ name: input.triggerName, table: input.table });
    } finally {
      await this.closeClient(client);
    }
  }

  /** Ambil advisory lock pada koneksi kontrol; teardown yang melepasnya. */
  async holdAdvisoryLock(key: number): Promise<number> {
    if (this.control) {
      throw new Error('Advisory lock kontrol sudah dipegang.');
    }
    const client = await this.connect();
    try {
      await this.queryClient(
        client,
        'SELECT pg_advisory_lock($1)',
        [key],
        'advisory lock kontrol',
      );
    } catch (error) {
      await this.closeClient(client);
      throw error;
    }
    this.control = client;
    this.advisoryKey = key;
    return this.backendPid(client);
  }

  /** Lepas lock lebih dulu, lalu tutup koneksi kontrol. Idempoten. */
  async releaseControlLock(): Promise<void> {
    const client = this.control;
    const key = this.advisoryKey;
    this.control = null;
    this.advisoryKey = null;
    if (!client) return;

    let failure: unknown;
    try {
      if (key !== null) {
        await this.queryClient(
          client,
          'SELECT pg_advisory_unlock($1)',
          [key],
          'unlock advisory lock kontrol',
        );
      }
    } catch (error) {
      failure = error;
    } finally {
      await this.closeClient(client);
    }
    if (failure !== undefined) {
      throw new Error(
        'gagal melepas advisory lock kontrol: ' + errorMessage(failure),
      );
    }
  }

  async backendPid(client: RaceClient): Promise<number> {
    const result = await this.queryClient<{ pid: number }>(
      client,
      'SELECT pg_backend_pid() AS pid',
      [],
      'pg_backend_pid',
    );
    const pid = result.rows[0]?.pid;
    if (pid === undefined) {
      throw new Error('pg_backend_pid() tidak mengembalikan baris.');
    }
    return pid;
  }

  /**
   * Bukti overlap: backend dengan query yang cocok dan `pg_blocking_pids()`
   * memuat blockerPid. Polling hanya observasi; relasi blocker yang menjadi bukti.
   */
  async waitForBlockedBy(blockerPid: number, fragment: string): Promise<number> {
    const deadline = Date.now() + this.blockedTimeoutMs;
    while (Date.now() <= deadline) {
      const result = await this.queryObserver<{
        pid: number;
        blockers: number[];
      }>(
        `
          SELECT pid, pg_blocking_pids(pid) AS blockers
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND backend_type = 'client backend'
            AND pid <> pg_backend_pid()
            AND state = 'active'
            AND wait_event_type = 'Lock'
            AND query ILIKE $1
        `,
        [fragment],
      );
      const match = result.rows.find((row) => row.blockers.includes(blockerPid));
      if (match) return match.pid;
      await delay(this.pollIntervalMs);
    }
    throw new Error(
      'tidak ada backend yang menunggu pid ' +
        blockerPid +
        ' pada pola query yang diharapkan dalam ' +
        this.blockedTimeoutMs +
        ' ms',
    );
  }

  /**
   * Teardown berurutan: lepas lock kontrol, tuntaskan request, pastikan bukti
   * server, konfirmasi quiescence berulang, baru DROP fixture yang tercatat.
   * Kegagalan apa pun menandai target belum aman dan memblokir start/reset/DDL
   * berikutnya.
   */
  async teardown(): Promise<void> {
    const target = this.target;
    if (!target) return;

    const problems: string[] = [];
    let ddlAllowed = true;

    try {
      try {
        await this.releaseControlLock();
      } catch (error) {
        problems.push(errorMessage(error));
      }

      const pending = [...this.requests];
      if (pending.length > 0) {
        const settled = await waitForAll(
          pending.map((request) => request.promise),
          this.requestTimeoutMs,
        );
        if (!settled) {
          ddlAllowed = false;
          problems.push(
            'request masih berjalan setelah ' +
              this.requestTimeoutMs +
              ' ms: ' +
              this.labels(pending.filter((request) => !request.settled)),
          );
        }
      }

      const transportFailures = [...this.requestFailures];
      const work = [...this.serverWork];
      if (transportFailures.length > 0) {
        if (this.serverWorkFailures.length > 0) {
          ddlAllowed = false;
          problems.push(
            'bukti pekerjaan server gagal: ' +
              this.labels(this.serverWorkFailures),
          );
        } else if (work.length === 0) {
          ddlAllowed = false;
          problems.push(
            'transport request gagal tanpa bukti penyelesaian server: ' +
              this.labels(transportFailures),
          );
        } else {
          const settled = await waitForAll(
            work.map((item) => item.promise),
            this.serverWorkTimeoutMs,
          );
          if (!settled) {
            ddlAllowed = false;
            problems.push(
              'pekerjaan server belum selesai setelah ' +
                this.serverWorkTimeoutMs +
                ' ms: ' +
                this.labels(work.filter((item) => !item.settled)),
            );
          }
        }
      }

      const fixtureCount = this.triggers.length + this.functions.length;
      const shouldCheckQuiescence =
        fixtureCount > 0 ||
        pending.length > 0 ||
        transportFailures.length > 0 ||
        work.length > 0;

      if (ddlAllowed && shouldCheckQuiescence) {
        if (!this.observer) {
          ddlAllowed = false;
          problems.push(
            'observer tidak tersedia; status transaksi server tidak dapat dipastikan',
          );
        } else {
          try {
            const busy = await this.waitForQuiescence();
            if (busy.length > 0) {
              ddlAllowed = false;
              problems.push(
                'transaksi backend masih berjalan setelah ' +
                  this.quiescenceTimeoutMs +
                  ' ms: ' +
                  formatBusy(busy),
              );
            }
          } catch (error) {
            ddlAllowed = false;
            problems.push(
              'status transaksi server tidak dapat dipastikan: ' +
                errorMessage(error),
            );
          }
        }
      }

      if (ddlAllowed && fixtureCount > 0) {
        try {
          await this.dropFixtures();
        } catch (error) {
          problems.push('gagal menghapus fixture: ' + errorMessage(error));
        }
      }

      if (this.triggers.length + this.functions.length > 0) {
        problems.push(
          'fixture tertinggal di ' +
            target.display +
            ': ' +
            this.describeFixtures(),
        );
      }

      if (problems.length > 0) {
        const reason = problems.join('; ');
        markTargetUnsafe(target, reason);
        if (this.persistUnsafeMarker) {
          try {
            const markerClient = await this.openClient(target, 'marker');
            try {
              await withTimeout(
                writeUnsafeMarker(markerClient, target, reason),
                this.connectionTimeoutMs,
                'penyimpanan penanda target',
              );
            } finally {
              await this.closeClient(markerClient);
            }
          } catch (error) {
            problems.push(
              'gagal menyimpan penanda target belum aman: ' +
                errorMessage(error),
            );
          }
        }
      }
    } finally {
      await this.closeClient(this.observer);
      this.observer = null;
      if (this.control) {
        try {
          await this.releaseControlLock();
        } catch (error) {
          problems.push(errorMessage(error));
        }
      }
      this.active = false;
      this.target = null;
      this.requests.clear();
      this.requestFailures = [];
      this.serverWork.clear();
      this.serverWorkFailures = [];
      this.triggers = [];
      this.functions = [];
      this.advisoryKey = null;
    }

    if (problems.length > 0) {
      throw new Error('RaceLifecycle teardown gagal: ' + problems.join('; '));
    }
  }

  private requireTarget(): RaceTarget {
    if (!this.target) {
      throw new Error(
        'Target belum tervalidasi; panggil start() sebelum operasi database.',
      );
    }
    return this.target;
  }

  private async openClient(
    target: RaceTarget,
    label: string,
  ): Promise<RaceClient> {
    return withTimeout(
      this.createClient(target),
      this.connectionTimeoutMs,
      'koneksi ' + label,
    );
  }

  private async connect(): Promise<RaceClient> {
    const target = this.requireTarget();
    assertTargetSafe(target);
    const client = await this.openClient(target, 'target');
    try {
      await this.assertPersistentSafe(client, target);
      return client;
    } catch (error) {
      await this.closeClient(client);
      throw error;
    }
  }

  private async assertPersistentSafe(
    client: RaceClient,
    target: RaceTarget,
  ): Promise<void> {
    const reason = await withTimeout(
      readUnsafeMarker(client, target.key),
      this.observerQueryTimeoutMs,
      'query penanda target',
    );
    if (reason) {
      throw new UnsafeRaceTargetError(target.display, reason);
    }
  }

  private async queryObserver<T>(
    text: string,
    values: unknown[] = [],
  ): Promise<RaceQueryResult<T>> {
    const observer = this.observer;
    if (!observer) {
      throw new Error('observer belum terhubung; tidak dapat membuktikan lock.');
    }
    return withTimeout(
      observer.query<T>(text, values),
      this.observerQueryTimeoutMs,
      'query observer',
    );
  }

  private async queryClient<T>(
    client: RaceClient,
    text: string,
    values: unknown[],
    label: string,
  ): Promise<RaceQueryResult<T>> {
    return withTimeout(
      client.query<T>(text, values),
      this.observerQueryTimeoutMs,
      label,
    );
  }

  private async closeClient(client: RaceClient | null): Promise<void> {
    if (!client) return;
    await withTimeout(
      client.end(),
      this.connectionTimeoutMs,
      'menutup koneksi',
    ).catch(() => undefined);
  }

  private labels(items: Array<{ label: string }>): string {
    return items.map((item) => item.label).join(', ') || 'tanpa label';
  }

  private assertIdentifier(value: string, field: string): void {
    if (!IDENTIFIER.test(value)) {
      throw new Error(field + ' bukan identifier SQL yang valid: ' + value);
    }
  }

  private async waitForQuiescence(): Promise<BusyBackend[]> {
    const deadline = Date.now() + this.quiescenceTimeoutMs;
    let emptyStreak = 0;
    let firstEmptyAt: number | null = null;
    let lastBusy: BusyBackend[] = [];

    for (;;) {
      const result = await this.queryObserver<BusyBackend>(BUSY_BACKENDS_SQL);
      if (result.rows.length === 0) {
        emptyStreak += 1;
        firstEmptyAt ??= Date.now();
        if (
          emptyStreak >= this.quiescenceConfirmations &&
          Date.now() - firstEmptyAt >= this.quiescenceStableMs
        ) {
          return [];
        }
      } else {
        emptyStreak = 0;
        firstEmptyAt = null;
        lastBusy = result.rows;
      }

      if (Date.now() >= deadline) {
        if (lastBusy.length > 0) return lastBusy;
        throw new Error(
          'status transaksi server belum terkonfirmasi dalam ' +
            this.quiescenceTimeoutMs +
            ' ms',
        );
      }
      await delay(this.pollIntervalMs);
    }
  }

  private async dropFixtures(): Promise<void> {
    const client = await this.connect();
    try {
      await client.query("SET lock_timeout = '2000ms'");
      for (const trigger of [...this.triggers].reverse()) {
        await client.query(
          `DROP TRIGGER IF EXISTS ${trigger.name} ON ${trigger.table}`,
        );
        this.triggers = this.triggers.filter(
          (candidate) =>
            candidate.name !== trigger.name || candidate.table !== trigger.table,
        );
      }
      for (const functionName of [...this.functions].reverse()) {
        await client.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
        this.functions = this.functions.filter(
          (candidate) => candidate !== functionName,
        );
      }
    } finally {
      await this.closeClient(client);
    }
  }

  private describeFixtures(): string {
    const fixtures = [
      ...this.triggers.map(
        (trigger) => 'trigger ' + trigger.name + ' on ' + trigger.table,
      ),
      ...this.functions.map((functionName) => 'function ' + functionName + '()'),
    ];
    return fixtures.join(', ');
  }
}
