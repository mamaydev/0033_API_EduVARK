-- Preferensi VARK per akun mahasiswa.
--
-- Sebelum revisi ini, VARK disimpan pada auth_sessions.vark_type dan dikunci
-- per sesi sehingga mahasiswa harus memilih ulang setiap login. Sumber
-- otorisasi sekarang adalah users.vark_type; kolom sesi tetap dipertahankan
-- sebagai snapshot preferensi saat sesi dibuat untuk keperluan sejarah/audit.
--
-- Migrasi ini aditif dan tidak mengubah atau menghapus data sesi lama:
--   * backfill hanya mengambil VARK dari sesi terbaru mahasiswa yang valid;
--   * mahasiswa tanpa riwayat VARK tetap NULL dan akan diminta memilih sekali
--     pada login berikutnya;
--   * role non-STUDENT tidak diisi.
ALTER TABLE users
    ADD COLUMN vark_type text;

-- Versi kredensial terpisah dari `xmin`: login membandingkan nilai ini untuk
-- menolak sesi yang dimintakan dari state kredensial lama (reset password,
-- perubahan role/login id, atau status). Perubahan preferensi VARK tidak
-- boleh membatalkan login yang sedang berjalan, karena VARK bukan bagian
-- dari kredensial maupun otorisasi role.
ALTER TABLE users
    ADD COLUMN auth_version bigint NOT NULL DEFAULT 0;

CREATE FUNCTION bump_users_auth_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.password_hash IS DISTINCT FROM OLD.password_hash
       OR NEW.role IS DISTINCT FROM OLD.role
       OR NEW.status IS DISTINCT FROM OLD.status
       OR NEW.login_id IS DISTINCT FROM OLD.login_id
       OR NEW.must_change_password IS DISTINCT FROM OLD.must_change_password THEN
        NEW.auth_version := OLD.auth_version + 1;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_users_auth_version
    BEFORE UPDATE ON users
    FOR EACH ROW
    EXECUTE FUNCTION bump_users_auth_version();

UPDATE users u
SET vark_type = latest.vark_type
FROM (
    SELECT DISTINCT ON (s.user_id)
        s.user_id,
        s.vark_type
    FROM auth_sessions s
    JOIN users su ON su.id = s.user_id
    WHERE s.vark_type IS NOT NULL
      AND su.role = 'STUDENT'
    ORDER BY s.user_id, s.last_seen_at DESC, s.created_at DESC, s.id DESC
) latest
WHERE u.id = latest.user_id
  AND u.role = 'STUDENT'
  AND u.vark_type IS NULL;

ALTER TABLE users
    ADD CONSTRAINT ck_users_vark CHECK (
        vark_type IS NULL
        OR vark_type IN ('VISUAL', 'AURAL', 'READ_WRITE', 'KINESTHETIC')
    );

COMMENT ON COLUMN users.vark_type IS
    'Preferensi VARK akun mahasiswa; sumber otorisasi akses materi.';
COMMENT ON COLUMN auth_sessions.vark_type IS
    'Snapshot preferensi VARK saat sesi dibuat; bukan sumber otorisasi.';
