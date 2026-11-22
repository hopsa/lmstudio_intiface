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
  ButtplugNodeWebsocketClientConnector,
  ButtplugClientConnectorException,
  ButtplugError,
  ButtplugInitError,
    ButtplugClientDevice,
  DeviceOutput,
  OutputType,
  InputType,
} from 'buttplug';
import * as readline from 'readline';
import {
  PriorityQueue,
  MinPriorityQueue,
  MaxPriorityQueue,
  ICompare,
  IGetCompareValue,
} from '@datastructures-js/priority-queue';
let device = null;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}


async function main(): Promise<void> {
  // Create a client with your application's name.
  // This name will be shown in Intiface Central.
  const client = new ButtplugClient('LMStudio Intiface');

  try {
    // Create a connector to the server. Default port for Intiface Central is 12345.
    const connector = new ButtplugNodeWebsocketClientConnector(
      'ws://127.0.0.1:12345'
    );

    console.log('Connecting to Intiface Central...');
    await client.connect(connector);

    // We're connected!
    console.log('Connected! Check Intiface Central for the client name.');

    while (client.devices.size === 0) {
      //delay must be awaited here or requests to the server get spammed
      await delay(5000);
      console.log('No devices found. Retry...');
    }

    device = client.devices.values().next()!.value;
    console.log(`\nUsing device: ${device.name}`);

    // Start worker in background
    startWorker().catch(err => console.error("Worker error:", err));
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


const queue = new PriorityQueue<VibrateRequest>((a, b) => a.time - b.time);

//main() must be called on load
main().catch(console.error);

export async function toolsProvider(ctl: ToolsProviderController) {
  const runVibeTool = tool({
    name: "vibrate",
    description: text`
      Run a vibrating sex toy with the specified strength in percent, duration in seconds and optionally repetitions and delay in seconds.
      A call  to this will go into a queue. You can query the state of the queue with the other getCurrentQueue tool.
      Keep in mind the timer for the delay starts the moment the tool call is performed.
      To control when the physical effect happens it is usually easiest to use no delay and place the tool call in the answer at the appropriate place.
    `,
    parameters: {
      strength: z.number().int().min(1).max(100),
      duration: z.number().positive().min(0.1).max(60),
      reps: z.number().int().min(1).max(20).default(1),
      delay: z.number().gte(0).min(0).max(60)
    },
    implementation: async ({ strength, duration, reps, delay }) => {
      let lastEndTime = Date.now() + delay * 1000;

      for (let i = 0; i < reps; i++) {
        const request: VibrateRequest = {
          strength,
          duration,
          time: lastEndTime,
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
    description: text`Returns the current state of the vibration queue and the current time.`,
    parameters: {},
    implementation: async () => {
      return {
        queue: queue.toArray(),
        now: Date.now(),
      };
    },
  });

  return [runVibeTool, getCurrentQueueTool];
}


interface VibrateRequest {
  strength: number;
  duration: number;
  time: number;
}

async function startWorker() {
    while (true) {
        if (queue.isEmpty()) { //is a priority queue, use empty()
            await delay(100); // Non-blocking sleep when empty
            continue;
        }
        
        console.log(queue.toArray())
        
        // Remove long expired items from the head of the priority queue
        while (!queue.isEmpty() && queue.front().time+10000 <= Date.now()) {
          console.log(`removing expired item`);
          queue.dequeue();
        }
        const request = queue.dequeue();

        if (!request) continue;

        console.log(`Processing: strength ${request.strength}, duration ${request.duration}}`);

        // Wait for the scheduled start time if necessary
        const now = Date.now();
        if (request.time > now) {
            await delay(request.time - now);
        }

       
       await device?.runOutput(DeviceOutput.Vibrate.percent((request.strength / 100)));
       await delay(1000 * request.duration);
       console.log('done');
       device?.stop();
    }
}


