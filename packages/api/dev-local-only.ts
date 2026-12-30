// Guard for the dev-only scripts that delete or disable accounts.
//
// The environment name cannot be trusted here: the server's own compose file runs
// with NODE_ENV=qa. The database host can: these scripts run only against a
// database on this machine.

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

export function isLocalDatabase(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    // pg lets ?host= override the host in the address.
    return LOCAL_HOSTS.includes(parsed.hostname) && !parsed.searchParams.has('host');
  } catch {
    return false;
  }
}

/** Stops the process unless the database is on this machine and this is not production. */
export function assertLocalDevelopment(databaseUrl: string | undefined): void {
  if (process.env.NODE_ENV !== 'production' && isLocalDatabase(databaseUrl)) return;
  console.error('\n  ✗ ABORT: this script runs only against a database on this machine (localhost).\n');
  process.exit(1);
}

/** Password for the accounts a dev script creates. No default, so none is ever shipped. */
export function requireDevPassword(): string {
  const password = process.env.DEV_ACCOUNT_PASSWORD;
  if (password?.trim()) return password;
  console.error('\n  ✗ ABORT: set DEV_ACCOUNT_PASSWORD to the password you want, then run again.\n');
  process.exit(1);
}
