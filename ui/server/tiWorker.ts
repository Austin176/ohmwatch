// SPDX-License-Identifier: AGPL-3.0-only
import { parentPort, workerData } from 'node:worker_threads';
import { runReference } from './tiReference.ts';
parentPort!.postMessage(await runReference(workerData.key, Buffer.from(workerData.zip)));
