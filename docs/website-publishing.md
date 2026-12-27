# Website publishing and search notifications

The production source is the **committed** `website/` directory on `Qiuyue-OS/Qiuyue:main`. The separate [Pages workflow](https://github.com/Qiuyue-OS/Qiuyue-OS.github.io/blob/main/.github/workflows/deploy.yml) sparse-clones that directory and deploys its bytes. Its existing hourly check compares a SHA-256 fingerprint with the public `/.website-rev`. It also accepts its own pushes, manual runs and `website-updated` dispatches. No changes, credentials or new jobs are required there. This repository never dispatches a remote deployment.

## Integrate and check a change

Integrate the content commit first, then the publishing commit, in one reviewed change. Keep the guide generator and its real outputs together. The generator must support both commands below. A missing generator fails the build and CI.

```sh
npm ci
npm run website:build
npm run website:check
node --import tsx --test test/website.test.ts
node --test test/website-publish.test.mjs
node scripts/publish-website.mjs
```

`website:build` runs `node scripts/build-website-guides.mjs`, `node scripts/build-website-en.mjs` and `node scripts/build-website-sitemap.mjs` in order. Normal generation is offline and keeps the installer version. `website:check` runs the guide generator with `--check`, verifies the generated English HTML and compares the inventory and sitemap byte for byte after line-ending normalization. The publishing tests use Linux, Bash, Git, GNU coreutils and isolated temporary fixtures. They exercise the real CLI and a local bare Git remote with simulated HTTP responses.

Commit the generated pages, `website/llms*.txt`, `website/sitemap.xml` and `scripts/website-content.json` with their sources. For five bilingual topics expect 14 canonical URLs, including both homes and both LLM documents. Each guide needs an absolute canonical link in at least one generated LLM document, a matching directory index and reciprocal `zh-CN` and `en` links. If present, `x-default` points to Chinese on both pages. Both homes retain `x-default`. Remove retired pairs, their LLM links and generated files together.

The sitemap uses the UTC generation date only for new or materially changed content. Each URL retains its previous date when its digest matches. HTML digests cover text, title, description, social metadata, structured data, alternate URLs, links and image references. CSS, script-only edits and build timestamps do not advance every date. The inventory lives outside the deployed directory. Review changes to the pinned robots and ownership proof hashes separately when rotating a verification file or changing crawler policy.

The final command is a **dry run** against the public `e36fba0` baseline. It uses tracked site paths and working-tree bytes. Stage new pages before comparing the fingerprint. Use a full clone containing the baseline commit. Add `--verify-live` for a one-shot, read-only GET audit against production. Neither mode writes Git state or makes IndexNow requests. A local build ahead of production should fail the live comparison.

## Enable once, after review

1. Protect `main`, review workflow and generator changes, and require the website checks before merging. Pages can copy any merged site files on its own schedule, even if this workflow is disabled or fails.
2. Allow the two [Publish website](../.github/workflows/website-publish.yml) jobs `contents: write` through the repository's own `GITHUB_TOKEN`. Preparation needs fast-forward writes to `main` for generated changes. Notification needs writes to the dedicated `website-indexnow` branch. Protect that branch against force pushes, deletion and unrelated writers. Keep the state file public-safe. No private search key, personal access token, cross-repository grant or Pages permission is used. If rules require reviewed changes to main, use the manual refresh procedure below until a permitted publishing identity is available.
3. Set repository Actions variable `WEBSITE_PUBLISH_ENABLED` to `true` when production notification is authorized. Run **Publish website** manually on `main` once with `initialize` selected. This permits creation of the state branch only when it is missing. The bootstrap reads the four deployed files at `e36fba03ed2698e7fa17346638729cf8e3d165b4`. The two homes already received HTTP 200. The two existing LLM files are treated as unchanged until first modified. Initialization can send the verified delta to IndexNow. Leave `initialize` off for subsequent runs. A missing branch otherwise fails closed.
4. Inspect the prepare and notify logs and the state branch after the first run. Set the variable to `false` to disable future production jobs. Check for active runs before maintenance. Interrupting an in-flight request can leave a pending record.

## What runs

- A push to `main` affecting the site or publishing scripts prepares current content. A successful tag push build of [Desktop Release](../.github/workflows/desktop-release.yml) starts a separate [workflow_run](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run) after publication. The upstream manual path creates drafts and is ignored. [GitHub's token event rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow) suppress a downstream release event and recursive push workflows from token writes. The independent Pages reader still sees the new commit. Website errors leave the desktop workflow and its Release untouched.
- Only the trusted main checkout runs. The desktop tag is passed as data, with no use of upstream caches, artifacts or scripts. A refresh queries the official latest stable release. The tag must be at least the triggering version and the installed fallback. All five exact, unique, nonempty uploaded assets and final GitHub attachment names must verify before either page changes. The hosted refresh can wait 15 and then 45 seconds for stale metadata, missing uploads or attachment 404s. Rate limits stop it immediately. The picker, direct links and language behavior remain in the static entries.
- Release and content preparation use separate [concurrency groups](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency). Replacement of a pending content run cannot lose a pending release refresh. Each run reads fresh main and only pushes changed generated files, without force. Notification runs serialize independently. A newer website tree invalidates older work.
- The notifier waits up to 101 checks, one minute apart, under a two-hour job limit. It reproduces the Pages Linux fingerprint including hidden files. A matching live revision, HTTP 200, correct media types, crawlable headers and exact bytes are required for every canonical URL, sitemap, robots and all three verification files. Redirects fail. Retired URLs must return 404 or 410. The revision is checked before and after the audit and immediately before sending. The log records paths, statuses and hashes while masking the IndexNow proof filename.
- Only a nonempty difference from the last acknowledged inventory goes to the [official IndexNow endpoint](https://www.indexnow.org/documentation) in a single JSON POST. Targets come from verified current or previously accepted public paths on `qiuyue-os.github.io`. No previews, query strings, verification URLs, Google or Bing sitemap requests are sent. The existing public root verification file supplies the key. Do not paste its name, payloads or token values into logs.

## Recovery

| Observation | Action |
| --- | --- |
| Missing asset, stale latest tag, unexpected filename, rate limit or connectivity failure during refresh | Keep the current links. Wait for complete official uploads and for any quota reset. Rerun the failed preparation or dispatch on `main` with `refresh_downloads`. Use that option for a stable Release published outside Desktop Release too. |
| Protected main or competing push | Inspect remote main first. If the generated change already landed, dispatch the normal verification path. Otherwise refresh on a fresh branch using `node scripts/build-website-en.mjs --refresh-downloads`, run the build and checks above, and submit the generated changes through normal review. Never force push or rerun application publication to fix a website error. |
| Pages delayed, mixed CDN responses, superseded tree or failed audit | Inspect the Pages run and the read-only live audit. Fix any stale files through main. After deployment, run Publish website on current main. A verified empty delta sends nothing. |
| HTTP 200 or 202 | Both acknowledge receipt and advance the baseline. HTTP 202 means ownership validation is pending. Neither promises indexing. Inspect the verification file if validation later fails. |
| HTTP 400, 403, 422 or 429 | The previous hashes remain authoritative. Fix the cause and dispatch again. HTTP 429 persists `Retry-After` (seconds or HTTP date), defaulting to a day. Earlier attempts stop without a POST. |
| Timeout, cancellation, unexpected response, 5xx or receipt write failure | Follow the pending procedure below. A retry cannot send while a pending attempt exists. |

The `website-indexnow` branch stores only `state.json` in a separate Git history. Each write is a fast-forward from the observed state commit. Before POST, a commit records `pending` with run, target revision, URL paths and target hashes. Inspect the latest remote state first after any failed Git operation. A push can have succeeded despite a lost response.

For unresolved intent, pause production and inspect the recorded Actions run and available provider evidence. If a logged 200/202 confirms receipt, make a reviewed fast-forward correction on the state branch setting `hashes` to `pending.hashes`, recording `receipt` with run, revision, status and paths, and removing `pending` and expired rejection fields. If non-delivery is confirmed, retain the previous hashes and remove only the pending record, preserving any applicable cooldown. If evidence is inconclusive, leave the record in place per [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md). Restore lost state from verified Git history. Reinitializing from the original seed after prior submissions can duplicate notifications. Resume with a normal dispatch after reconciliation.
