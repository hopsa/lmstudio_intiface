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

// The client that is currently active.
let buttplugClient: ButtplugClient |null = null;

// The device that is currently active. `null` means "no usable device right now"
// (either none was ever found, or the previous one disconnected and discovery
// has not found a replacement yet). Both the worker and the tools read this.
let currentDevice: ButtplugClientDevice | null = null;

// Vibration-capable features of currentDevice, in feature order.
// `any` on purpose: we don't import the feature class type here; the only
// member we ever call on it is runOutput(cmd). Refreshed on every attach/detach.
let currentVibeFeatures: any[] = [];

// The device the user explicitly asked to use (matched by name or display name).
// `null` means automatic mode: attach the first vibration-capable device found.
// A selection persists across disconnects - if the selected device drops off we
// fall back to automatic for now and switch back automatically when it returns.
let selectedDeviceName: string | null = null;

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

// The user's selected device, or null when the selection is automatic or not
// currently satisfiable (e.g. the selected device disconnected in the meantime).
function resolveSelectedDevice(client: ButtplugClient): ButtplugClientDevice | null {
  if (!selectedDeviceName) return null;
  const matches = findDevicesByQuery(client, selectedDeviceName);
  for (const m of matches) {
    if (m.hasOutput(OutputType.Vibrate)) return m;
  }
  return null;
}

// Resolves once at least one usable device is available. Honors the user's explicit
// selection when it currently points at a connected vibration-capable device, and
// otherwise falls back to automatic picking so the system stays functional.
async function waitForDevice(client: ButtplugClient): Promise<ButtplugClientDevice> {
  for (;;) {
    const preferred = resolveSelectedDevice(client);
    if (preferred) return preferred;
    const dev = pickDevice(client);
    if (dev) return dev; // fallback while the selection is unsatisfiable
    console.log('No devices found. Waiting...');
    await delay(DISCOVERY_POLL_MS);
  }
}

// Resolves when `dev` disconnects, or when the user's selection now points at a
// different connected device and we should switch over to it right away.
async function waitUntilActiveDeviceShouldChange(
  client: ButtplugClient,
  dev: ButtplugClientDevice,
): Promise<'disconnected' | 'replaced'> {
  for (;;) {
    if (!deviceStillConnected(client, dev)) return 'disconnected';
    const preferred = resolveSelectedDevice(client);
    if (preferred && preferred !== dev) return 'replaced';
    await delay(DISCOVERY_POLL_MS);
  }
}

interface VibrateRequest {
  strength: number;
  duration: number;
  time: number;
  mode: number;
}

const queue = new PriorityQueue<VibrateRequest>((a, b) => a.time - b.time);

async function startWorker(): Promise<void> {
  while (true) {
    if (queue.isEmpty()) { //is a priority queue, use isEmpty()
      await delay(100); // Non-blocking sleep when empty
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
      await delay(request.time - now);
    }

    // Snapshot: the device may have disconnected while we were waiting.
    const dev = currentDevice;
    if (!dev) {
      console.log('Dropping request: no device connected at execution time.');
      continue;
    }

    // Resolve a targeted mode against the features attached with the device.
    // Positions are 1-based into currentVibeFeatures (feature order). null = all.
    let feat: any = null;
    if (request.mode > 0) {
      feat = currentVibeFeatures[request.mode - 1];
      if (!feat) {
        console.log(`Dropping request: mode ${request.mode} unavailable (${currentVibeFeatures.length} vibrate feature(s) attached).`);
        continue;
      }
    }
    

    try {
      const cmd = DeviceOutput.Vibrate.percent(request.strength / 100);
      console.log(`Processing: strength ${request.strength}, duration ${request.duration}, mode ${request.mode === 0 ? 'all' : request.mode}`);
      if (feat === null) {
        // Default path, unchanged: device-level runOutput fans out to every vibrate feature.
        await dev.runOutput(cmd);
      } else {
        // Targeted mode: drive only the selected motor
        await feat.runOutput(cmd);
      }
      await delay(1000 * request.duration);
      console.log('done');
      dev.stop();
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

    // Start worker in background. It never throws; it reads currentDevice.
    startWorker().catch((err) => console.error("Worker error:", err));

    // Device discovery loop: whenever the active device goes away, or a different
    // connected device is explicitly selected, we fall through here again, wait for
    // a usable device (preferring any explicit selection) and continue with that one.
    while (true) {
      const dev = await waitForDevice(client);
      currentDevice = dev;
      console.log(`\nUsing device: ${dev.name}` + (selectedDeviceName ? ' (explicitly selected)' : ''));
      currentVibeFeatures = [];
      dev.features.forEach((f) => {
        if (f.hasOutput(OutputType.Vibrate)) currentVibeFeatures.push(f);
      });
      console.log(`Attached ${dev.name}: ${currentVibeFeatures.length} vibrate feature(s).`);

      // Block until this device disconnects or a different connected one is selected.
      const reason = await waitUntilActiveDeviceShouldChange(client, dev);

      if (currentDevice === dev) {
        currentDevice = null; // worker will drop pending requests meanwhile
        currentVibeFeatures = [];
      }
      console.log(
        reason === 'disconnected'
          ? `\nDevice ${dev.name} is no longer available. Restarting device discovery...`
          : `\nSwitching away from ${dev.name}: a different device was selected.`
      );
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
      A call to this will go into a queue. You can query the state of the queue with the other getCurrentQueue tool.
      Keep in mind the timer for the delay starts the moment the tool call is performed.
      To control when the physical effect happens it is usually easiest to use no delay and place the tool call in the answer at the appropriate place.
      If no device is connected, the request is rejected with an explanatory message instead of being queued.
    `,
    parameters: {
      strength: z.number().int().min(1).max(100),
      duration: z.number().positive().min(0.1).max(60),
      reps: z.number().int().min(1).max(20).default(1),
      delay: z.number().gte(0).min(0).max(60).default(0),
      mode: z.number().int().min(0).max(8).default(0),
    },
    implementation: async ({ strength, duration, reps, delay, mode}) => {
      // Inform the caller instead of throwing when no device is available.
      if (!currentDevice) {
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
          mode: mode
        };
        console.log(`Queued: strength ${request.strength}, duration ${request.duration}, time ${request.time}`);
        queue.enqueue(request); // Use enqueue instead of push
        lastEndTime += 1000 * duration + 100; // Schedule next at end of this run + 100ms gap
      };

      return "queued";
    },

  });
  
  const getCurrentQueueTool = tool({
    name: "getCurrentQueue",
    description: text`Returns the current state of the vibration queue, device status (including any explicit device selection) and the current time.`,
    parameters: {},
    implementation: async () => {
      return {
        deviceConnected: !!currentDevice,
        deviceName: currentDevice ? currentDevice.name : null,
        selectedDevice: selectedDeviceName, // explicit user selection; null = automatic (first available)
        queue: queue.toArray(),
        now: Date.now(),
      };
    },
  });
  
 interface DeviceInfo {
   name: string;
   displayName?: string;
   supportsVibration: boolean;
   isActive: boolean; // true for the device the vibrate tool is currently driving
   isSelected: boolean; // true for the explicitly selected device (may differ from active while switching)
   numberOfModes: number; //some devices have multiple vibrating features
 }

const getConnectedDevicesTool = tool({
  name: "getConnectedDevices",
  description: text`Returns information about all devices currently connected. Each device's name and whether it supports vibration output, plus which device vibrations are currently being sent to and which one is explicitly selected.`,
  parameters: {},
  implementation: async () => {
    if (!buttplugClient) {
      return { deviceCount: 0, devices: [] as DeviceInfo[] };
    }
    const devices: DeviceInfo[] = [];
    buttplugClient.devices.forEach((d) => {
      let modes = 0;
       d.features.forEach((f) => { if (f.hasOutput(OutputType.Vibrate)) modes++; });
      const info: DeviceInfo = {
        name: d.name,
        supportsVibration: d.hasOutput(OutputType.Vibrate),
        isActive: d === currentDevice,
        isSelected: selectedDeviceName !== null && (d.name === selectedDeviceName || d.displayName === selectedDeviceName),
        numberOfModes: modes,
      };
      if (d.displayName) {
        info.displayName = d.displayName;
      }
      devices.push(info);
    });
    return { deviceCount: devices.length, devices};
  },
});

const selectDeviceTool = tool({
  name: "selectDevice",
  description: text`
    Select which connected device the vibrate tool should drive. Pass the exact device name or display name as reported by getConnectedDevices; the switch takes effect within roughly a second, and already-queued vibrations continue on their original device. The selection persists: if the selected device disconnects, control falls back to the first available vibration-capable device until it connects again, at which point it is re-selected automatically. Call this tool without a name (or with an empty one) to clear the selection and resume automatic mode; in that case the currently active device stays in use until it disconnects.
  `,
  parameters: {
    name: z.string().optional(),
  },
  implementation: async ({ name }) => {
    if (!buttplugClient) {
      return 'No buttplug connection is available yet, so no device can be selected. Check getCurrentQueue / getConnectedDevices and retry in a moment.';
    }

    // No (or empty) name: clear any explicit selection and resume automatic mode.
    if (!name || name.trim() === '') {
      const hadSelection = selectedDeviceName !== null;
      selectedDeviceName = null;
      return hadSelection
        ? 'Selection cleared. Automatic mode resumed - the currently active device stays in use until it disconnects.'
        : 'No selection was set; automatic mode (first vibration-capable device) is already active.';
    }

    const matches = findDevicesByQuery(buttplugClient, name);
    if (matches.length === 0) {
      const available: string[] = [];
      buttplugClient.devices.forEach((d) => {
        available.push(d.displayName ? `${d.name} (display: ${d.displayName})` : d.name);
      });
      return available.length === 0
        ? `No device is currently connected, so "${name}" cannot be selected yet. The selection would not be remembered - call selectDevice again once the device appears in getConnectedDevices.`
        : `No connected device matches "${name}". Available devices: ${available.join('; ')}. Call selectDevice with one of those names, or omit the name to clear any selection.`;
    }
    if (matches.length > 1) {
      const list = matches.map((d) => d.name).join(', ');
      return `The query "${name}" is ambiguous and matched several devices: ${list}. Use a more specific name.`;
    }

    const dev = matches[0];
    if (!dev) {
      return 'Unexpected state: the device list changed between calls. Try getConnectedDevices again.';
    }
    if (!dev.hasOutput(OutputType.Vibrate)) {
      return `"${dev.name}" does not support vibration output, so the vibrate tool cannot drive it. Pick one of the other devices listed by getConnectedDevices instead.`;
    }

    selectedDeviceName = dev.name; // store the canonical name, not a display alias
    console.log(`Device selection -> ${dev.name}`);
    if (currentDevice === dev) {
      return `"${dev.name}" is already the active device. The selection has been recorded so it will be re-applied automatically after reconnects.`;
    }
    return `Selected "${dev.name}". It becomes the active vibration target within roughly a second.`;
  },
});

  return [runVibeTool, getCurrentQueueTool, getConnectedDevicesTool, selectDeviceTool];
}

