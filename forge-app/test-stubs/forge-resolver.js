// Vitest stand-in for @forge/resolver, aliased in vitest.config.ts: keeps the define() table so a test can
// call a resolver function by name.
export default class Resolver {
  constructor() { this.functions = {}; }
  define(name, fn) { this.functions[name] = fn; }
  getDefinitions() { return this.functions; }
}
