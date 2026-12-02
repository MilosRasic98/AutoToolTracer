/**
 * Vision worker: OpenCV (13 MB of WASM) and all pixel work live here, off the main thread.
 * Talk to it through `createVisionClient()` in './client.ts'.
 */
import { expose } from 'comlink';
import { createVisionService } from './service';

expose(createVisionService());
