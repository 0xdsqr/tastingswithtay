// OpenTelemetry preload: `node --import instrumentation.mjs server/index.mjs`.
import { register } from "node:module"
import { AwsInstrumentation } from "@opentelemetry/instrumentation-aws-sdk"
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http"
import { PgInstrumentation } from "@opentelemetry/instrumentation-pg"
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto"
import { NodeSDK } from "@opentelemetry/sdk-node"
import { createAddHookMessageChannel } from "import-in-the-middle"

// The ESM hook only wraps modules an instrumentation asks for. Wrapping every
// module is the default, and it is unsafe here: the hook parses ES modules with
// a WebAssembly SIMD lexer, and on a CPU without SIMD each parse fails and the
// module is loaded a second time unwrapped. Two copies of `effect` or `react`
// in one process break anything that relies on module identity.
const { registerOptions, waitForAllMessagesAcknowledged } = createAddHookMessageChannel()
register("import-in-the-middle/hook.mjs", import.meta.url, registerOptions)

const sdk = new NodeSDK({
  traceExporter: new OTLPTraceExporter(),
  instrumentations: [
    new HttpInstrumentation(),
    new UndiciInstrumentation(),
    new PgInstrumentation(),
    new AwsInstrumentation(),
  ],
})

sdk.start()
await waitForAllMessagesAcknowledged()

console.info("[otel] tracing initialized", {
  serviceName: process.env.OTEL_SERVICE_NAME ?? "unknown",
})

async function shutdown(signal) {
  try {
    await sdk.shutdown()
  } catch (error) {
    console.error("[otel] tracing shutdown failed", {
      error: error instanceof Error ? error.message : "Unknown OpenTelemetry shutdown error",
    })
  } finally {
    process.kill(process.pid, signal)
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    process.removeAllListeners(signal)
    void shutdown(signal)
  })
}
