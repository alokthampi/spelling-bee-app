import firebase_admin
from firebase_admin import credentials, firestore
import glob
import json
import os
from datetime import datetime, timezone

from progress_layout import (DOC_LIMIT_BYTES, PART_PREFIX, RESULTS_PREFIX, USER_ID, assemble_progress,
                             doc_size, is_progress_doc)

BACKUP_DIR = "backup_progress_2027"
SNAPSHOT_PREFIX = "progress_nikku_snapshot_"
SNAPSHOT_PATTERN = f"{SNAPSHOT_PREFIX}*.json"
SNAPSHOT_TIME_FORMAT = "%Y-%m-%d_%H-%M-%S"
# Saved practice results from the Practice tab, all in one file, rewritten when they change
SAVED_RESULTS_FILE = "saved_results_nikku.json"
KEEP_SNAPSHOTS = 5
WARN_AT = 0.7  # warn when any progress document passes 70% of Firestore's 1 MB limit


def list_snapshots(backup_dir):
    """List dated progress snapshots in chronological order."""
    snapshots = []
    for path in glob.glob(os.path.join(backup_dir, SNAPSHOT_PATTERN)):
        stamp = os.path.basename(path)[len(SNAPSHOT_PREFIX):-len(".json")]
        try:
            timestamp = datetime.strptime(stamp, SNAPSHOT_TIME_FORMAT)
        except ValueError:
            continue
        if os.path.isfile(path):
            snapshots.append((timestamp, path))
    return [path for _, path in sorted(snapshots)]


def prune_old_snapshots(backup_dir=BACKUP_DIR):
    """Keep the newest five progress snapshots regardless of age."""
    snapshots = list_snapshots(backup_dir)
    removed = []
    for path in snapshots[:-KEEP_SNAPSHOTS]:
        os.remove(path)
        removed.append(os.path.basename(path))
    print(f"Kept {len(snapshots) - len(removed)} snapshot(s), up to {KEEP_SNAPSHOTS}; "
          f"removed {len(removed)} older" + (": " + ", ".join(removed) if removed else ""))
    return removed


def save_results_backup(results_docs, backup_dir=BACKUP_DIR):
    """Every saved-results document as it is in Firestore ({doc id: data}). Only
    rewritten when something changed, so git history keeps each version."""
    os.makedirs(backup_dir, exist_ok=True)
    path = os.path.join(backup_dir, SAVED_RESULTS_FILE)
    previous = None
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            previous = json.load(f)
    data = json.loads(json.dumps(dict(sorted(results_docs.items())), default=str))
    if previous == data:
        print(f"Saved results unchanged ({len(data)} documents)")
        return
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
    print(f"✅ Saved results backed up: {len(data)} documents in {path}")


def main():
    # The Firebase admin key is stored in the FIREBASE_SERVICE_ACCOUNT GitHub
    # secret (the whole key JSON); the nightly GitHub Actions job passes it in.
    key_json = os.environ.get("FIREBASE_SERVICE_ACCOUNT")
    if not key_json:
        raise SystemExit("FIREBASE_SERVICE_ACCOUNT is not set. This script runs from the "
                         "'Back up progress' GitHub Actions workflow, which provides it.")

    firebase_admin.initialize_app(credentials.Certificate(json.loads(key_json)))
    db = firestore.client()

    # Every progress document: the original one and its slices (see progress_layout.py)
    all_docs = {snap.id: snap.to_dict() or {} for snap in db.collection("progress").stream()}
    docs = {doc_id: d for doc_id, d in all_docs.items() if is_progress_doc(doc_id)}
    save_results_backup({doc_id: d for doc_id, d in all_docs.items() if doc_id.startswith(RESULTS_PREFIX)})
    parts = {doc_id[len(PART_PREFIX):]: d for doc_id, d in docs.items() if doc_id != USER_ID}

    # Saved merged, in the same shape as the snapshots from before the split.
    # split_progress() in progress_layout.py turns one back into documents.
    data = assemble_progress(docs.get(USER_ID), parts)

    # Early warning, long before saves start failing
    for doc_id, d in sorted(docs.items()):
        size = doc_size(d, doc_id)
        if size > DOC_LIMIT_BYTES * WARN_AT:
            # ::warning:: shows up on the workflow run's summary page
            print(f"::warning::progress/{doc_id} is {size:,} bytes "
                  f"({size / DOC_LIMIT_BYTES:.0%} of Firestore's 1 MB limit). Split it further.")
    largest = max(((doc_size(d, i), i) for i, d in docs.items()), default=(0, "-"))
    print(f"{len(docs)} progress documents · largest: progress/{largest[1]} at {largest[0]:,} bytes "
          f"({largest[0] / DOC_LIMIT_BYTES:.0%} of 1 MB)")

    # A new snapshot only if something changed since the last one
    os.makedirs(BACKUP_DIR, exist_ok=True)
    previous = list_snapshots(BACKUP_DIR)
    unchanged = False
    if previous:
        with open(previous[-1], encoding="utf-8") as f:
            unchanged = assemble_progress(json.load(f), {}) == data
    if unchanged:
        print("No changes since", os.path.basename(previous[-1]), "- no new snapshot")
    else:
        timestamp = datetime.now(timezone.utc).strftime(SNAPSHOT_TIME_FORMAT)
        filename = os.path.join(BACKUP_DIR, f"{SNAPSHOT_PREFIX}{timestamp}.json")
        with open(filename, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
        print("✅ Snapshot saved:", filename)

    prune_old_snapshots(BACKUP_DIR)


if __name__ == "__main__":
    main()
