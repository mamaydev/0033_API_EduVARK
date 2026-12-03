import express from 'express';
import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env';

/** Jalur konfigurasi Express: app.set('trust proxy', ...) mengompilasi langsung. */
function assertExpressAccepts(value: number | string | string[]) {
  const app = express();
  expect(() => app.set('trust proxy', value)).not.toThrow();
}

const BASE = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://localhost:5432/eduvark',
} as const;

describe('TRUST_PROXY', () => {
  it('menerima jumlah hop bilangan bulat', () => {
    const env = parseEnv({ ...BASE, TRUST_PROXY: '1' });
    expect(env.TRUST_PROXY).toBe(1);
  });

  it('menerima 0 hop', () => {
    expect(parseEnv({ ...BASE, TRUST_PROXY: '0' }).TRUST_PROXY).toBe(0);
  });

  it('menerima daftar IP, subnet, dan alias Express', () => {
    const env = parseEnv({
      ...BASE,
      TRUST_PROXY: ' loopback , 10.0.0.0/8,203.0.113.5, ::1/128 ',
    });
    expect(env.TRUST_PROXY).toEqual([
      'loopback',
      '10.0.0.0/8',
      '203.0.113.5',
      '::1/128',
    ]);
  });

  it('memakai default lokal untuk nilai kosong atau spasi', () => {
    expect(parseEnv({ ...BASE, TRUST_PROXY: '' }).TRUST_PROXY).toBeUndefined();
    expect(
      parseEnv({ ...BASE, TRUST_PROXY: '   ' }).TRUST_PROXY,
    ).toBeUndefined();
    expect(parseEnv(BASE).TRUST_PROXY).toBeUndefined();
  });

  it('menolak subnet invalid', () => {
    expect(() => parseEnv({ ...BASE, TRUST_PROXY: '10.0.0.0/33' })).toThrow(
      /Invalid environment/,
    );
    expect(() => parseEnv({ ...BASE, TRUST_PROXY: '10.0.0.0/' })).toThrow(
      /Invalid environment/,
    );
    expect(() => parseEnv({ ...BASE, TRUST_PROXY: '10.0.0.0/-1' })).toThrow(
      /Invalid environment/,
    );
    expect(() => parseEnv({ ...BASE, TRUST_PROXY: '::1/129' })).toThrow(
      /Invalid environment/,
    );
  });

  it('menolak entri yang bukan IP/subnet/alias', () => {
    expect(() => parseEnv({ ...BASE, TRUST_PROXY: 'admin' })).toThrow(
      /Invalid environment/,
    );
    expect(() => parseEnv({ ...BASE, TRUST_PROXY: '1,2' })).toThrow(
      /Invalid environment/,
    );
    expect(() => parseEnv({ ...BASE, TRUST_PROXY: '999.1.1.1' })).toThrow(
      /Invalid environment/,
    );
  });

  it('menolak daftar tanpa entri', () => {
    expect(() => parseEnv({ ...BASE, TRUST_PROXY: ',' })).toThrow(
      /Invalid environment/,
    );
    expect(() => parseEnv({ ...BASE, TRUST_PROXY: ' , , ' })).toThrow(
      /Invalid environment/,
    );
  });

  it('menolak jumlah hop overflow di luar bilangan bulat aman', () => {
    expect(() =>
      parseEnv({ ...BASE, TRUST_PROXY: '99999999999999999999' }),
    ).toThrow(/Invalid environment/);
    expect(() =>
      parseEnv({ ...BASE, TRUST_PROXY: '9'.repeat(400) }),
    ).toThrow(/Invalid environment/);
  });

  it('menolak CIDR prefix 0 yang gagal dikompilasi Express', () => {
    expect(() => parseEnv({ ...BASE, TRUST_PROXY: '0.0.0.0/0' })).toThrow(
      /Invalid environment/,
    );
    expect(() => parseEnv({ ...BASE, TRUST_PROXY: '::/0' })).toThrow(
      /Invalid environment/,
    );
  });

  it('menolak zone ID IPv6 bertanda hubung atau titik yang gagal di app.set()', () => {
    for (const value of ['fe80::1%eth-0', 'fe80::1%eth.0']) {
      expect(() => parseEnv({ ...BASE, TRUST_PROXY: value })).toThrow(
        /Invalid environment/,
      );
    }
  });

  it('menerima zone ID IPv6 alfanumerik dan dapat dipasang ke Express', () => {
    for (const value of ['fe80::1%eth0', 'fe80::1%eth0/64']) {
      const parsed = parseEnv({ ...BASE, TRUST_PROXY: value }).TRUST_PROXY;
      expect(parsed).toEqual([value]);
      assertExpressAccepts(parsed as number | string | string[]);
    }
  });

  it('pesan penolakan zone ID tidak memuat nilai input mentah', () => {
    try {
      parseEnv({ ...BASE, TRUST_PROXY: 'fe80::1%eth-0' });
      throw new Error('seharusnya gagal');
    } catch (error) {
      expect((error as Error).message).not.toContain('fe80::1%eth-0');
    }
  });

  it('nilai yang diterima parseEnv dapat dipasang ke Express', () => {
    for (const value of [
      '1',
      '0',
      'loopback,10.0.0.0/8,203.0.113.5,::1/128',
      '::ffff:192.168.0.0/112',
    ]) {
      const parsed = parseEnv({ ...BASE, TRUST_PROXY: value }).TRUST_PROXY;
      expect(parsed).toBeDefined();
      assertExpressAccepts(parsed as number | string | string[]);
    }
  });

  it('pesan validasi tidak memuat nilai input mentah', () => {
    try {
      parseEnv({ ...BASE, TRUST_PROXY: 'nilai-rahasia-tidak-valid' });
      throw new Error('seharusnya gagal');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain('nilai-rahasia-tidak-valid');
    }
  });
});
