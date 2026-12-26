# `lmstudio/intiface`

Give LLM tools to call intiface server

## Tools

- **vibrate** / **enterScheduleMode** / **executeSchedule** / **getCurrentQueue** / **clearAll** — vibration control and scheduling (strength, duration, reps, delay, per-motor selection, targeted by device name).
- **getConnectedDevices** — lists connected devices: name, display name, vibration support, active device, motor count, and any stored description.
- **setDescription** / **getDescription** — store and retrieve a free-text note per device, keyed by the exact device name or display name (the device does not need to be connected). Notes are persisted to `~/.lmstudio/intiface/device-descriptions.json` (atomic writes) and survive sessions and plugin restarts; setting an empty string clears a note. Stored notes also appear inline in **getConnectedDevices** output.
