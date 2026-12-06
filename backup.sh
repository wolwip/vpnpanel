#!/bin/bash
set -euo pipefail
umask 077

backup_dir=${1:-/root/backups}
container=${2:-vpnpanel}
mkdir -p -- "$backup_dir"
stamp=$(date -u +%F_%H%M%SZ)
temporary=$(mktemp "$backup_dir/.vpnpanel.XXXXXXXX")
archive="$backup_dir/vpnpanel-${stamp}-${temporary##*.}.tar.gz"
trap 'rm -f -- "$temporary"' EXIT

docker exec -i "$container" node --input-type=module - > "$temporary" <<'JS'
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.umask(0o077);
const source = process.env.DATA_DIR || "/app/data";
const work = mkdtempSync(join(tmpdir(), "vpnpanel-backup-"));
try {
  const data = join(work, "data");
  mkdirSync(data, { mode: 0o700 });
  const database = join(data, "vpnpanel.sqlite");
  const db = new DatabaseSync(join(source, "vpnpanel.sqlite"), { readOnly: true });
  try { db.prepare("VACUUM INTO ?").run(database); }
  finally { db.close(); }

  const snapshot = new DatabaseSync(database);
  try {
    if (snapshot.prepare("PRAGMA quick_check").get().quick_check !== "ok") {
      throw new Error("Проверка резервной копии SQLite не пройдена");
    }
    if (snapshot.prepare("SELECT 1 FROM sqlite_schema WHERE name='sessions'").get()) {
      snapshot.exec("DELETE FROM sessions");
    }
  } finally { snapshot.close(); }

  for (const name of ["password.txt", ".panel-key"]) {
    const path = join(source, name);
    if (name === ".panel-key" && !existsSync(path)) continue;
    const copy = join(data, name);
    copyFileSync(path, copy);
    chmodSync(copy, 0o600);
  }
  const result = spawnSync("tar", ["-czf", "-", "-C", work, "data"], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (result.status !== 0) throw result.error || new Error("Ошибка архивирования");
} finally {
  rmSync(work, { recursive: true, force: true });
}
JS

tar -tzf "$temporary" >/dev/null
mv -- "$temporary" "$archive"
printf 'BACKUP_OK %s\n' "$archive"
