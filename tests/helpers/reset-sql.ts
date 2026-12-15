/** Satu sumber daftar tabel yang di-reset antar integration test. */
export const RESET_DB_SQL = `
  TRUNCATE TABLE
    audit_logs,
    assessments,
    submissions,
    feedback,
    materials,
    case_studies,
    topics,
    teaching_assignments,
    enrollments,
    auth_sessions,
    classes,
    users
  RESTART IDENTITY CASCADE
`;
