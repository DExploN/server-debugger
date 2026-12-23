export const deniedGlobals = {
  node: ["process", "require", "Buffer", "fetch", "WebSocket", "WebAssembly", "SharedArrayBuffer"],
  window: ["document", "window"],
  electron: ["electron"],
};

export const syntheticMarker = "fixture-owner-only";
