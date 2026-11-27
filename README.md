# timewatch

Records a folder's history and lets you rewind it. It watches a folder, takes a snapshot whenever files change, stores each distinct file content only once, and can restore the folder to any snapshot. Writes are atomic (temp file, fsync, rename), so a process killed mid-snapshot never leaves a half-written file in the store.

Snapshots live in `<folder>/.timewatch/` (which is never snapshotted itself). Requires Node.js; no dependencies.

## Usage

```
node bin/timewatch.js watch    <folder>        # snapshot now, then on every change (Ctrl+C to stop)
node bin/timewatch.js snapshot <folder>        # take one snapshot now (skipped if nothing changed)
node bin/timewatch.js list     <folder>        # show snapshots: id, time, file count, size
node bin/timewatch.js restore  <folder> <id>   # make the folder match snapshot <id> (or "latest")
```

Restore first saves the current state as a new snapshot, so it can be undone. Restore is atomic per file, not for the whole folder; if it is interrupted, run it again.

## Stress test

```
node test/chaos.js <workdir> [--ops 5000] [--restores 50] [--seed N]
```

Builds a small synthetic project in `<workdir>`, applies random edits, renames and deletes while repeatedly killing the recorder (including at random points inside a snapshot), then restores random snapshots and checks every file matches the original byte for byte. Prints `PASS` or `FAIL`. The full default run takes about four minutes. `<workdir>` is deleted and recreated each run, so point it at a scratch folder.
