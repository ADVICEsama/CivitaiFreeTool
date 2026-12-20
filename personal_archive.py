"""Local user-authored data only. No network, sidecar updates or export hooks."""
from contextlib import closing
from functools import lru_cache
import json
import os
from pathlib import Path
import sqlite3
import stat
import uuid

import config
import data_storage
import model_manager


LIMITS = {"notes": 16000, "tags": 1000, "parameters": 8000, "combinations": 8000,
          "workflows": 16000, "examples": 16000}


def _stamp(path):
    s = os.stat(path)
    if not stat.S_ISREG(s.st_mode) or not s.st_size:
        raise ValueError
    return s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns


@lru_cache(maxsize=128)
def _digest(path, stamp):
    # Never trust a filename, an abbreviated hash or an unverified remote hash.
    digest = model_manager.compute_sha256(path)
    if not digest or _stamp(path) != stamp:
        raise ValueError
    return digest.lower()


def _validate(fields):
    if not isinstance(fields, dict) or set(fields) != {*LIMITS, "rating"}:
        raise ValueError
    if type(fields["rating"]) is not int or not 0 <= fields["rating"] <= 5:
        raise ValueError
    for name, limit in LIMITS.items():
        if not isinstance(fields[name], str) or len(fields[name]) > limit:
            raise ValueError
    return fields


def access(api, path, token=None, fields=None):
    writing = token is not None
    try:
        path = api._resolve_model_path(path)
        rows = api._selected_model_rows([path]) if path else []
        if not rows:
            return {"ok": False, "error": "unavailable"}
        version = str(rows[0].get("verId") or "")
        if not version.isdecimal() or len(version) > 24:
            version = ""
        if writing:
            _validate(fields)
        stamp = _stamp(path)
        digest = _digest(path, stamp)
        # The potentially long model read must not block queue/config writes.
        with data_storage.LOCK:
            if _stamp(path) != stamp:
                raise ValueError
            database = Path(config.APP_DIR) / data_storage.ARCHIVE_NAME
            with closing(sqlite3.connect(database, timeout=2)) as db, db:
                if db.execute("PRAGMA user_version").fetchone()[0] not in (0, 1):
                    return {"ok": False, "error": "failed"}
                db.execute("BEGIN IMMEDIATE" if writing else "BEGIN")
                db.execute("""CREATE TABLE IF NOT EXISTS profiles (
                    digest TEXT NOT NULL, version TEXT NOT NULL, revision TEXT NOT NULL,
                    payload TEXT NOT NULL, PRIMARY KEY (digest,version))""")
                if not db.execute("PRAGMA user_version").fetchone()[0]:
                    db.execute("PRAGMA user_version=1")
                row = db.execute("SELECT revision,payload FROM profiles WHERE digest=? AND version=?",
                                 (digest, version)).fetchone()
                # Allow first metadata identification to inherit unversioned notes.
                inherited = not row and bool(version)
                if inherited:
                    row = db.execute("SELECT revision,payload FROM profiles WHERE digest=? AND version=''",
                                     (digest,)).fetchone()
                identity = digest + ":" + version + ":"
                current = identity + (row[0] if row else "")
                if writing:
                    if current != token:
                        return {"ok": False, "error": "conflict"}
                    revision = uuid.uuid4().hex
                    if inherited and row:
                        db.execute("UPDATE profiles SET version=? WHERE digest=? AND version=''",
                                   (version, digest))
                    db.execute("""INSERT INTO profiles VALUES (?,?,?,?)
                        ON CONFLICT(digest,version) DO UPDATE SET revision=excluded.revision,
                        payload=excluded.payload""", (digest, version, revision, json.dumps(fields)))
                    current = identity + revision
                else:
                    fields = _validate(json.loads(row[1])) if row else dict.fromkeys(LIMITS, "") | {"rating": 0}
                return {"ok": True, "token": current, "fields": fields}
    except (OSError, ValueError, TypeError, sqlite3.Error):
        return {"ok": False, "error": "failed"}
