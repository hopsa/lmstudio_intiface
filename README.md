# `lmstudio/intiface`

Give LLM tools to call intiface server

## Tools

- **vibrate** / **enterScheduleMode** / **executeSchedule** / **getCurrentQueue** / **clearAll** — vibration control and scheduling (strength, duration, reps, delay, per-motor selection, targeted by device name).
- **getConnectedDevices** — lists connected devices: name, display name, vibration support, active device, motor count, and any stored description.
- **setDescription** / **getDescription** — store and retrieve a free-text note per device, keyed by the exact device name or display name (the device does not need to be connected). Notes are persisted to `~/.lmstudio/intiface/device-descriptions.json` (atomic writes) and survive sessions and plugin restarts; setting an empty string clears a note. Stored notes also appear inline in **getConnectedDevices** output.
- **savePattern** — store a named pattern as a list of vibration entries (vibrate fields plus a relative `delay`). No schedule mode needed. Replaces an existing name.
- **insertScheduleIntoLibrary** — require schedule mode; stores the current pending schedule under a name and empties the queue (restored if the disk write fails).
- **insertPattern** — require schedule mode; inserts a stored pattern into the pending schedule, shifting all of its relative offsets by `startDelay`. Stored patterns keep relative offsets until `executeSchedule` re-bases them, so they remain movable.
- **listPatterns** / **deletePattern** — inspect (name, entry count, span in seconds) and remove stored patterns.

The pattern library is persisted to `~/.lmstudio/intiface/pattern-library.json` and survives sessions and plugin restarts.
