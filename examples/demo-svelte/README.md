# ts2vault Svelte demo

The real-time Breakout from the React demo, driven by the **official Svelte
binding** `@ts2vault/runtime/svelte` (the `vaultCanvas` action). The game logic
compiles to encrypted bytecode and runs inside the Wasm VM; Svelte only sees a
`<canvas>` and the input slots.

```bash
# from the repo root
npm install
npm run build:vm                   # build the VM wasm once
npm -w ts2vault-demo-svelte run dev # http://localhost:5180
```

- `src/App.svelte` — `<canvas use:vaultCanvas={{ logic, width, height, initial,
  onReady, onTrap }}>`. The action returns no reactive values, so `onReady`
  hands back `{ set, recover, getStats, backendName }`. The binding also exports
  `createVault` (a store) for non-canvas, scalar logic — see the quickstart.
- `src/breakout.ts2` — the game logic (shared with the other demos).

The `allowDefaultKeyB: true` in `vite.config.js` is for the demo only; a real
app sets `TS2VAULT_KEY_B` instead (see the repo README's security note).
