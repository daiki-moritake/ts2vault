// Type declarations for the CommonJS entry (src/index.cjs): the same plugin, but
// as a promise. Vite accepts that in `plugins`. Keep in sync. (The resolution mode
// is needed for Vite too: its own CommonJS declaration is just `any`.)

import type { Plugin } from "vite" with { "resolution-mode": "import" };
import type { Ts2VaultOptions as Options } from "./index.js" with { "resolution-mode": "import" };

declare function ts2vault(opts?: ts2vault.Ts2VaultOptions): Promise<Plugin>;

declare namespace ts2vault {
  export type Ts2VaultOptions = Options;
  export { ts2vault as default };
}

export = ts2vault;
