# Video statistics read-only cloud experiment

Only the independent YouTube interaction refresh runs in the scheduled experiment. Bilibili is explicitly excluded: it is neither requested nor reported as a zero-success migration. No scraping, downloads, transcription, analysis, old cloud queue or production switch is involved. Local production tasks stay unchanged.

`video-statistics-runtime/` contains byte-for-byte snapshots of the required current production modules. `source-manifest.json` records original relative paths and SHA-256. ESM resolution redirects only the refresh modules' publisher import to a shadow wrapper: the wrapper delegates field construction to the original `buildStatisticsRefreshRecord`, captures proposed fields, and rejects all publisher operations. This is needed because the Bilibili production module does not offer a builder hook. Production source files remain untouched.

Input is a frozen, bot-read sample: `{schemaVersion:1,capturedAt,days:7,pages:{"youtube-ai":page,"bilibili-ai":page}}`. Each page uses the original record-list shape (`ok`, `data.fields`, `data.data`, `data.record_id_list`, `has_more:false`). Record IDs are shadow aliases; real mappings stay local. Original `parseRefreshPage` applies the 7-day creation/reappearance window, including records lacking publication time.

The original runner executes with `dryRun:true`. Feishu credentials are never supplied. Only the existing `YOUTUBE_API_KEY` Actions secret is supplied to the live capture step. The scheduled entry selects only `youtube-ai`; its network guard permits only HTTPS GET for the existing YouTube videos API, rejects Bilibili and other hosts, redirects and other methods, strips the key from audit, and blocks subprocesses including lark-cli. The older two-source runner remains available only for historical fixture tests; the workflow never invokes it directly.

`video-statistics-window.json` fixes the authorized real-clock window to **2026-11-01T18:20:00Z inclusive through 2026-11-02T18:20:00Z exclusive**. Before the start and at/after the end, the scheduled entry emits `status:skipped`, the reason, actual wall time, bounds, empty source results and zero fetched items/HTTP requests; it does not load a source API or read its key. Each actual live request rechecks the deadline, and its abort signal is bounded by the end. Queue delays cannot extend authorization. Expired schedule events can still produce a skipped artifact; they cannot collect statistics.

The input's semantic clock remains **2026-11-01T17:39:13.768Z**, solely for the original sample's seven-day selection and deterministic field construction/replay. It is not the actual current collection time. Real `startedAt`/`finishedAt` and per-response `fetchedAt` stay separate. Proposed date fields are never production writes. Missing values are omitted, legitimate zero is preserved, and actual failures keep a nonzero CLI status.

Commands (Node >=22.15, TZ=Asia/Shanghai):

```
node --test tools/cloud-shadow/video-statistics-shadow.test.mjs
node tools/cloud-shadow/video-statistics-scheduled.mjs tools/cloud-shadow/video-statistics-input.json tools/cloud-shadow/video-statistics-out/live
node tools/cloud-shadow/video-statistics-scheduled.mjs tools/cloud-shadow/video-statistics-input.json tools/cloud-shadow/video-statistics-out/replay tools/cloud-shadow/video-statistics-out/live/source-responses.json
```

Artifact `result.json` contains per-item status, window statistics, proposed fields, original previous values, network audit, input SHA, module/code fingerprints, runner platform and GitHub run identity. `source-responses.json` freezes public HTTP responses; `would-update.json` provides the reviewable field payloads. Replay `comparisonSha256` must equal capture. Local live numbers may differ naturally from cloud; frozen replay isolates mapping compatibility.

The workflow runs only by daily schedule **`0 0 * * *` UTC** or explicit manual dispatch, with no push trigger. The existing local refresh task's actual trigger is 08:00 Asia/Shanghai / 09:00 Asia/Tokyo, equivalent to UTC 00:00; the 0800 name alone is not the trigger proof, and 07/19 collection times are unrelated. The schedule requires the workflow on the default branch. A single concurrency group prevents overlapping shadow runs. Repository permissions remain read-only, no Feishu credentials are supplied, and evidence is uploaded even after partial/HTTP failure or an explicit window skip. The legacy paused production workflows remain paused.

Future cutover is a separate authorized change. Stopping the standalone local refresh tasks is insufficient: the local full collection/publish path, duplicate-record handling and repair paths can also write statistics. Local filesystem locks do not coordinate machines. Before any production cutover, inventory all statistics writers and establish either one statistics writer or cross-machine mutual exclusion with a freshness fence checked immediately before commit. Reconcile confirmed receipts, then verify record read-back and workbench receipt. The present shadow does not change any production writer, lock or task.
