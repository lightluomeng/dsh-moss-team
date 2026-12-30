# contracts/debug

`moss.perf@1` local debug performance window record. Local-only diagnostics, default off; never contains prompt/response/tool argument/result content, secrets or raw file paths.

- `perf-v1.schema.json`: one NDJSON line summary per (module, op, outcome) window.
- Fields: `schema,module,atMs,windowMs,op,outcome,count,errors,timeout,retries,queueDepth,p50Ms,p95Ms,p99Ms,maxMs,sampleCount,bytes,rows,backpressure` + optional `percentilesReason,correlationId,commandId,toolName,hookName,grainType,memory,reason`.
- `module` values: debug-hook, tool-http, http, grain, tx, sqlite, longpoll, outbox, segment, projection, migration, resource.
- Percentiles are null when sampleCount < MinSamplesForPercentiles with `percentilesReason:"insufficient-samples"`.
- Resource sample `memory`: Host reports workingSetBytes/gcHeapBytes/threadPoolThreads/gcGen0-2 plus cpuPercent/cpuProcessorTimeMs/cpuIntervalMs/cpuCores (process CPU delta over the sample interval divided by interval x cores); Node reports rssBytes/heapUsedBytes/heapTotalBytes/externalBytes plus cpuPercent/cpuUserMs/cpuSystemMs/cpuIntervalMs, eluUtilization (eventLoopUtilization delta) and eventLoopDelayP95Ms/eventLoopDelayMaxMs with eventLoopDelayReason=histogram only while the observer is started (otherwise null + not-monitored). Missing values are null with a reason; nothing is fabricated. MCP tool metrics are not applicable: the refactored Host/Node expose no MCP surface.
- IDs (commandId/correlationId) are truncated SHA-256 hex (12 chars), never raw.
