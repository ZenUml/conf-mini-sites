// Vitest stand-in for @forge/api, aliased in vitest.config.ts. The root CI job does not install forge-app's
// own packages, and the real module only works inside the Forge runtime. Tests set the two implementations.
export const calls = { fetch: null, invokeRemote: null };
export const fetch = (...args) => calls.fetch(...args);
export const invokeRemote = (...args) => calls.invokeRemote(...args);
