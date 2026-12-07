/// <reference lib="webworker" />
import { ImageFormatError, generateIcons } from './engine';

export interface WorkerRequest {
  id: number;
  bytes: ArrayBuffer;
}

export type WorkerResponse =
  | {
      id: number;
      ok: true;
      width: number;
      height: number;
      square: boolean;
      center: Uint8Array;
      left: Uint8Array;
    }
  | { id: number; ok: false; message: string; formatError: boolean };

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const { id, bytes } = e.data;
  try {
    const set = generateIcons(new Uint8Array(bytes));
    const res: WorkerResponse = {
      id,
      ok: true,
      width: set.width,
      height: set.height,
      square: set.square,
      center: set.center.png,
      left: set.left.png,
    };
    self.postMessage(res, [res.center.buffer, res.left.buffer] as Transferable[]);
  } catch (err) {
    const res: WorkerResponse = {
      id,
      ok: false,
      message: err instanceof Error ? err.message : String(err),
      formatError: err instanceof ImageFormatError,
    };
    self.postMessage(res);
  }
};
