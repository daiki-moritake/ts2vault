// Type declarations for @ts2vault/compiler/artifact: the artifact format alone,
// without the compiler (and without TypeScript, which the compiler depends on),
// for code that runs in the browser. Keep in sync with src/artifact.js.

export { ARTIFACT_FORMAT, serializeArtifact, deserializeArtifact } from "./index.js";
export type { ArtifactLogic, PortableArtifact } from "./index.js";
