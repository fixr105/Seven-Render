/**
 * Test-only stand-in for node-fetch.
 *
 * `npm test` runs jest without --experimental-vm-modules, so the real node-fetch
 * (pure ESM) throws "Cannot use import statement outside a module" the moment any
 * module under test imports it — even when the test mocks the module that uses it.
 * Node 18+ ships a global fetch, so delegating to it keeps the suites runnable and
 * still lets tests stub global.fetch.
 */
const shim = (...args) => globalThis.fetch(...args);
module.exports = shim;
module.exports.default = shim;
module.exports.Headers = globalThis.Headers;
module.exports.Request = globalThis.Request;
module.exports.Response = globalThis.Response;
