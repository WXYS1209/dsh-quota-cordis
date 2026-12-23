<div align="center">

<img src="docs/icon.png" alt="DSH Quota+ plugin icon" width="160">

# DSH Quota+

**For DeepSeek Harness Desktop: a multi-provider quota and usage dashboard with balances, subscription quotas and OpenAI organization spend, plus multi-provider model management that extends DSH’s official authorization, model selection and reasoning-effort settings. No npm runtime dependencies or install scripts.**

[![Stars](https://img.shields.io/github/stars/WXYS1209/dsh-quota-cordis?style=flat&label=stars&color=f59e0b)](https://github.com/WXYS1209/dsh-quota-cordis/stargazers)
[![npm](https://img.shields.io/npm/v/dsh-quota-cordis?label=npm&color=0891b2&logo=npm)](https://www.npmjs.com/package/dsh-quota-cordis)
[![Open Plugin Market](https://img.shields.io/endpoint?url=https%3A%2F%2Fdshopen.org%2Fbadge%2Fdsh-quota-cordis.json%3Flang%3Den)](https://dshopen.org/plugins/dsh-quota-cordis/)

[中文说明](<README.zh.md>) &nbsp;|&nbsp; [npm](https://www.npmjs.com/package/dsh-quota-cordis) &nbsp;|&nbsp; [MIT](<LICENSE>)

</div>

## Install

This documentation covers **0.8.1**. The declared DSH range and runtime version checks both use `>=0.2.2-rc.1 <0.3.1`; DSH `0.3.0-rc.2` has passed host/API, catalog-refresh and desktop-UI acceptance, and the current Desktop `0.3.0-rc.4` passed the complete suite including native refresh, OpenCode grouping and account discovery. `0.2.2-rc.5` remains the model-catalog and historical-quota baseline; intermediate versions have not each been re-tested.

```sh
dsh plugin --profile desktop add dsh-quota-cordis
# or a local checkout
dsh plugin --profile desktop add /path/to/checkout
```

After updating plugin code, restart DSH and fully refresh the page. The form's **Reload** button refreshes data, not code.

## Features

The settings page is titled **DSH Quota+**, with **Models**, **Quotas** and **Settings** tabs:

- **Models:** multi-provider grouping/search; edit providers and models on top of DSH’s official model settings, discover models, manage custom API routes, and set authorization, model selection and reasoning effort; unsupported editors remain read-only.
- **Quotas:** dashboard for balances, subscription quotas and OpenAI organization spend. The OpenAI card on the Quotas tab has a collapsible section for the separate organization billing key; inference credentials and Codex login stay in **Models**.
- **Settings:** configurable remaining-quota thresholds and composer quota style. Choose **Text** (default, numeric percentages) or **Ring** (no numeric percentages), then save. Balances and spend remain amounts in either style.
- **Composer summary:** compact current-provider status with an upward popup.
- **Agent tools:** `provider_quota`, `quota_color_settings` and `provider_company_rules`.

## Screenshots

**Quotas** — provider cards with balances and subscription windows.

<img src="https://raw.githubusercontent.com/WXYS1209/dsh-quota-cordis/main/assets/readme/en/quotas.png" alt="Quotas dashboard with provider cards and remaining percentages" width="760">

**Models** — provider grouping, route management and model catalogs.

<img src="https://raw.githubusercontent.com/WXYS1209/dsh-quota-cordis/main/assets/readme/en/models.png" alt="Models tab listing providers with route counts" width="760">

**Composer summary** — the current provider's windows in the composer bar.

<img src="https://raw.githubusercontent.com/WXYS1209/dsh-quota-cordis/main/assets/readme/en/bottom-bar.png" alt="Composer bar showing the current provider's 5-hour, weekly and monthly windows" width="760">

**Quota details** — the upward popup with per-window usage and reset times.

<img src="https://raw.githubusercontent.com/WXYS1209/dsh-quota-cordis/main/assets/readme/en/composer-popup.png" alt="Quota details popup listing 5-hour, weekly and monthly windows with reset times" width="760">

## Provider support

| Provider | Display | Status |
|---|---|---|
| DeepSeek API | Available, recharge and granted balance | Accepted |
| DeepSeek account | Separate recharge and bonus wallets | Accepted |
| GLM Coding Plan — China | Subscription windows | Accepted |
| GLM Coding Plan — Global | Subscription windows | Preview |
| GLM Standard API — China | CNY balance and resource packages | Preview |
| Z.AI Standard API — Global | Detection/status only | No balance query |
| OpenAI API | Organization spend: UTC today, yesterday, 7d/30d; API-key breakdown | Accepted |
| OpenAI Codex | Subscription windows and reported Credits | Windows accepted; Credits preview |
| OpenCode Go | Reported 5-hour/weekly/monthly windows | Preview |
| MiniMax China M Plan | Remaining quota | Accepted |
| Other providers/relays | Status and reason | No quota adapter |

Missing data is not shown as zero; Credits are usage units, not an API cash balance.

## Usage notes

- **Navigation and drafts:** The tabs and the Back controls in provider details stay visible as you scroll. The model editor’s **Save** and **Cancel** stay at the bottom when the viewport is tall enough. When navigating within Quota+ would discard an unsaved Models draft, a single confirmation lets you keep editing or discard and continue. Quota+ blocks that navigation while a write is in progress.
- **OpenAI spend needs a separate organization Admin key**, not an inference key. On **Quota+ → Quotas**, expand **OpenAI Admin key** inside the OpenAI card. This section appears when a supported OpenAI API route is present. Cost data is organization-wide and may arrive late or be revised.
- Providers follow the actual Host-resolved endpoint first. If no route endpoint exists, a version-matched built-in catalog with a single model hostname can supply a separately labelled grouping hint; it does not change the request endpoint. Saved user settings or configured authentication sort first, then localized names; unknown endpoints stay last. Merely enabling a default entry does not count. Edit expands inside its card; discovery uses a dialog and explicit selection. Final **Save** persists changes; editing does not switch the selected/default model.
- **Reasoning levels** are shown per route and model. Open a configured model's parameters, or expand **Reasoning levels for catalog models** when a stock route uses its default catalog. Catalog models use verified choices. For an out-of-catalog ID, select **Declare levels manually** in the model’s parameters before saving. This is available for supported Responses routes (including Codex and Azure) and Chat Completions routes with explicit effort compatibility. Nothing is selected by default; follow the provider’s documentation. Quota+ does not probe server support and does not offer Off in manual mode. Advanced wire mappings are shown only where applicable. **Restore inherited settings** clears that model's override without replacing the default catalog. Offering no levels removes the conversation control, not the provider's reasoning. Choose the actual conversation level in DSH's native model selector.
- **Automatic reasoning levels:** On supported Desktop versions (`>=0.2.2-rc.1 <0.3.1`), adding a matching out-of-catalog model to its unchanged built-in route can save supported levels in the same operation. This covers the pinned [Codex catalog](https://github.com/openai/codex/blob/95335361c31fb9ce11512b7b05145613b2588627/codex-rs/models-manager/models.json), [OpenAI `gpt-6.1-terra`](https://developers.openai.com/api/docs/models/gpt-6.1-terra.md), [Anthropic `claude-fable-5-2` and `claude-mythos-5-2`](https://platform.claude.com/docs/en/build-with-claude/effort.md) (adaptive thinking), and [xAI `grok-4.20-multi-agent`](https://docs.grok.com/developers/model-capabilities/text/reasoning.md). Installed metadata and manual settings take precedence. No CLI login, provider request, Off, or Ultra. Saved levels are explicit model settings and do not refresh automatically; a miss does not prevent the ordinary save.
- **Fetch available models** tries the platform first on supported listing routes (OpenAI-compatible, Anthropic and Gemini). The dialog labels live results and their credential scope. If live listing fails or is unsupported, it uses the existing DSH catalog when that fallback is safe, without retrying a failed custom endpoint. A successful empty list is not replaced. Fixed platform endpoints follow the DSH Host's outbound proxy settings; custom endpoints need direct public HTTPS access. OpenAI live listing uses an API key, not ChatGPT subscription authorization.
- **Supplemental model catalog:** on the existing `openai-codex`, `zai-coding-cn` and `openai` routes, **Fetch available models** can supplement DSH's bundled list with public upstream pi-ai metadata when live listing is unavailable (for example, `gpt-6.2-sol` on Codex and `glm-5.4` on Z.AI Coding Plan China). Select and save a model to add it to the same route. The supplement adds no providers and changes no authentication, protocols or endpoints. Catalog entries do not establish account entitlement. If the upstream source is unavailable, the built-in list still works.
- **Choose models directly:** **Fetch available models** checks the route's current models (including inherited defaults) and leaves newly found models unchecked. Check to add or uncheck to remove, then apply the selection to the draft and save. Models not returned by discovery are labelled separately and stay selected unless unchecked. If the baseline cannot be verified, or existing `modelOverrides` would conflict with a custom list, the editor does not replace the route. When DSH reports an exact catalog miss for a newly added model, the editor can prepare it and retry once without changing the route protocol or endpoint.
- **OpenCode Go model sync (no new panel):** on supported Desktop versions, `opencode_go_model_sync` (`action: sync`) can refresh the existing stock `opencode-go` route from the public Go catalog; `gatewaySync.auto: true` enables a 6-hour schedule. The editor can also prepare a model such as `minimax-m4` during a save retry without running a full sync first. The Host must be able to store the model metadata before writing a list that depends on it. Offline recovery refreshes the verified native adapter once after restoring cached entries (no startup requests). Sync does not create routes or change their credentials, endpoint, or protocol; it skips repointed routes, preserves implicit catalogs and concurrent edits, and does not infer model availability from whether a key is stored. A stale read does not remove models.
- **Codex sign-in** uses DSH’s native OAuth in a collapsible section of the built-in `openai-codex` route card under **Quota+ → Models → OpenAI**; no extra OAuth UI plugin is required. Sign-in starts only on an explicit click and is unavailable if the native capability is missing. Existing native-grant quota/Credits queries remain independent of signing in here. The login integration has source/synthetic coverage, not a new live-account OAuth acceptance.

## Privacy and maintenance

Credentials stay on the local Host and never enter quota results. Quota queries are read-only, use fixed official HTTPS destinations and reject redirects. Native DeepSeek endpoint checks fail closed on invalid, uncertain or relay addresses; no official balance probe or stale official balance is substituted. The quota adapter does not read CLI credentials, cookies or refresh tokens, and does not refresh grants or run inference.

See [security boundaries](<SECURITY.md>) and [provider-rule coverage/maintenance](<docs/COMPANY_COVERAGE.md>) for endpoint precedence, private-state handling and rule updates.

## Development

- `index.js` / `client.js` — Host and browser entry points.
- `src/` — runtime modules; bundled data lives in `src/data/`.
- `company-rules.json` — published provider-rule data, also fetched online at runtime, so it stays at the repository root.
- `locale/`, `icon.png`, `cordis.patch.yml` — package resources.
- `test/`, `scripts/`, `docs/` — tests, maintenance scripts and documentation.

```sh
npm run check
npm test
npm run test:company-coverage
```

Tests do not replace real-browser/provider acceptance. Release notes: [Changelog](<CHANGELOG.md>).
