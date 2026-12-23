export const configRoot = "/home/tester/config-compare";
export const configPath = `${configRoot}/nginx [test] 'config'.bin`;
export const binaryConfig = Uint8Array.of(65, 0, 10, 255);
export const previousConfig = Uint8Array.of(66, 0, 10, 254);
export const fullFileMarker = "FULL_FILE_MARKER";

export const configTargets = [
  { id: "server-1", alias: "test-prod" },
  { id: "server-2", alias: "test-stage" },
] as const;
export const prodConfig = { serverId: configTargets[0].id, path: configPath };
export const stageConfig = { serverId: configTargets[1].id, path: configPath };
