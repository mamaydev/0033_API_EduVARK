import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DisposableRaceTargetError,
  RaceLifecycle,
  UnsafeRaceTargetError,
  resolveDisposableRaceTarget,
  type RaceClient,
  type RaceLifecycleOptions,
  type RaceQueryResult,
  type RaceTarget,
} from '../helpers/race-lifecycle';
import {
  assertConnectionStringNotMarkedUnsafe,
  assertConnectionStringSafeInMemory,
  clearUnsafeTargetRegistry,
  markTargetUnsafe,
} from '../helpers/race-target';

const SAFE_URL =
  'postgresql://tester:secret@127.0.0.1:55432/eduvark_alignment_test';
const SAFE_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: SAFE_URL,
};
const ADVISORY_KEY = 8_231_456_789_012;

afterEach(() => {
  clearUnsafeTargetRegistry();
});

type QueryHandler = (
  text: string,
  values?: unknown[],
) => RaceQueryResult | Promise<RaceQueryResult>;

function ok(rows: Record<string, unknown>[] = []): RaceQueryResult {
  return { rows, rowCount: rows.length };
}

class FakeClient implements RaceClient {
  readonly queries: Array<{ text: string; values?: unknown[] }> = [];
  connected = false;
  ended = false;

  constructor(private readonly handler: QueryHandler = () => ok()) {}

  async connect(): Promise<void> {
    this.connected = true;
  }

  async query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<RaceQueryResult<T>> {
    this.queries.push({ text, values });
    const result = await this.handler(text, values);
    return result as RaceQueryResult<T>;
  }

  async end(): Promise<void> {
    this.ended = true;
  }
}

function observerHandler(
  busyRows: Record<string, unknown>[] = [],
): QueryHandler {
  return (text) => {
    // Query quiescence memuat pg_stat_activity sekaligus pg_backend_pid()
    // untuk mengecualikan observer; periksa pg_stat_activity lebih dulu.
    if (text.includes('pg_stat_activity')) return ok(busyRows);
    if (text.includes('pg_backend_pid')) return ok([{ pid: 5000 }]);
    return ok();
  };
}

function controlHandler(events: string[]): QueryHandler {
  return (text) => {
    if (text.includes('pg_backend_pid')) return ok([{ pid: 5001 }]);
    if (text.includes('pg_advisory_unlock')) {
      events.push('unlock');
      return ok([{ pg_advisory_unlock: true }]);
    }
    if (text.includes('pg_advisory_lock')) {
      events.push('lock');
      return ok([{ pg_advisory_lock: null }]);
    }
    return ok();
  };
}

function ddlHandler(
  events: string[],
  options: { failTrigger?: boolean } = {},
): QueryHandler {
  return (text) => {
    if (text.includes('CREATE FUNCTION')) {
      events.push('create-function');
      return ok();
    }
    if (text.includes('CREATE TRIGGER')) {
      if (options.failTrigger) {
        throw new Error('simulasi CREATE TRIGGER gagal');
      }
      events.push('create-trigger');
      return ok();
    }
    if (text.includes('DROP TRIGGER')) {
      events.push('drop-trigger');
      return ok();
    }
    if (text.includes('DROP FUNCTION')) {
      events.push('drop-function');
      return ok();
    }
    return ok();
  };
}

function queueFactory(clients: RaceClient[]) {
  let index = 0;
  return vi.fn(async (_target: RaceTarget): Promise<RaceClient> => {
    const client = clients[index];
    index += 1;
    if (!client) throw new Error('fake client habis');
    await client.connect();
    return client;
  });
}

function triggerInput() {
  return {
    functionName: 'test_block_submission_insert',
    triggerName: 'test_block_submission_insert',
    table: 'submissions',
    timing: 'BEFORE' as const,
    event: 'INSERT',
    advisoryKey: ADVISORY_KEY,
  };
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('kondisi tidak tercapai: ' + label);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function lifecycleWith(
  factory: (target: RaceTarget) => Promise<RaceClient>,
  options: RaceLifecycleOptions = {},
): RaceLifecycle {
  return new RaceLifecycle({
    env: SAFE_ENV,
    createClient: factory,
    pollIntervalMs: 1,
    quiescenceStableMs: 1,
    persistUnsafeMarker: false,
    ...options,
  });
}

async function teardownError(lifecycle: RaceLifecycle): Promise<Error> {
  try {
    await lifecycle.teardown();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error('teardown seharusnya gagal');
}

describe('guard target regresi konkurensi', () => {
  it.each(['localhost', '127.0.0.1', '[::1]'])(
    'menerima PostgreSQL lokal %s dengan database _test',
    (host) => {
      const target = resolveDisposableRaceTarget({
        ...SAFE_ENV,
        DATABASE_URL: 'postgresql://u:p@' + host + ':55432/eduvark_test',
      });
      expect(target.database).toBe('eduvark_test');
      expect(target.host).toBe(host === '[::1]' ? '::1' : host);
      expect(target.display).toContain('/eduvark_test');
      expect(target.display).not.toContain('u:p');
    },
  );

  it('menolak host non-lokal', () => {
    expect(() =>
      resolveDisposableRaceTarget({
        ...SAFE_ENV,
        DATABASE_URL: 'postgresql://u:p@db.example.com:5432/eduvark_test',
      }),
    ).toThrow(/non-lokal/);
  });

  it('menolak database yang tidak berakhiran _test', () => {
    expect(() =>
      resolveDisposableRaceTarget({
        ...SAFE_ENV,
        DATABASE_URL: 'postgresql://u:p@127.0.0.1:55432/eduvark_alignment',
      }),
    ).toThrow(/_test/);
  });

  it('menolak NODE_ENV non-test dan runtime Render', () => {
    expect(() =>
      resolveDisposableRaceTarget({
        DATABASE_URL: SAFE_URL,
        NODE_ENV: 'production',
      }),
    ).toThrow(/NODE_ENV=test/);
    expect(() =>
      resolveDisposableRaceTarget({
        ...SAFE_ENV,
        RENDER: 'true',
      }),
    ).toThrow(/Render/);
  });

  it('tidak membiarkan ALLOW_TEST_DB_RESET melewati guard', () => {
    expect(() =>
      resolveDisposableRaceTarget({
        ...SAFE_ENV,
        ALLOW_TEST_DB_RESET: '1',
        DATABASE_URL: 'postgresql://u:p@db.example.com:5432/production',
      }),
    ).toThrow(/non-lokal/);
    expect(() =>
      resolveDisposableRaceTarget({
        ...SAFE_ENV,
        ALLOW_TEST_DB_RESET: '1',
        DATABASE_URL: 'postgresql://u:p@127.0.0.1:55432/eduvark_alignment',
      }),
    ).toThrow(/_test/);
  });

  it.each([
    ['host', '?host=10.0.0.5'],
    ['port', '?port=6543'],
    ['unix socket', '?host=%2Fvar%2Frun%2Fpostgresql'],
  ])('menolak parameter %s yang mengubah target efektif', (_label, query) => {
    expect(() =>
      resolveDisposableRaceTarget({
        ...SAFE_ENV,
        DATABASE_URL: SAFE_URL + query,
      }),
    ).toThrow(/mengubah target efektif/);
  });

  it('override target ditolak sebelum koneksi atau SQL apa pun', async () => {
    const factory = vi.fn(async (_target: RaceTarget): Promise<RaceClient> => {
      throw new Error('factory tidak boleh dipanggil');
    });
    const lifecycle = new RaceLifecycle({
      env: {
        ...SAFE_ENV,
        DATABASE_URL: SAFE_URL + '?host=10.0.0.5',
      },
      createClient: factory,
      persistUnsafeMarker: false,
    });

    await expect(lifecycle.start()).rejects.toBeInstanceOf(
      DisposableRaceTargetError,
    );
    await lifecycle.teardown();

    expect(factory).not.toHaveBeenCalled();
  });

  it('pool aplikasi harus memakai target efektif yang sama', async () => {
    const observer = new FakeClient(observerHandler());
    const factory = queueFactory([observer]);
    const lifecycle = lifecycleWith(factory);

    await lifecycle.start();
    expect(() =>
      lifecycle.assertPoolTarget({
        options: { connectionString: SAFE_URL },
      }),
    ).not.toThrow();
    expect(() =>
      lifecycle.assertPoolTarget({
        options: { connectionString: SAFE_URL + '?host=10.0.0.5' },
      }),
    ).toThrow(/target efektif|berbeda/);
    expect(() =>
      lifecycle.assertPoolTarget({
        options: { connectionString: SAFE_URL + '?port=6543' },
      }),
    ).toThrow(/target efektif|berbeda/);

    await lifecycle.teardown();
  });

  it('guard yang menolak tidak pernah membuat koneksi; teardown aman setelah beforeEach gagal', async () => {
    const factory = vi.fn(async (_target: RaceTarget): Promise<RaceClient> => {
      throw new Error('factory tidak boleh dipanggil');
    });
    const lifecycle = new RaceLifecycle({
      env: {
        ...SAFE_ENV,
        ALLOW_TEST_DB_RESET: '1',
        DATABASE_URL: 'postgresql://u:p@db.example.com:5432/production',
      },
      createClient: factory,
    });

    await expect(lifecycle.start()).rejects.toBeInstanceOf(
      DisposableRaceTargetError,
    );
    await lifecycle.teardown();

    expect(factory).not.toHaveBeenCalled();
  });
});

describe('penanda target belum aman', () => {
  it('registry memblokir reset in-memory tanpa koneksi', () => {
    const target = resolveDisposableRaceTarget(SAFE_ENV);
    markTargetUnsafe(target, 'timeout teardown');

    expect(() =>
      assertConnectionStringSafeInMemory(SAFE_URL),
    ).toThrow(UnsafeRaceTargetError);
  });

  it('penanda persisten memblokir reset sebelum TRUNCATE', async () => {
    const markerClient = new FakeClient((text) => {
      if (text.includes('test_race_unsafe_targets')) {
        return ok([{ reason: 'timeout teardown' }]);
      }
      return ok();
    });

    await expect(
      assertConnectionStringNotMarkedUnsafe(markerClient, SAFE_URL),
    ).rejects.toBeInstanceOf(UnsafeRaceTargetError);
  });
});

describe('RaceLifecycle teardown', () => {
  it('setup gagal sebagian hanya menghapus function yang sudah tercatat', async () => {
    const events: string[] = [];
    const observer = new FakeClient(observerHandler());
    const setupDdl = new FakeClient(ddlHandler(events, { failTrigger: true }));
    const cleanupDdl = new FakeClient(ddlHandler(events));
    const factory = queueFactory([observer, setupDdl, cleanupDdl]);
    const lifecycle = lifecycleWith(factory);

    await lifecycle.start();
    await expect(
      lifecycle.createBlockingTrigger(triggerInput()),
    ).rejects.toThrow(/simulasi CREATE TRIGGER gagal/);

    await lifecycle.teardown();

    expect(
      cleanupDdl.queries.some((query) =>
        query.text.includes('DROP FUNCTION'),
      ),
    ).toBe(true);
    expect(
      cleanupDdl.queries.some((query) =>
        query.text.includes('DROP TRIGGER'),
      ),
    ).toBe(false);
    expect(events).toEqual(['create-function', 'drop-function']);
    for (const call of factory.mock.calls) {
      expect(call[0].connectionString).toBe(SAFE_URL);
    }
  });

  it('melepas lock, menunggu request selesai, lalu menghapus fixture', async () => {
    const events: string[] = [];
    const observer = new FakeClient(observerHandler());
    const control = new FakeClient(controlHandler(events));
    const setupDdl = new FakeClient(ddlHandler(events));
    const cleanupDdl = new FakeClient(ddlHandler(events));
    const factory = queueFactory([
      observer,
      setupDdl,
      control,
      cleanupDdl,
    ]);
    const lifecycle = lifecycleWith(factory, { requestTimeoutMs: 2_000 });

    await lifecycle.start();
    await lifecycle.createBlockingTrigger(triggerInput());
    await lifecycle.holdAdvisoryLock(ADVISORY_KEY);

    let resolveRequest: (value: string) => void = () => undefined;
    const request = new Promise<string>((resolve) => {
      resolveRequest = resolve;
    });
    request.then(() => events.push('request-settled'));
    lifecycle.trackRequest(request, 'pengiriman uji');

    const teardown = lifecycle.teardown();
    await waitUntil(() => events.includes('unlock'), 'unlock dilepas');
    expect(events).not.toContain('drop-trigger');
    expect(events).not.toContain('drop-function');

    resolveRequest('selesai');
    await teardown;

    expect(events.indexOf('unlock')).toBeLessThan(
      events.indexOf('request-settled'),
    );
    expect(events.indexOf('request-settled')).toBeLessThan(
      events.indexOf('drop-trigger'),
    );
    expect(events.indexOf('drop-trigger')).toBeLessThan(
      events.indexOf('drop-function'),
    );
    expect(cleanupDdl.connected).toBe(true);
  });

  it('request yang belum selesai menggagalkan teardown tanpa DDL', async () => {
    const events: string[] = [];
    const observer = new FakeClient(observerHandler());
    const control = new FakeClient(controlHandler(events));
    const setupDdl = new FakeClient(ddlHandler(events));
    const cleanupDdl = new FakeClient(ddlHandler(events));
    const factory = queueFactory([
      observer,
      setupDdl,
      control,
      cleanupDdl,
    ]);
    const lifecycle = lifecycleWith(factory, { requestTimeoutMs: 30 });

    await lifecycle.start();
    await lifecycle.createBlockingTrigger(triggerInput());
    await lifecycle.holdAdvisoryLock(ADVISORY_KEY);

    let resolveRequest: (value: string) => void = () => undefined;
    const request = new Promise<string>((resolve) => {
      resolveRequest = resolve;
    });
    lifecycle.trackRequest(request, 'pengiriman menggantung');

    const error = await teardownError(lifecycle);
    expect(error.message).toMatch(
      /request masih berjalan.*pengiriman menggantung/,
    );
    expect(error.message).toMatch(/fixture tertinggal/);
    expect(events).not.toContain('drop-trigger');
    expect(events).not.toContain('drop-function');
    expect(cleanupDdl.connected).toBe(false);

    resolveRequest('selesai');
    await request;
  });

  it('transaksi backend yang belum tenang menggagalkan teardown tanpa DDL', async () => {
    const events: string[] = [];
    const observer = new FakeClient(
      observerHandler([
        {
          pid: 777,
          state: 'idle in transaction',
          wait_event_type: null,
          query: 'INSERT INTO submissions ...',
        },
      ]),
    );
    const setupDdl = new FakeClient(ddlHandler(events));
    const cleanupDdl = new FakeClient(ddlHandler(events));
    const factory = queueFactory([observer, setupDdl, cleanupDdl]);
    const lifecycle = lifecycleWith(factory, {
      quiescenceTimeoutMs: 30,
    });

    await lifecycle.start();
    await lifecycle.createBlockingTrigger(triggerInput());

    const error = await teardownError(lifecycle);
    expect(error.message).toMatch(
      /transaksi backend masih berjalan.*pid 777/,
    );
    expect(error.message).toMatch(/fixture tertinggal/);
    expect(events).not.toContain('drop-trigger');
    expect(events).not.toContain('drop-function');
    expect(cleanupDdl.connected).toBe(false);
  });

  it('kegagalan query status transaksi melewati DDL dan melaporkan fixture', async () => {
    const events: string[] = [];
    const observer = new FakeClient((text) => {
      if (text.includes('pg_stat_activity')) {
        throw new Error('observer putus');
      }
      if (text.includes('pg_backend_pid')) return ok([{ pid: 5000 }]);
      return ok();
    });
    const setupDdl = new FakeClient(ddlHandler(events));
    const cleanupDdl = new FakeClient(ddlHandler(events));
    const factory = queueFactory([observer, setupDdl, cleanupDdl]);
    const lifecycle = lifecycleWith(factory);

    await lifecycle.start();
    await lifecycle.createBlockingTrigger(triggerInput());

    await expect(lifecycle.teardown()).rejects.toThrow(
      /status transaksi server tidak dapat dipastikan.*fixture tertinggal/,
    );
    expect(events).not.toContain('drop-trigger');
    expect(events).not.toContain('drop-function');
    expect(cleanupDdl.connected).toBe(false);
  });

  it('transport request gagal tanpa bukti server melewati DDL dan menandai target', async () => {
    const events: string[] = [];
    const observer = new FakeClient(observerHandler());
    const setupDdl = new FakeClient(ddlHandler(events));
    const cleanupDdl = new FakeClient(ddlHandler(events));
    const factory = queueFactory([observer, setupDdl, cleanupDdl]);
    const lifecycle = lifecycleWith(factory);

    await lifecycle.start();
    await lifecycle.createBlockingTrigger(triggerInput());
    const failed = lifecycle.trackRequest(
      Promise.reject(new Error('client terputus')),
      'pengiriman putus',
    );
    await expect(failed).rejects.toThrow('client terputus');

    const error = await teardownError(lifecycle);
    expect(error.message).toMatch(
      /transport request gagal tanpa bukti penyelesaian server/,
    );
    expect(error.message).toMatch(/pengiriman putus/);
    expect(error.message).toMatch(/fixture tertinggal/);
    expect(events).not.toContain('drop-trigger');
    expect(cleanupDdl.connected).toBe(false);
  });

  it('transport gagal menunggu bukti pekerjaan server sebelum DDL', async () => {
    const events: string[] = [];
    const observer = new FakeClient(observerHandler());
    const setupDdl = new FakeClient(ddlHandler(events));
    const cleanupDdl = new FakeClient(ddlHandler(events));
    const factory = queueFactory([observer, setupDdl, cleanupDdl]);
    const lifecycle = lifecycleWith(factory);

    await lifecycle.start();
    await lifecycle.createBlockingTrigger(triggerInput());
    const failed = lifecycle.trackRequest(
      Promise.reject(new Error('client terputus')),
      'pengiriman putus',
    );
    await expect(failed).rejects.toThrow('client terputus');

    let resolveWork: () => void = () => undefined;
    const work = new Promise<void>((resolve) => {
      resolveWork = resolve;
    });
    work.then(() => events.push('server-work-settled'));
    lifecycle.trackServerWork(work, 'handler server');

    const teardown = lifecycle.teardown();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).not.toContain('drop-trigger');

    resolveWork();
    await teardown;

    expect(events.indexOf('server-work-settled')).toBeLessThan(
      events.indexOf('drop-trigger'),
    );
    expect(cleanupDdl.connected).toBe(true);
  });

  it('snapshot kosong sesaat tidak cukup untuk menjalankan DDL', async () => {
    const events: string[] = [];
    let samples = 0;
    const observer = new FakeClient((text) => {
      if (text.includes('pg_stat_activity')) {
        samples += 1;
        if (samples === 1) return ok();
        return ok([
          {
            pid: 777,
            state: 'active',
            wait_event_type: null,
            wait_event: null,
            application_name: null,
          },
        ]);
      }
      if (text.includes('pg_backend_pid')) return ok([{ pid: 5000 }]);
      return ok();
    });
    const setupDdl = new FakeClient(ddlHandler(events));
    const cleanupDdl = new FakeClient(ddlHandler(events));
    const factory = queueFactory([observer, setupDdl, cleanupDdl]);
    const lifecycle = lifecycleWith(factory, {
      quiescenceTimeoutMs: 40,
      quiescenceConfirmations: 3,
    });

    await lifecycle.start();
    await lifecycle.createBlockingTrigger(triggerInput());

    const error = await teardownError(lifecycle);
    expect(error.message).toMatch(
      /transaksi backend masih berjalan.*pid 777/,
    );
    expect(events).not.toContain('drop-trigger');
    expect(cleanupDdl.connected).toBe(false);
  });

  it('observer yang tidak merespons dibatasi tenggat dan melewati DDL', async () => {
    const events: string[] = [];
    const observer = new FakeClient((text) => {
      if (text.includes('pg_stat_activity')) return new Promise(() => {});
      if (text.includes('pg_backend_pid')) return ok([{ pid: 5000 }]);
      return ok();
    });
    const setupDdl = new FakeClient(ddlHandler(events));
    const cleanupDdl = new FakeClient(ddlHandler(events));
    const factory = queueFactory([observer, setupDdl, cleanupDdl]);
    const lifecycle = lifecycleWith(factory, {
      observerQueryTimeoutMs: 20,
      quiescenceTimeoutMs: 200,
    });

    await lifecycle.start();
    await lifecycle.createBlockingTrigger(triggerInput());

    const error = await teardownError(lifecycle);
    expect(error.message).toMatch(
      /status transaksi server tidak dapat dipastikan.*query observer/,
    );
    expect(events).not.toContain('drop-trigger');
    expect(cleanupDdl.connected).toBe(false);
  });

  it('koneksi observer yang tidak merespons dibatasi tenggat', async () => {
    const factory = vi.fn(
      () => new Promise<RaceClient>(() => undefined),
    );
    const lifecycle = new RaceLifecycle({
      env: SAFE_ENV,
      createClient: factory,
      connectionTimeoutMs: 20,
      persistUnsafeMarker: false,
    });

    await expect(lifecycle.start()).rejects.toThrow(
      /koneksi observer.*20 ms/,
    );
    await lifecycle.teardown();

    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('teardown gagal memblokir lifecycle berikutnya tanpa koneksi', async () => {
    const events: string[] = [];
    const observer = new FakeClient(observerHandler());
    const setupDdl = new FakeClient(ddlHandler(events));
    const cleanupDdl = new FakeClient(ddlHandler(events));
    const factory = queueFactory([observer, setupDdl, cleanupDdl]);
    const lifecycle = lifecycleWith(factory, { requestTimeoutMs: 20 });

    await lifecycle.start();
    await lifecycle.createBlockingTrigger(triggerInput());

    let resolveRequest: (value: string) => void = () => undefined;
    const request = new Promise<string>((resolve) => {
      resolveRequest = resolve;
    });
    lifecycle.trackRequest(request, 'pengiriman menggantung');
    await teardownError(lifecycle);

    const nextFactory = vi.fn(
      async (_target: RaceTarget): Promise<RaceClient> => {
        throw new Error('factory tidak boleh dipanggil');
      },
    );
    const next = new RaceLifecycle({
      env: SAFE_ENV,
      createClient: nextFactory,
      persistUnsafeMarker: false,
    });

    await expect(next.start()).rejects.toBeInstanceOf(UnsafeRaceTargetError);
    await expect(next.resetDatabase()).rejects.toThrow(
      /Target belum tervalidasi/,
    );
    await expect(next.createBlockingTrigger(triggerInput())).rejects.toThrow(
      /Target belum tervalidasi/,
    );
    await next.teardown();

    expect(nextFactory).not.toHaveBeenCalled();

    resolveRequest('selesai');
    await request;
  });

  it('teardown gagal menyimpan penanda target belum aman ke database', async () => {
    const events: string[] = [];
    const observer = new FakeClient(observerHandler());
    const setupDdl = new FakeClient(ddlHandler(events));
    const markerClient = new FakeClient(ddlHandler(events));
    const factory = queueFactory([observer, setupDdl, markerClient]);
    const lifecycle = lifecycleWith(factory, {
      requestTimeoutMs: 20,
      persistUnsafeMarker: true,
    });

    await lifecycle.start();
    await lifecycle.createBlockingTrigger(triggerInput());

    let resolveRequest: (value: string) => void = () => undefined;
    const request = new Promise<string>((resolve) => {
      resolveRequest = resolve;
    });
    lifecycle.trackRequest(request, 'pengiriman menggantung');

    const error = await teardownError(lifecycle);
    expect(error.message).toMatch(/request masih berjalan/);
    expect(
      markerClient.queries.some((query) =>
        query.text.includes('CREATE TABLE IF NOT EXISTS'),
      ),
    ).toBe(true);
    expect(
      markerClient.queries.some((query) =>
        query.text.includes('INSERT INTO test_race_unsafe_targets'),
      ),
    ).toBe(true);

    resolveRequest('selesai');
    await request;
  });

  it('teardown tanpa target tervalidasi tidak membuat koneksi', async () => {
    const factory = vi.fn(async (_target: RaceTarget): Promise<RaceClient> => {
      throw new Error('factory tidak boleh dipanggil');
    });
    const lifecycle = new RaceLifecycle({
      env: SAFE_ENV,
      createClient: factory,
    });

    await lifecycle.teardown();

    expect(factory).not.toHaveBeenCalled();
  });
});
