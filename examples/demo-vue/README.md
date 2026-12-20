# ts2vault Vue demo

The real-time Breakout from the React demo, driven by the **official Vue
binding** `@ts2vault/runtime/vue` (`useVaultCanvas`). The game logic compiles to
encrypted bytecode and runs inside the Wasm VM; Vue only sees a `<canvas>` and
the input slots.

```bash
# from the repo root
npm install
npm run build:vm                 # build the VM wasm once
npm -w ts2vault-demo-vue run dev # http://localhost:5179
```

- `src/App.vue` — `useVaultCanvas(logic, { width, height, initial, onTrap, … })`,
  with `canvasRef` bound to a `<canvas>` via a template ref.
- `src/breakout.ts2` — the game logic (shared with the other demos).

The `allowDefaultKeyB: true` in `vite.config.js` is for the demo only; a real
app sets `TS2VAULT_KEY_B` instead (see the repo README's security note).
