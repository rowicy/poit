import { Suzume } from "@libraz/suzume";

// One analyzer per isolate. Suzume's own FinalizationRegistry frees the native
// handle when the JS object is collected, so the promise has to live somewhere
// the isolate will not treat as garbage (a module local can be, under workerd).
const root = globalThis as unknown as { __poitSuzume?: Promise<Suzume> };

export function getSuzume(): Promise<Suzume> {
  if (!root.__poitSuzume) {
    root.__poitSuzume = Suzume.create().catch((error: unknown) => {
      root.__poitSuzume = undefined;
      throw error;
    });
  }
  return root.__poitSuzume;
}
