import { text, tool, type ToolsProviderController } from "@lmstudio/sdk";
import { z } from "zod";

// Buttplug TypeScript - Connection Example
//
// This example demonstrates how to connect to a Buttplug server
// (like Intiface Central) and handle connection errors.
//
// Prerequisites:
// 1. Install Intiface Central: https://intiface.com/central
// 2. Start the server in Intiface Central
// 3. Run: npx ts-node --esm connection-example.ts

import {
  ButtplugClient,
  OutputType,
  InputType,
  ButtplugNodeWebsocketClientConnector,
  ButtplugClientConnectorException,
  ButtplugError,
  ButtplugInitError,
  ButtplugClientDevice,
  DeviceOutput,
} from 'buttplug';
import { PriorityQueue } from '@datastructures-js/priority-queue';

import { getDeviceDescription, setDeviceDescription } from './descriptions';
import {
  type PatternEntry,
  getPattern,
  listStoredPatterns,
  patternSpan,
  savePattern,
  deletePattern as deleteStoredPattern,
} from './patterns';

// The client that is currently active.
let buttplugClient: ButtplugClient | null = null;

// The device that is currently active. `null` means "no usable device right now"
// (either none was ever found, or the previous one disconnected and discovery
// has not found a replacement yet). Both the worker and the tools read this.
let currentDevice: ButtplugClientDevice | null = null;

// Schedule mode: while true, vibrate calls are collected into scheduleQueue
// instead of being executed; executeSchedule transfers them to the execution
// queue (re-basing all delays to that moment) and turns this back off.
let scheduleMode = false;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const DISCOVERY_POLL_MS = 1000;

// Returns the first connected vibration capable device, or null if none.
function pickDevice(client: ButtplugClient): ButtplugClientDevice | null {
  let chosen: ButtplugClientDevice | null = null;
  client.devices.forEach((d) => {
    if (chosen === null && d.hasOutput(OutputType.Vibrate)) {
      chosen = d;
    }
  });
  return chosen; // null until a vibration-capable device is connected
}

// True while `dev` is still one of the client's connected devices.
function deviceStillConnected(client: ButtplugClient, dev: ButtplugClientDevice): boolean {
  let found = false;
  client.devices.forEach((d) => { if (d === dev) found = true; });
  return found;
}

// All connected devices whose name or display name exactly matches `query`.
function findDevicesByQuery(client: ButtplugClient, query: string): ButtplugClientDevice[] {
  const matches: ButtplugClientDevice[] = [];
  client.devices.forEach((d) => {
    if (d.name === query || d.displayName === query) matches.push(d);
  });
  return matches;
}

// The first connected vibration-capable device matching `query`, or null.
function findVibrateDevice(client: ButtplugClient, query: string): ButtplugClientDevice | null {
  const matches = findDevicesByQuery(client, query);
  for (const m of matches) {
    if (m.hasOutput(OutputType.Vibrate)) return m;
  }
  return null;
}

// Vibration-capable features of `dev`, in feature order. Positions are 1-based
// into this list when a request targets a specific motor; mode 0 = all features.
// `any` on purpose: we don't import the feature class type here; the only
// member we ever call on it is runOutput(cmd).
function getVibeFeatures(dev: ButtplugClientDevice): any[] {
  const feats: any[] = [];
  dev.features.forEach((f) => { if (f.hasOutput(OutputType.Vibrate)) feats.push(f); });
  return feats;
}

// Resolves once at least one vibration-capable device is connected.
async function waitForDevice(client: ButtplugClient): Promise<ButtplugClientDevice> {
  for (;;) {
    const dev = pickDevice(client);
    if (dev) return dev;
    console.log('No devices found. Waiting...');
    await delay(DISCOVERY_POLL_MS);
  }
}

// Resolves when `dev` disconnects.
async function waitForDisconnect(
  client: ButtplugClient,
  dev: ButtplugClientDevice,
): Promise<void> {
  for (;;) {
    if (!deviceStillConnected(client, dev)) return;
    await delay(DISCOVERY_POLL_MS);
  }
}

interface VibrateRequest {
  strength: number;
  duration: number;
  time: number;
  mode: number;
  device?: string | null; // requested device name/display name; undefined/null = active device
}

// A vibrate call made while schedule mode is active. It is not a queue entry
// yet: `delay` and `reps` are still the raw parameters, because delays only
// become concrete (absolute) times when executeSchedule runs - at which point
// they are all re-based to *that* moment. The shape is shared with the pattern
// library (patterns.ts): a stored pattern is exactly a list of these, which is
// what keeps stored patterns movable until executeSchedule.
type ScheduledVibration = PatternEntry;

const queue = new PriorityQueue<VibrateRequest>((a, b) => a.time - b.time);

//pending stop timers, keyed with deviceIndex:mode
const pendingStops = new Map<string, NodeJS.Timeout>();

//stop timer of the worker thread, waiting for start of newest dequeued command
let clearFlag = false
let startWaitInterrupt: (() => void) | null = null;

// Like delay(), but resolves with true as soon as interruptStartWait() is
// called (by clearAll), or after `ms` with false otherwise.
function interruptibleDelay(ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      startWaitInterrupt = null;
      resolve(false);
    }, ms);
    startWaitInterrupt = () => {
      clearTimeout(timer);
      startWaitInterrupt = null;
      resolve(true);
    };
  });
}

// Wakes the worker's pending start-time sleep early, if there is one.
function interruptStartWait(): boolean {
  if (startWaitInterrupt) {
    const fn = startWaitInterrupt;
    startWaitInterrupt = null;
    fn();
    return true;
  }
  return false;
}


// Pending vibrate calls while schedule mode is active. Order here does not
// affect execution (the main queue orders by time), only log/summary order.
const scheduleQueue: ScheduledVibration[] = [];

async function startWorker(client: ButtplugClient): Promise<void> {
  while (true) {
    if (queue.isEmpty()) { //is a priority queue, use isEmpty()
      await delay(20); // Non-blocking sleep when empty
      continue;
    }

    console.log(queue.toArray());

    // Remove long expired items from the head of the priority queue
    while (!queue.isEmpty() && ((queue.front()?.time)??0) + 10000 <= Date.now()) {
      console.log('removing expired item');
      queue.dequeue();
    }

    const request = queue.dequeue();
    if (!request) continue;


    // Wait for the scheduled start time if necessary
    const now = Date.now();
    if (request.time > now) {
      await interruptibleDelay(request.time - now);
      if(clearFlag === true) {
        console.log('dropping request');
        clearFlag = false;
        continue;
      }

    }

    // Resolve the target device against what is connected *right now*. A
    // per-request device name wins; without one we fall back to the currently
    // active device. If the requested device is unavailable, drop the request.
    let dev: ButtplugClientDevice | null = null;
    if (request.device) {
      dev = findVibrateDevice(client, request.device);
      if (!dev) {
        console.log(`Dropping request: requested device "${request.device}" is not available right now.`);
        continue;
      }
    } else {
      // Snapshot: the active device may have disconnected while we were waiting.
      dev = currentDevice;
      if (!dev) {
        console.log('Dropping request: no device connected at execution time.');
        continue;
      }
    }

    // Resolve a targeted mode against this device's vibrate features.
    let feat: any = null;
    const feats = getVibeFeatures(dev);
    if (request.mode > 0) {
      feat = feats[request.mode - 1];
      if (!feat) {
        console.log(`Dropping request: mode ${request.mode} unavailable (${feats.length} vibrate feature(s) on "${dev.name}").`);
        continue;
      }
    }

    //cancel any pending stop requests for this target
    const stopKey = `${dev.index}:${request.mode}`;
    const pendingStop = pendingStops.get(stopKey);
    if (pendingStop) {
      clearTimeout(pendingStop);
      pendingStops.delete(stopKey);
    }

    //start vibration and queue up a stop request with delay.
    try {
      const cmd = DeviceOutput.Vibrate.percent(request.strength / 100);
      // Workaround for missing per-feature stop command.
      const stopCmd = DeviceOutput.Vibrate.percent(0);
      console.log(`Processing: strength ${request.strength}, duration ${request.duration}, mode ${request.mode === 0 ? 'all' : request.mode}, device "${dev.name}"`);
      if (feat === null) {
        // Default path, unchanged: device-level runOutput fans out to every vibrate feature, stop stops all.
        await dev.runOutput(cmd);
        pendingStops.set(stopKey, setTimeout(() => {
          pendingStops.delete(stopKey);
          dev.stop();
        }, request.duration * 1000));
      } else {
        // Targeted mode: drive only the selected motor
        await feat.runOutput(cmd);
        pendingStops.set(stopKey, setTimeout(() => {
          pendingStops.delete(stopKey);
          void feat.runOutput(stopCmd);
        }, request.duration * 1000));
      }
    } catch (e) {
      // The device went away mid-command. Swallow the error so the worker keeps
      // running; main()'s discovery loop will re-attach a new device on its own.
      if (e instanceof ButtplugError) {
        console.error(`Buttplug error while vibrating (${e.message}). Dropping request.`);
      } else {
        console.error('Unexpected worker error:', e);
      }
    }
  }
}


async function main(): Promise<void> {
  // Create a client with your application's name.
  // This name will be shown in Intiface Central.
  const client = new ButtplugClient('LMStudio Intiface');
  buttplugClient = client; //share

  try {
    // Create a connector to the server. Default port for Intiface Central is 12345.
    const connector = new ButtplugNodeWebsocketClientConnector(
      'ws://127.0.0.1:12345'
    );

    console.log('Connecting to Intiface Central...');
    await client.connect(connector);

    // We're connected!
    console.log('Connected! Check Intiface Central for the client name.');

    // Log connect/disconnect events as they happen (subscribed once only).
    client.on('deviceready', (d: ButtplugClientDevice) => {
      console.log(`Device ready: ${d.name}`);
    });
    client.on('devicedisconnected', (d: ButtplugClientDevice) => {
      console.log(`Device disconnected: ${d.name}`);
    });

    // Start worker in background. It never throws; it reads currentDevice and
    // resolves per-request device names against the live connection.
    startWorker(client).catch((err) => console.error("Worker error:", err));

    // Device discovery loop: whenever the active device goes away, wait for a
    // usable one again and continue with that one.
    while (true) {
      const dev = await waitForDevice(client);
      currentDevice = dev;
      console.log(`\nUsing device: ${dev.name}`);
      console.log(`Attached ${dev.name}: ${getVibeFeatures(dev).length} vibrate feature(s).`);

      // Block until this device disconnects.
      await waitForDisconnect(client, dev);

      if (currentDevice === dev) {
        currentDevice = null; // worker will drop pending requests meanwhile
      }
      console.log(`\nDevice ${dev.name} is no longer available. Restarting device discovery...`);
    }
  } catch (e) {
    if (e instanceof ButtplugClientConnectorException) {
      // Connection failed - server not running, wrong address, network issues, etc.
      console.log(`Can't connect to server: ${e.message}`);
      console.log(
        'Make sure Intiface Central is running and the server is started.'
      );
    } else if (e instanceof ButtplugInitError) {
      // Client/server version mismatch - need to upgrade one or the other
      console.log(`Handshake failed: ${e.message}`);
      console.log('Client and server versions may be incompatible.');
    } else if (e instanceof ButtplugError) {
      // Other Buttplug-specific errors
      console.log(`Buttplug error: ${e.message}`);
    } else {
      throw e;
    }
  }

  //await waitForEnter('Press Enter to exit...');
}

//main()must be called on load
main().catch(console.error);

// Safety net: a stray rejected promise (for example from inside the buttplug
// client) should log and not crash the LMStudio tool host process.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});

export async function toolsProvider(ctl: ToolsProviderController) {
  const runVibeTool = tool({
    name: "vibrate",
    description: text`
      Run a vibrating sex toy with the specified strength in percent, duration in seconds and optionally repetitions and delay in seconds.
      If "reps" are used, each pulse is of "duration" repeated "reps" times with 0.1 seconds gap.
      The optional "device" argument targets a specific connected device by its exact name or display name (see getConnectedDevices); without it, the currently active device is used. A request naming a device that is not available when it comes up for processing is dropped with a log message.
      The optional motorSelection argument can select a motor for devices with several motors. 0 is default and selects all.
      If schedule mode is active (entered via enterScheduleMode), calls are always accepted and collected into a pending schedule instead of being executed; their delays will then be counted from the moment executeSchedule is called, so use cumulative delay offsets when composing a sequence (e.g. the second request's delay must exceed the first request's total runtime). The tool returns "scheduled" in that case.
      A call to this goes into an execution queue otherwise. You can query the state of both queues with the getCurrentQueue tool. Keep in mind the timer for the delay starts the moment the tool call is performed. To control when the physical effect happens it is usually easiest to use no delay and place the tool call in the answer at the appropriate place.
      Outside schedule mode, requests without a device name are rejected with an explanatory message instead of being queued if no device is connected; requests with a device name are still queued and resolved (or dropped) at processing time.
    `,
    parameters: {
      strength: z.number().int().min(1).max(100),
      duration: z.number().positive().min(0.1).max(60),
      reps: z.number().int().min(1).max(20).default(1),
      delay: z.number().gte(0).min(0).max(6000).default(0),
      motorSelection: z.number().int().min(0).max(8).default(0),
      device: z.string().optional(),
    },
    implementation: async ({ strength, duration, reps, delay, motorSelection, device }) => {
      const target = (device ?? '').trim() || null;

      // Schedule mode: collect the call as-is. Delays only become concrete when
      // executeSchedule runs (re-based to that moment), so no device is needed
      // right now - availability is handled at processing time like any other
      // request.
      if (scheduleMode) {
        const scheduled: ScheduledVibration = { strength, duration, delay, reps, mode: motorSelection, device: target };
        scheduleQueue.push(scheduled);
        console.log(`Scheduled: strength ${strength}, duration ${duration}, delay ${delay}s, reps ${reps}${target ? `, device "${target}"` : ''} (${scheduleQueue.length} pending)`);
        return 'scheduled';
      }

      // Inform the caller instead of throwing when no device is available.
      // Untargeted requests can only run on the active device, so reject them up
      // front; targeted ones are queued and resolved against live devices at
      // processing time (dropped there if unavailable).
      if (!target && !currentDevice) {
        return (
          'No buttplug device is currently connected, so this vibration was not queued. ' +
          'Check getCurrentQueue for device status and retry once a device is back.'
        );
      }

      let lastEndTime = Date.now() + delay * 1000;

      for (let i = 0; i < reps; i++) {
        const request: VibrateRequest = {
          strength,
          duration,
          time: lastEndTime,
          mode: motorSelection,
          device: target
        };
        console.log(`Queued: strength ${request.strength}, duration ${request.duration}, time ${request.time}${target ? `, device "${target}"` : ''}`);
        queue.enqueue(request); // Use enqueue instead of push
        lastEndTime += 1000 * duration + 100; // Schedule next at end of this run + 100ms gap
      };

      return "queued";
    },

  });

  const enterScheduleModeTool = tool({
    name: "enterScheduleMode",
    description: text`
      Enter schedule mode. While it is active, vibrate calls are not executed - they are collected into a pending schedule instead, with their delay values interpreted as offsets from the moment executeSchedule is called (so use cumulative delays when planning a sequence). Call executeSchedule to run everything that was scheduled and leave schedule mode again. Calling this while already in schedule mode keeps the entries collected so far.
    `,
    parameters: {},
    implementation: async () => {
      const wasActive = scheduleMode;
      scheduleMode = true;
      return wasActive
        ? `Already in schedule mode with ${scheduleQueue.length} pending request(s). Call executeSchedule to run them.`
        : 'Schedule mode enabled. vibrate calls will now be collected into the pending schedule instead of being executed, until you call executeSchedule.';
    },
  });

  const executeScheduleTool = tool({
    name: "executeSchedule",
    description: text`
      Exit schedule mode and transfer everything that was scheduled into the execution queue. All delays of the transferred requests are counted from this moment, not from when the vibrate calls were made. If nothing is pending, nothing happens.
    `,
    parameters: {},
    implementation: async () => {
      // Leave schedule mode first so any further vibrate calls go straight to
      // the execution queue instead of the (now draining) schedule queue.
      scheduleMode = false;

      if (scheduleQueue.length === 0) {
        return 'No scheduled vibrations pending. Schedule mode is off.';
      }

      const now = Date.now(); // all transferred delays are counted from this moment
      const items = scheduleQueue.splice(0); // take everything, clear the schedule queue
      let totalReps = 0;

      for (const item of items) {
        let t = now + item.delay * 1000;
        for (let i = 0; i < item.reps; i++) {
          const request: VibrateRequest = {
            strength: item.strength,
            duration: item.duration,
            time: t,
            mode: item.mode,
            device: item.device,
          };
          console.log(`Schedule -> queue: strength ${request.strength}, duration ${request.duration}, time ${request.time}${item.device ? `, device "${item.device}"` : ''}`);
          queue.enqueue(request);
          totalReps++;
          t += 1000 * item.duration + 100; // next rep at end of this run + 100ms gap
        }
      }

      return `Schedule executed: ${items.length} request(s) / ${totalReps} vibration(s) moved to the execution queue with delays counted from now. Schedule mode is off.`;
    },
  });

  const getCurrentQueueTool = tool({
    name: "getCurrentQueue",
    description: text`Returns the current state of the vibration system: whether schedule mode is active and what is pending in the schedule queue, the execution queue, device status and the current time.`,
    parameters: {},
    implementation: async () => {
      return {
        scheduleMode,
        scheduleQueue, // pending vibrate calls awaiting executeSchedule; delays are offsets from that call
        deviceConnected: !!currentDevice,
        deviceName: currentDevice ? currentDevice.name : null,
        queue: queue.toArray(),
        now: Date.now(),
      };
    },
  });

  interface DeviceInfo {
   name: string;
   displayName?: string;
   supportsVibration: boolean;
   isActive: boolean; // true for the device used by vibrate when no "device" argument is given
   numberOfMotors: number; //some devices have multiple vibrating features
   description?: string; // persistent note stored via setDescription, if any
 }

const getConnectedDevicesTool = tool({
  name: "getConnectedDevices",
  description: text`Returns information about all devices currently connected. Each device's name and whether it supports vibration output, plus which device vibrations are currently being sent to when no specific device is requested.`,
  parameters: {},
  implementation: async () => {
    if (!buttplugClient) {
      return { deviceCount: 0, devices: [] as DeviceInfo[] };
    }
    const devices: DeviceInfo[] = [];
    buttplugClient.devices.forEach((d) => {
      const info: DeviceInfo = {
        name: d.name,
        supportsVibration: d.hasOutput(OutputType.Vibrate),
        isActive: d === currentDevice,
        numberOfMotors: getVibeFeatures(d).length,
      };
      // Surface the persisted note (if any) so device info and its annotation come
      // from a single call. Look up by name first, then display name.
      const stored = getDeviceDescription(d.name) ?? (d.displayName ? getDeviceDescription(d.displayName) : undefined);
      if (stored !== undefined) {
        info.description = stored;
      }
      if (d.displayName) {
        info.displayName = d.displayName;
      }
      devices.push(info);
    });
    return { deviceCount: devices.length, devices};
  },
}); 

const clearAllTool = tool({
    name: "clearAll",
    description: text`Clears all vibration state at once: removes every pending request from the execution queue, discards everything collected in schedule mode (the schedule mode flag itself is left unchanged), cancels all pending stop timers and sends a full stop to every connected device so nothing keeps vibrating. Returns counts of what was cleared.`,
    parameters: {},
    implementation: async () => {
      // 1) Empty the execution queue.
      let clearedExecution =  queue.size();
      queue.clear()
      
      //2) interrupt the waiting worker thread if it's currently waitinf for a request to start.
      clearFlag=true;
      interruptStartWait();

      // 3) Discard everything collected in schedule mode. The flag itself is left as-is so further vibrate calls keep behaving the same way.
      const clearedScheduled = scheduleQueue.splice(0).length;

      // 4) Cancel every pending stop timer, then send a full stop to all connected devices (this also kills any vibration currently running, including per-feature ones from targeted modes).
      let cancelledStops = 0;
      for (const timer of pendingStops.values()) {
        clearTimeout(timer);
        cancelledStops++;
      }
      pendingStops.clear();

      let stoppedDevices = 0;
      if (buttplugClient) {
        const stopPromises: Promise<void>[] = [];
        buttplugClient.devices.forEach((d) => {
          stopPromises.push(d.stop());
        });
        const results = await Promise.allSettled(stopPromises);
        stoppedDevices = results.filter((r) => r.status === 'fulfilled').length;
      }

      console.log(`clearAll: cleared ${clearedExecution} queued requests, ${clearedScheduled} scheduled requests, ${cancelledStops} pending stop timers, interrupted active request; stopped ${stoppedDevices} device(s).`);

      return {
        clearedExecutionRequests: clearedExecution,
        clearedScheduledRequests: clearedScheduled,
        cancelledPendingStops: cancelledStops,
        devicesStopped: stoppedDevices,
        scheduleModeStillActive: scheduleMode,
      };
    },
  });

  const setDescriptionTool = tool({
    name: "setDescription",
    description: text`
      Store a free-text description for a device, keyed by its exact name or display name as returned by getConnectedDevices. The device does not need to be connected; the value is persisted to disk and survives sessions and plugin restarts. Use it to annotate devices with notes worth remembering between conversations (e.g. what they feel like, where they are worn, special handling). Setting an empty string clears any stored description for that name.
    `,
    parameters: {
      deviceName: z.string().min(1),
      description: z.string(),
    },
    implementation: async ({ deviceName, description }) => {
      const key = deviceName.trim();
      try {
        setDeviceDescription(key, description);
      } catch (e) {
        console.error(`setDescription failed for "${key}":`, e);
        return `The description was NOT saved because persisting to disk failed: ${String(e)}`;
      }

      if (description === '') {
        console.log(`setDescription: cleared note for "${key}"`);
        return `Cleared any stored description for device "${key}".`;
      }

      console.log(`setDescription: stored note for "${key}" (${description.length} chars)`);
      const connected = buttplugClient ? findDevicesByQuery(buttplugClient, key).length > 0 : false;
      return `Stored the description for device "${key}"${connected ? ' (currently connected)' : ''}. It persists across sessions and plugin restarts.`;
    },
  });

  const getDescriptionTool = tool({
    name: "getDescription",
    description: text`
      Retrieve the free-text description stored for a device by its exact name or display name (see getConnectedDevices). Returns the persisted value set via setDescription, or reports that no description is stored. The device does not need to be connected; descriptions persist across sessions and plugin restarts.
    `,
    parameters: {
      deviceName: z.string().min(1),
    },
    implementation: async ({ deviceName }) => {
      const key = deviceName.trim();
      const stored = getDeviceDescription(key);
      if (stored === undefined) {
        return `No description is stored for device "${key}". Use setDescription to add one.`;
      }
      return stored;
    },
  });

  const savePatternTool = tool({
    name: "savePattern",
    description: text`
      Save a pre-planned vibration pattern under a name in the persistent pattern library. Each entry has the same fields as vibrate (strength, duration, reps, motorSelection, optional device) plus a relative "delay" in seconds counted from the moment the pattern is started; use cumulative delays for later entries. Entries are stored with relative offsets, not absolute times, so the pattern can later be inserted into a schedule at any start time via insertPattern. Saving a name that already exists replaces it. No schedule mode is needed. Returns the entry count and the pattern's total span in seconds.
    `,
    parameters: {
      name: z.string().min(1),
      entries: z.array(
        z.object({
          strength: z.number().int().min(1).max(100),
          duration: z.number().positive().min(0.1).max(60),
          delay: z.number().gte(0).min(0).max(6000).default(0),
          reps: z.number().int().min(1).max(20).default(1),
          motorSelection: z.number().int().min(0).max(8).default(0),
          device: z.string().optional(),
        })
      ).min(1),
    },
    implementation: async ({ name, entries }) => {
      const key = name.trim();
      const stored: PatternEntry[] = entries.map((e) => {
        const dev = (e.device ?? '').trim();
        return {
          strength: e.strength,
          duration: e.duration,
          delay: e.delay,
          reps: e.reps,
          mode: e.motorSelection,
          device: dev !== '' ? dev : null,
        };
      });

      let replaced = false;
      try {
        replaced = savePattern(key, stored);
      } catch (e) {
        console.error(`savePattern failed for "${key}":`, e);
        return `The pattern was NOT saved because persisting to disk failed: ${String(e)}`;
      }

      console.log(`savePattern: stored "${key}" (${stored.length} entries, span ${patternSpan(stored)}s)`);
      return (
        `Saved pattern "${key}": ${stored.length} entr${stored.length === 1 ? 'y' : 'ies'}, total span ${patternSpan(stored)}s.` +
        (replaced ? ' Replaced an existing pattern with the same name.' : '') +
        ' It persists across sessions. Insert it with insertPattern.'
      );
    },
  });

  const insertScheduleIntoLibraryTool = tool({
    name: "insertScheduleIntoLibrary",
    description: text`
      Store the current pending schedule as a named pattern in the persistent pattern library. Requires schedule mode (call enterScheduleMode first, then queue the vibrations to store with vibrate). Takes the current schedule queue: the entries are stored under the given name and the queue is emptied afterwards (schedule mode itself stays active). If saving to disk fails, the queue is restored and nothing is lost. Returns the stored entry count and the pattern's total span in seconds.
    `,
    parameters: {
      name: z.string().min(1),
    },
    implementation: async ({ name }) => {
      const key = name.trim();

      if (!scheduleMode) {
        return (
          'insertScheduleIntoLibrary requires schedule mode. Call enterScheduleMode first, '
          + 'queue the vibrations you want to store with vibrate, then call this tool.'
        );
      }
      if (scheduleQueue.length === 0) {
        return 'The schedule queue is empty - there is nothing to store as a pattern.';
      }

      const snapshot = scheduleQueue.splice(0); // take-and-empty; restored if the write fails
      let replaced = false;
      try {
        replaced = savePattern(key, snapshot);
      } catch (e) {
        scheduleQueue.push(...snapshot);
        console.error(`insertScheduleIntoLibrary failed for "${key}":`, e);
        return `The pattern was NOT saved because persisting to disk failed (the schedule was restored): ${String(e)}`;
      }

      console.log(`insertScheduleIntoLibrary: stored "${key}" (${snapshot.length} entries, span ${patternSpan(snapshot)}s)`);
      return (
        `Saved the current schedule as pattern "${key}": ${snapshot.length} entr${snapshot.length === 1 ? 'y' : 'ies'}, total span ${patternSpan(snapshot)}s.` +
        (replaced ? ' Replaced an existing pattern with the same name.' : '') +
        ' The schedule queue is now empty; schedule mode is still active. Insert the pattern with insertPattern.'
      );
    },
  });

  const insertPatternTool = tool({
    name: "insertPattern",
    description: text`
      Insert a stored pattern (see listPatterns) into the current pending schedule, shifted so that its first entry starts "startDelay" seconds after the moment executeSchedule is called. All of the pattern's internal relative offsets are preserved. Requires schedule mode; call enterScheduleMode first if it is not active. Per-entry device and motor targeting is resolved (or dropped) at execution time exactly like vibrate calls. Returns the inserted entry count and the pattern's span in seconds so you can place further entries after it.
    `,
    parameters: {
      name: z.string().min(1),
      startDelay: z.number().gte(0).min(0).max(6000).default(0),
    },
    implementation: async ({ name, startDelay }) => {
      const key = name.trim();

      if (!scheduleMode) {
        return (
          'insertPattern requires schedule mode. Call enterScheduleMode first, insert your '
          + 'patterns with this tool, then call executeSchedule to run them.'
        );
      }
      const stored = getPattern(key);
      if (!stored) {
        return `No pattern named "${key}" is stored in the library. Check listPatterns for available names.`;
      }

      for (const e of stored) {
        scheduleQueue.push({ ...e, delay: e.delay + startDelay });
      }
      console.log(`insertPattern: inserted "${key}" (${stored.length} entries, startDelay ${startDelay}s, span ${patternSpan(stored)}s; queue now ${scheduleQueue.length})`);
      return (
        `Inserted pattern "${key}" into the schedule: ${stored.length} entr${stored.length === 1 ? 'y' : 'ies'} ` +
        `starting ${startDelay}s after executeSchedule, span ${patternSpan(stored)}s. ` +
        `The schedule queue now holds ${scheduleQueue.length} entr${scheduleQueue.length === 1 ? 'y' : 'ies'}; call executeSchedule to run everything.`
      );
    },
  });

  const listPatternsTool = tool({
    name: "listPatterns",
    description: text`
      List the patterns stored in the persistent pattern library: each pattern's name, number of entries and total span in seconds. Patterns are created with savePattern or insertScheduleIntoLibrary, inserted into a schedule with insertPattern, and removed with deletePattern. The library persists across sessions.
    `,
    parameters: {},
    implementation: async () => {
      const patterns = listStoredPatterns().map((p) => ({
        name: p.name,
        entryCount: p.entries.length,
        spanSeconds: patternSpan(p.entries),
      }));
      return { patternCount: patterns.length, patterns };
    },
  });

  const deletePatternTool = tool({
    name: "deletePattern",
    description: text`
      Delete a pattern from the persistent pattern library by exact name (see listPatterns). Deletion is permanent, but does not affect schedules that were already inserted from the pattern.
    `,
    parameters: {
      name: z.string().min(1),
    },
    implementation: async ({ name }) => {
      const key = name.trim();
      let deleted = false;
      try {
        deleted = deleteStoredPattern(key);
      } catch (e) {
        console.error(`deletePattern failed for "${key}":`, e);
        return `The pattern was NOT deleted because persisting the change failed: ${String(e)}`;
      }
      if (!deleted) {
        return `No pattern named "${key}" is stored in the library. Check listPatterns for available names.`;
      }
      console.log(`deletePattern: deleted "${key}"`);
      return `Deleted pattern "${key}" from the library.`;
    },
  });

  return [runVibeTool, enterScheduleModeTool, executeScheduleTool, getCurrentQueueTool, getConnectedDevicesTool, clearAllTool, setDescriptionTool, getDescriptionTool, savePatternTool, insertScheduleIntoLibraryTool, insertPatternTool, listPatternsTool, deletePatternTool];
}

