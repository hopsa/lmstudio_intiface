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

let device = null;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}


async function main(): Promise<void> {
  // Create a client with your application's name.
  // This name will be shown in Intiface Central.
  const client = new ButtplugClient('LMstudio intiface');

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
      console.log('No devices found. Retry...');
      await delay(5000);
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
    } else if (e instanceof ButplugInitError) {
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

main().catch(console.error);


export async function toolsProvider(ctl: ToolsProviderController) {
  const runVibeTool = tool({
    name: "vibrate",
    description: text`
      Run a vibrating sex toy with the specified strength in percent, duration in seconds and optionally repetitions.
      Strength is between 1 and 100. Duration is between 0.1 and 60 with decimals. Repetitions is between 1 and 20.
      For example, to run at half strength for 2.6 seconds, you should call the function \`vibrate\`
      with the parameter {strength: 50, duration: 2.6 , reps: 1}.
    `,
    parameters: {
      strength: z.number().int().min(1).max(100),
      duration: z.number().positive().min(0.1).max(60),
      reps: z.number().int().min(1).max(20).default(1)
    },
    implementation: async ({ strength, duration, reps }) => {
        queue.push({ strength, duration, reps });
        return 'queued';
    }

  });

  return [runVibeTool];
}


interface VibrateRequest {
  strength: number;
  duration: number;
  reps: number;
}

const queue: VibrateRequest[] = [];

async function startWorker() {
    while (true) {
        const request = queue.shift();
        if (!request) {
            await delay(100); // Non-blocking sleep when empty
            continue;
        }

        console.log(`Processing: strength ${request.strength}, duration ${request.duration}`);

        for (; request.reps > 0; --request.reps) {
            await device?.runOutput(DeviceOutput.Vibrate.percent((request.strength / 100)));
            await delay(1000 * request.duration);
            console.log('done');
            await delay(20);
            device?.stop();
        }
    }
}

