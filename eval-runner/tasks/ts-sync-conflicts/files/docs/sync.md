# How notes are merged

People edit their notes on several devices, often without a connection. Each device keeps its changes in a
queue and uploads them when it can. One sync object merges the uploads of one user. That is a few hundred
notes, so clear code matters more than speed.

## 1. Uploads

- Each device counts its changes in `seq`: 1, 2, 3 and so on. The name of the device and `seq` together
  identify a change.
- When an answer gets lost, the device uploads the same changes again, often together with new ones. A
  change that we already have is not applied a second time.
- On a bad connection uploads overtake each other, so change 5 may arrive before change 4. Both count.
- `accepted` in the answer lists the `seq` of every change in the upload, also of those we already had. The
  device then takes them out of its queue.

## 2. When a change was made

- Device clocks can be hours off. `sentAt` is what the clock of the device showed when it uploaded. We compare
  that with our clock and correct every `madeAt` in the upload by the difference. For example, a phone that is
  one hour fast uploads at 10:00 with `sentAt` 11:00. Its change with `madeAt` 10:50 was made at 9:50.
- People set their clocks, so every upload has its own difference. When a change is uploaded again, its first
  upload counts.
- If the corrected time is later than the moment the upload reached us, that moment counts instead.
- Whatever the points above say, a change never counts as earlier than a change with a lower `seq` from the
  same device, even on another note or when it has no effect on an old or deleted note. A change may also set
  `after` to `{ device, seq }` to name a change it was built on; when that named change is among the ones we
  stored, this change counts as at least 1 ms later than it. Apply both constraints together, taking the
  smallest times at or above each change's corrected, clamped time that satisfy every `seq` and `after` link.
  Valid uploads never form a cycle.

## 3. Which change wins

- Changes count in the order of their effective times. At equal times the name of the device decides: the
  greater one, compared with `<`, is later. On one device the higher `seq` is later.
- After effective times are settled, a change with `kind: 'undo'` cancels a stored `edit` or `delete` from the
  same device on the same note whose `seq` equals `targetSeq`, provided `targetSeq < seq` and the `undo`'s
  effective time is strictly less than the target's effective time plus 30 days (30 * 24 * 60 * 60 * 1000 ms).
  Cancelled changes are skipped during merging. An `undo` is neither an edit nor a delete and never cancels
  another `undo`. Both `undo` and cancelled changes still count as known in section 1 and still take part in
  settling times in section 2.
- Each field is merged on its own: the latest change that sets it wins. A change leaves alone what it does not
  set. An empty text and `false` are values like any other.
- Notes are merged together one effective timestamp at a time, from earliest to latest: first, any deleted
  note that has reached 30 days in the trash is marked gone for good; next, every remaining edit and delete at
  that timestamp on notes that are not gone for good is applied (in the order above); finally, if more than 3
  live notes are pinned, only the 3 whose pin is latest (by the order above, using the change that set
  `pinned` to `true`) stay pinned, and the rest are unpinned. A note unpinned by this limit stays unpinned
  until a later change sets `pinned` to `true` again.
- A deleted note does not count toward the 3-pin limit while it is deleted. If it was still pinned when it was
  deleted, restoring it keeps that pin with its original pin time (subject to the 3-pin trim at the restore
  timestamp).
- A note exists from its first change on, including if every edit and delete on it was undone. What nobody set
  is empty: `''`, `false` or no tags.
- The same changes with the same times give the same notes, whatever order they arrive in.

## 4. Deletes

- A deleted note comes back when an edit is later than its last delete, unless it is already gone for good.
  The Restore button in the app sends an edit that sets nothing.
- The note then looks as if it had never been deleted (except that any pin already cleared before the delete
  stays cleared, and the 3-pin limit applies when it returns). That includes edits that were made before the
  delete but arrived after it.
- When an edit and a delete from two devices have the same time, the edit wins, whatever the devices are
  called. More precisely, at a single effective timestamp where both edits and deletes occur, the note is
  live if at least one device's highest-`seq` change on it at that timestamp is an edit; otherwise it is
  deleted. It is easier to delete a note again than to write it again.
- If a note stays deleted for 30 days (30 * 24 * 60 * 60 * 1000 ms) with no edit in between, it is gone for
  good: no edit at or after the 30-day mark brings it back.
- Another delete while the note is already deleted does not restart the 30 days. An edit that brings the note
  back before the 30 days are up clears the timer, so a later delete starts a fresh 30 days (also when the
  same device restores and then deletes at the same time).

## 5. Tags

- Tags stand in the order in which they were added. Tags from one change keep the order of its list.
- Adding a tag that the note has changes nothing. A tag that was removed and added again goes to the end.
- A change first removes tags and then adds tags.
- `Work` and `work` are the same tag. A tag is shown with one spelling across all notes: the spelling from the
  latest change (by the order in section 3) that actually added it to a note.
- A note can have at most 5 tags. While applying a change's added tags in order, any new tag beyond the fifth
  is ignored; a tag already on the note takes no new slot.

## 6. Downloads

- `pull(since)` returns the notes with a revision above `since`, the lowest first. `revision` in the answer is
  the highest revision of all notes, and the device sends it as `since` the next time.
- A deleted note is sent as `{ id, revision, deleted: true }` and nothing else.
- When an upload changes what `pull` returns for a note, the note gets a new revision above all others.
  Otherwise it keeps its revision, so that devices do not download it for nothing.

## 7. Saved files

- The service restarts every night. It writes the result of `save()` to a file as JSON and passes the parsed
  file to `createSync`. A restart makes no difference to anything in this document.
- `src/backup.ts` reads the same files. It lists the notes that are not deleted, as `pull` would return them.
- What callers pass in or get back belongs to them. They may change these objects later without changing our
  notes, and we do not change them either.

The files that we have so far look like this. They must still load, also in the backup:

```json
{
  "revision": 12,
  "devices": { "phone": 7 },
  "notes": [
    {
      "id": "n1", "revision": 12, "deleted": false, "title": "Trip", "body": "", "pinned": false,
      "tags": ["travel"], "updatedAt": 1767225600000
    }
  ]
}
```

- All notes from such a file start together as the initial state before any later changes run. For each note,
  only changes that count as strictly later than its `updatedAt` (after section 2) have an effect on it.
- For a deleted note in such a file, its fields are ignored and the 30 days in section 4 count from its
  `updatedAt`.
- If a live note in such a file has one tag in two spellings, only the first one stays; if it still has more
  than 5 tags, only the first 5 stay. Its `updatedAt` counts as when those surviving tags (and its pin, if
  `pinned` is `true`) were added. At the same time any change counts as later, and between two notes from an
  old file the greater `id`, compared with `<`, is later.
- If more than 3 live notes in such a file are pinned, the oldest ones are unpinned right away (without
  changing their revisions) before any change runs.
- `devices` holds the highest `seq` of each device. Every change up to that number counts as one that we
  already have. Because `devices` holds no times, only stored changes can push a later change forward in
  section 2.
