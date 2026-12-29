# note-sync

Merges the changes that one user makes to their notes on several devices.

```ts
const sync = createSync({ clock: Date.now, saved });
sync.push({ device: 'phone', sentAt, changes }); // a device uploads its queue
sync.pull(since); // and downloads what is new
fs.writeFileSync(file, JSON.stringify(sync.save()));
```

- `src/sync.ts` uploads, downloads and saving
- `src/clock.ts` corrects the times of the devices
- `src/merge.ts` applies a change to a note
- `src/tags.ts` lists of tags
- `src/backup.ts` turns a saved file into text for the weekly backup

The rules are in `docs/sync.md`. Node 24 runs the TypeScript files directly: `node --test`.
