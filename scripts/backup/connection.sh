# Sourced by backup.sh and restore.sh.
#
#   split_connection "$DATABASE_URL"
#
# Sets PG_ADDRESS to the address without its password and exports the password as PGPASSWORD, which pg_dump, psql and
# pg_restore read. A command line can be read by every user of the machine (ps, /proc), the environment only by the
# user running the script, so the password must not be an argument. With PG_TOOLS_IMAGE the container gets it by name
# (docker run -e PGPASSWORD), not by value. An address without a password leaves PGPASSWORD as it was, so a password
# file (~/.pgpass) or a PGPASSWORD of your own still works. Error messages never quote the address.
split_connection() {
  local out
  out=$(BC_CONNECTION="$1" node -e '
    let u = null;
    let password = "";
    try {
      u = new URL(process.env.BC_CONNECTION ?? "");
      password = decodeURIComponent(u.password);
    } catch { u = null; }
    if (!u || !/^postgres(ql)?:$/.test(u.protocol)) {
      console.error("the database address must be a postgres:// URL (its password, if any, percent-encoded)");
      process.exit(2);
    }
    u.password = "";
    if (u.searchParams.has("password")) { password = u.searchParams.get("password"); u.searchParams.delete("password"); }
    process.stdout.write(u.href + "\n" + password);
  ') || exit 2
  PG_ADDRESS=${out%%$'\n'*}
  # No second line: the address had no password.
  case "$out" in *$'\n'*) export PGPASSWORD=${out#*$'\n'} ;; esac
}
