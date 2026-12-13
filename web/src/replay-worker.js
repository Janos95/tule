import { decodePacket } from "./replay-codec.js";

self.onmessage = async ({ data: { id, buffer, limits } }) => {
  try {
    const value = await decodePacket(buffer, limits);
    const transfer = Object.values(value).filter(ArrayBuffer.isView).map((a) => a.buffer);
    self.postMessage({ id, value }, transfer);
  } catch (e) {
    self.postMessage({ id, error: e.message });
  }
};
