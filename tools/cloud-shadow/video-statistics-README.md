# Video statistics read-only cloud experiment

Only the independent interaction refresh runs. No scraping, downloads, transcription, analysis, source scheduling, old cloud queue or production switch is involved.

`video-statistics-runtime/` contains byte-for-byte snapshots of the required current production modules. `source-manifest.json` records original relative paths and SHA-256. ESM resolution redirects only the refresh modules' publisher import to a shadow wrapper: the wrapper delegates field construction to the original `buildStatisticsRefreshRecord`, captures proposed fields, and rejects all publisher operations. This is needed because the Bilibili production module does not offer a builder hook. Production source files remain untouched.

Input is a frozen, bot-read sample: `{schemaVersion:1,capturedAt,days:7,pages:{"youtube-ai":page,"bilibili-ai":page}}`. Each page uses the original record-list shape (`ok`, `data.fields`, `data.data`, `data.record_id_list`, `has_more:false`). Record IDs are shadow aliases; real mappings stay local. Original `parseRefreshPage` applies the 7-day creation/reappearance window, including records lacking publication time.

The original runners execute with `dryRun:true`. Feishu credentials are never supplied. Only the existing `YOUTUBE_API_KEY` Actions secret is supplied to the live capture step. A network guard permits only HTTPS GET for the existing YouTube videos API and Bilibili view API, rejects redirects and all other methods/hosts, strips the key from audit, and blocks subprocesses including lark-cli. Timestamp freezing controls all `new Date()` calls so cloud capture and local replay use identical mapping times. Unavailable Bilibili videos remain skipped; failures remain failed and CLI exit status is nonzero.

Commands (Node >=22.15, TZ=Asia/Shanghai):

```
node --test tools/cloud-shadow/video-statistics-shadow.test.mjs
node tools/cloud-shadow/video-statistics-shadow.mjs tools/cloud-shadow/video-statistics-input.json out/video-statistics-shadow
node tools/cloud-shadow/video-statistics-shadow.mjs tools/cloud-shadow/video-statistics-input.json out/video-statistics-replay out/video-statistics-shadow/source-responses.json
```

Artifact `result.json` contains per-item status, window statistics, proposed fields, original previous values, network audit, input SHA, module/code fingerprints, runner platform and GitHub run identity. `source-responses.json` freezes public HTTP responses; `would-update.json` provides the reviewable field payloads. Replay `comparisonSha256` must equal capture. Local live numbers may differ naturally from cloud; frozen replay isolates mapping compatibility.

The workflow runs only on its dedicated test branch push/path or explicit manual dispatch. It has read-only repository permission, no schedule, no Feishu credentials, and always uploads evidence after partial/HTTP failure. The legacy paused production workflows remain paused.

Future cutover is a separate authorized change: stop only the corresponding local refresh tasks; wait for the same-source lock and reconcile the last confirmed refresh status; assign a single cloud writer; verify read-back and workbench receipt. This experiment does not perform those changes.
