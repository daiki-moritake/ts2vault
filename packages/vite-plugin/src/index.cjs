// CommonJS entry, for a vite.config.js in a project without "type": "module".
// The plugin itself is ESM and loads its compiler with a top-level await, which
// require() cannot do. Vite takes a promise wherever it takes a plugin, so
// `plugins: [ts2vault()]` reads the same in both kinds of project.

const ts2vault = async (opts) => (await import("./index.js")).default(opts);

module.exports = ts2vault;
module.exports.default = ts2vault;
