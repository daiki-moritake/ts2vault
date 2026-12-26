// Types of `import logic from "./game.ts2?vault"`. Add them to an app with
//
//     /// <reference types="@ts2vault/vite/client" />
//
// in a .d.ts file (next to `vite/client`), or with
// "types": ["@ts2vault/vite/client"] in its tsconfig.json.
//
// This describes the module the plugin emits, spelled out here so that the types
// work without @ts2vault/runtime installed. The default export fits the bindings'
// `VaultLogic`. Keep in sync with load() in src/index.js. (There must be no
// top-level import or export here: that would turn the declaration into an
// augmentation of a module that does not exist.)

declare module "*.ts2?vault" {
  /** One entry of the table from VM code offsets to `.ts2` positions. */
  interface SourcePosition {
    pc: number;
    line: number;
    col: number;
    /** The source line itself. Development only, never in a production build. */
    text?: string;
  }

  /** The encrypted bytecode. */
  export const module: Uint8Array;
  /** The half of the key that travels with the bundle. */
  export const seed: number;
  /** Key rotation value; `0` means no rotation. */
  export const nonce: number;
  /** Names of the module's state variables, in slot order. */
  export const globals: string[];
  /** State variable name to slot number. */
  export const globalIndex: Map<string, number>;
  /**
   * Where each trap location is in the source. Empty in a production build unless
   * the plugin was given `{ srcMap: true }`.
   */
  export const srcMap: SourcePosition[];
  /** Path of the `.ts2` file from the project root; `undefined` in a production build. */
  export const file: string | undefined;
  /**
   * Returns the URL of the VM wasm, or in development its bytes. Pass the function
   * itself to `loadVm()`, which takes both.
   */
  export const wasm: () => string | Uint8Array;

  /** Everything above in one object, for `useVault(logic)` and the like. */
  const logic: {
    module: Uint8Array;
    seed: number;
    nonce: number;
    globals: string[];
    globalIndex: Map<string, number>;
    srcMap: SourcePosition[];
    file?: string;
    wasm: () => string | Uint8Array;
  };
  export default logic;
}
