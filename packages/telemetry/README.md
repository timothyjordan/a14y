<!-- THIS FILE IS GENERATED. Edit docs/templates/ or docs/fragments/ and run `npm run docs`. -->

# @a14y/telemetry

Anonymous, opt-out telemetry shim shared by the [a14y](https://github.com/timothyjordan/a14y) CLI and Chrome extension. Provider-agnostic core with a built-in GA4 Measurement Protocol adapter; runtime helpers ship behind subpath exports so consumers don't pay for code paths they don't use.

> 📖 **Full documentation & source:** <https://github.com/timothyjordan/a14y>
> 🌐 **Docs site:** <https://a14y.dev>

## Install

```bash
npm install @a14y/telemetry
```

## Usage

The runtime-agnostic core lives at the package root; runtime adapters live behind subpath exports:

```ts
import { init, track, flush, noopAdapter } from '@a14y/telemetry';
import { createNodeRuntime } from '@a14y/telemetry/node';
// or for a Chrome extension:
// import { createChromeExtRuntime } from '@a14y/telemetry/chrome-ext';

const runtime = createNodeRuntime();

await init({
  appName: 'cli',
  appVersion: '0.4.0',
  adapter: noopAdapter, // or createGa4MpAdapter({ measurementId, apiSecret })
  deviceIdProvider: runtime.deviceIdProvider,
  configProvider: runtime.configProvider,
});

track('cli_command_invoked', { command: 'check', mode: 'site' });
await flush();
```

A no-op adapter (`noopAdapter`) and a GA4 Measurement Protocol adapter (`createGa4MpAdapter`) are exported from the package root. Bring-your-own adapters implement the `Adapter` interface from `@a14y/telemetry`.

Users opt out via `--no-telemetry` on the CLI, the *Send anonymous usage data* toggle on the extension's Options page, or the on/off control on `https://a14y.dev/privacy/`. The shim never sends URLs or page content — only check IDs, pass/fail counts, bucketed durations, and a per-run UUID.

## License

Apache-2.0 © Timothy Jordan
