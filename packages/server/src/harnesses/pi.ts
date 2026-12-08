import type { HarnessSpec, HarnessInputs, HarnessInvocation } from './types.js';
import { sq } from './shell.js';
import {
  assertOnlyKnownKeys,
  resolveContextWindow,
  resolveEffortLevel,
} from './config.js';
import type { Provider, Model, ProviderKind } from '@orchestrator/shared';

/** Pi (pi-coding-agent) CLI harness. Bash-executed in the container.
 *
 *  Pi reads provider/model configuration from `~/.pi/agent/models.json`
 *  (in the agent's HOME), NOT from /repo. The orchestrator can only
 *  write files to /repo via the bind mount; it has no way to drop a
 *  file at /home/agent/... before the agent container starts. So when
 *  Pi needs a config file it is created at run-time by the
 *  agent_command itself — the command begins with a `jq -n` invocation
 *  that constructs the JSON and writes it to ~/.pi/agent/models.json.
 *
 *  Provider-kind handling:
 *    - Cloud kinds (anthropic, openai, gemini, mistral, deepseek,
 *      openrouter): pi has built-in provider definitions and a model
 *      catalogue (context window, max output, thinking, image input),
 *      and reads the standard env var (ANTHROPIC_API_KEY,
 *      OPENAI_API_KEY, GEMINI_API_KEY, …) which the scheduler exports
 *      via buildProviderEnv. By default no models.json is written:
 *      `--model <pi-provider>/<model_id>` resolves against the
 *      catalogue, and an id the catalogue lacks still runs ("Using
 *      custom model id"). A `models` entry must NOT be written for
 *      these kinds — it REPLACES the catalogue entry with pi's generic
 *      custom-model defaults (128K context, 16,384 max output, no
 *      thinking, no images), which is what this harness did before and
 *      what crippled Claude Sonnet 5.5 (1M / 128K / thinking in the
 *      catalogue). When the operator sets the model's context_window,
 *      it goes in `modelOverrides`, which pi merges over the catalogue
 *      entry and keeps every other field; pi ignores an override for an
 *      id its catalogue doesn't have, so set context_window only for
 *      catalogued cloud models. No credential lives in the file.
 *    - For openai-compatible: pi has no built-in definition for a
 *      self-hosted endpoint, so the JSON declares a custom provider
 *      with the OpenAI-completions API, the URL and an apiKey. The
 *      apiKey value is sourced at runtime from
 *      `$OPENAI_COMPAT_AUTH_TOKEN` (orchestrator-exported) so the
 *      literal token never lives in agent_command / meta.json (H2).
 *
 *  Pi internal names vs orchestrator ProviderKind names — pi names its
 *  built-in Gemini provider "google" while reading GEMINI_API_KEY. All
 *  other cloud kinds use the same name on both sides. PI_PROVIDER_NAMES
 *  below is the canonical mapping; bumping it requires re-verifying
 *  against the pi package's own docs (`docs/providers.md` in
 *  @earendil-works/pi-coding-agent — its environment-variable table maps
 *  each env var to the provider name, e.g. GEMINI_API_KEY → `google`),
 *  which superseded the old pi-mono/packages/ai/src/env-api-keys.ts
 *  source reference when the project moved to github.com/earendil-works/pi.
 *
 *  Upstream version: verified against @earendil-works/pi-coding-agent
 *  1.8.x (1.8.0), which is what images/agent/Dockerfile installs. No
 *  harness change was needed coming from 1.7.x (nor from 1.6.x to 1.7.x,
 *  1.5.x to 1.6.x, 1.4.x to 1.5.x, 1.3.x to 1.4.x, 1.2.x to 1.3.x, 1.1.x
 *  to 1.2.x, 1.0.x to 1.1.x, 0.87.x to 1.0.x or 0.84.x to 0.87.x before
 *  that). Verified on 1.8.0 (same findings as 1.2.0 through 1.7.0;
 *  nothing in 1.7.x→1.8.0 changes the orchestrator's usage surface —
 *  each check below was re-run side by side against 1.7.0):
 *    - CLI contract: `-p/--print` + `--mode json` + `--no-session`,
 *      `@<file>` prompt arguments (rejected only in `--mode rpc`), and
 *      `--model <provider>/<model_id>` resolution for models.json
 *      providers. Since 1.0.0 `--provider` without `--model` is an
 *      error; the harness never passes `--provider`. `--help` is
 *      unchanged from 1.1.0 through 1.4.0 (1.1.0's only change since
 *      1.0.4 was the additive `--tools +name/-name` syntax); 1.5.0 only
 *      rewords the session-flag descriptions, adds an optional output
 *      path to `--export` and documents `PI_SELF_UPDATE_COMMAND`;
 *      1.6.0 only adds the per-plan Qwen Token Plan env vars; 1.7.0
 *      only adds `--agent-dir` (the flag form of PI_CODING_AGENT_DIR),
 *      expands two descriptions and drops `PI_TELEMETRY`; 1.8.0's
 *      `pi --help` is byte-identical to 1.7.0's. With no
 *      credentials, `pi --help` (since 1.6.0) also prints a "No models
 *      available" warning on stderr; it still exits 0 and lists every
 *      flag.
 *    - models.json schema (`dist/core/model-config.d.ts`) still accepts
 *      every field written below: `baseUrl`, `api`, `apiKey`,
 *      `compat.supportsDeveloperRole`, `compat.supportsReasoningEffort`,
 *      `models[].id`, `models[].contextWindow`. 1.2.0 introduced
 *      generated schemas (also published as
 *      `schemas/models.schema.json`) with no field removed; the
 *      generated file still passes its validator. The only field added
 *      since 0.87.1 is `samplingParamsByThinkingLevel` (1.0.x). 1.3.0
 *      did not change the schema; 1.4.0 only adds field descriptions
 *      and the classifier-only `compat.imageInput` /
 *      `compat.sendImageOptInHeader`, neither used here. 1.5.0 leaves
 *      `schemas/models.schema.json` unchanged; `model-config.d.ts`
 *      differs only in how the types are expressed (pi-schema instead
 *      of TypeBox), with the same field names. 1.6.0 leaves
 *      `model-config.d.ts` byte-identical to 1.5.2 and changes only two
 *      field descriptions in `schemas/models.schema.json`. 1.7.0 only
 *      adds the optional `cost.imageOutput` and
 *      `compat.supportsReasoningReplay` (default true, so the
 *      `reasoning_content` replay below is unchanged) and makes
 *      `thinkingFormat: "ant-ling"` a deprecated alias of `"deepseek"`.
 *      1.8.0 leaves both `model-config.d.ts` and
 *      `schemas/models.schema.json` byte-identical to 1.7.0; its
 *      `openrouter-images` → `openrouter-chat-images` api rename doesn't
 *      affect the `openai-completions` api written below.
 *    - The generated agent_command against a stub openai-compatible
 *      server produces the same json-mode event sequence as 1.1.0
 *      (event types listed below; identical on 1.4.0, 1.5.0, 1.5.2,
 *      1.6.0, 1.6.1, 1.7.0 and 1.8.0, with the same request body keys and
 *      message roles — `system`, as `compat.supportsDeveloperRole: false` already
 *      asked for before 1.6.0 made it the default for non-OpenAI
 *      openai-compatible providers), sends the same default tool set
 *      (read, bash, edit, write — the codemode / tool_search / MCP
 *      built-in extensions added in 0.99 are not enabled by default),
 *      and exits 0. An unreachable baseUrl still exits 0 with a final
 *      `agent_end` whose last message has `stopReason: "error"`, which
 *      harness-cli.sh's pi_terminal_error relies on. 1.2.0 added exit 1
 *      for errors and output-token truncation (`stopReason:
 *      "length"`) but only for `--mode text`; json mode still exits 0
 *      for both, and a truncated run is recorded as `success`. 1.3.0
 *      through 1.8.0 did not change exit-code behavior: on 1.8.0 the
 *      unreachable-baseUrl run still emits four `agent_end` events
 *      (three retries) ending in `stopReason: "error"`, and
 *      pi_terminal_error still reports "Connection error." (1.6.0
 *      also retries "Connection closed." and bare socket-code errors
 *      such as `read ECONNRESET`, which only adds retries before the
 *      terminal event). 1.7.0 now reports an invalid models.json in
 *      json mode too, as a `Warning: models.json error: ...` line on
 *      stderr before the existing `Model ... not found` error (exit 1,
 *      no events on stdout, as before; unchanged on 1.8.0).
 *    - Thinking on a self-hosted model comes from the server, not pi.
 *      Against llama-swap's `qwen3.6-35b-a3b` (reasons by default) the
 *      generated openai-compatible models.json — no `reasoning` flag —
 *      sends no reasoning or sampling fields; pi still records each
 *      turn's `reasoning_content` as a thinking block and sends it back
 *      as `reasoning_content` on later turns (verified 2026-10-18;
 *      replay re-checked against a stub server on 1.8.0).
 *      Marking the model `reasoning: true` with `thinkingFormat:
 *      "qwen-chat-template"` would instead make pi send
 *      `chat_template_kwargs.enable_thinking` from its own thinking level
 *      (default `medium`) on every request, overriding the choice the
 *      server entry makes together with its matching sampling, so it
 *      stays unset.
 *    - Cloud kinds need no models.json: `--model anthropic/<id>` and
 *      `--model google/<id>` (reads GEMINI_API_KEY) resolve against the
 *      built-in catalogue, and an uncatalogued id warns and runs as a
 *      custom id. `modelOverrides.<id>.contextWindow` changes only the
 *      context window (`pi --list-models` showed claude-sonnet-5-5 at
 *      200K / 128K output / thinking / images with a 200000 override),
 *      whereas a `models: [{id}]` entry replaced the catalogue entry
 *      with 128K / 16.4K / no thinking / no images (verified 2026-10-16;
 *      the override result re-checked on 1.4.0, 1.5.0, 1.6.0, 1.7.0 and
 *      1.8.0;
 *      1.5.0's move to the models.dev v2 catalogue keeps
 *      claude-sonnet-5-5 at 1M / 128K / thinking / images).
 *    - Breaking changes in 0.99–1.0.3 touch the TUI, extension/SDK and
 *      codemode APIs, MCP, and the Azure provider's name
 *      (`azure-openai-responses` → `azure`) — none of which the
 *      orchestrator uses. 1.1.0 has no breaking changes listed; 1.2.0's
 *      touch theme schemas, the extension `before_agent_start` event and
 *      `pi mcp list --json` — again none used here. 1.4.0's changes
 *      (provider attribution headers, summaries using the model's output
 *      limit, new default models for providers not used here, codemode
 *      worker queueing) don't touch the CLI, models.json or json-mode
 *      surface either. 1.5.0's one breaking change moves tool-argument
 *      validation to `@earendil-works/pi-schema` (affects extension and
 *      MCP tool schemas, and the wording of validation errors the model
 *      sees); its other changes (models.dev v2 catalogue, default OpenAI
 *      model `gpt-6.1-sol`, MCP OAuth registration, self-update command,
 *      TUI fixes) don't touch what the harness uses. 1.6.0's one
 *      breaking change is to extension component `render()` (now
 *      returns a readonly array); the rest (GPT-6.2 models and default,
 *      Qwen Token Plan gateways, find-tool path patterns now relative
 *      to the search directory, more retried connection errors, stderr
 *      diagnostics in print/json mode) doesn't touch the CLI,
 *      models.json or json-mode surface. 1.6.1's one breaking change
 *      splits the `showCacheMissNotices` setting into `notices.*`
 *      (settings.json, which the harness doesn't write). 1.7.0's one
 *      breaking change
 *      removes install telemetry (`PI_TELEMETRY`,
 *      `enableInstallTelemetry`); the rest (OSC 7577 terminal session
 *      resume in interactive mode, `--agent-dir`, codemode image
 *      generation, GitHub Copilot prompt caching, new default models for
 *      providers not used here) doesn't touch what the harness uses.
 *      1.8.0's breaking changes are the Windows Git Bash
 *      `getShellConfig()` command transport (extension API, Windows
 *      only), `SessionManager.open()` session-directory defaults (the
 *      harness runs `--no-session`) and the OpenRouter image api rename
 *      above; the rest (stateless MCP 2026-07-28, `pi.appendUsage()`,
 *      llama.cpp `/model` listing, more retried provider errors,
 *      cross-spawn/minimatch security updates, TUI fixes) doesn't touch
 *      what the harness uses either.
 *      From 1.0.1 the npm package no longer ships
 *      npm-shrinkwrap.json, so transitive dependencies float on rebuild
 *      (see images/agent/Dockerfile).
 *    - As on 1.0.4 through 1.8.0, `pi -p` reads piped stdin until EOF
 *      before starting, so a run whose stdin is a pipe that never closes
 *      hangs. The harness smoke runs don't hit this, so agent_command
 *      leaves stdin alone; add `</dev/null` if a launcher ever pipes
 *      stdin in.
 *  Pi's json mode starts with a `session` header and emits an event
 *  stream (`agent_start` / `message_end` / `agent_end` /
 *  `agent_settled`; 1.1 adds an `aborted` boolean to `agent_settled`).
 *  Since 0.87 the system prompt also appears as a `message_end` with
 *  `role: "system"`; harmless, since progress.log is
 *  only stored, not parsed. There is no Claude-Code-style
 *  `{"type":"result"}` line that harness-cli.sh sums usage from — so pi
 *  attempts leave the usage columns NULL, exactly as they did before the
 *  package rename. 0.87 also defaults `cacheWarming: "streaming"`: for
 *  models that declare a prompt-cache lifetime, pi may send cache-refresh
 *  requests when it estimates ≥ $0.05 saved. That never applies to
 *  openai-compatible (local) models; on cloud kinds it can add requests.
 *
 *  Operator-tunable knobs (config_json): none for v1.
 *
 *  Effort level: unsupported by design (see PI_EFFORT_LEVEL_REASON). Pi's
 *  `--thinking` flag would cover the cloud kinds, but it stays unwired
 *  until there's real usage to validate it against. `resolveEffortLevel`
 *  still runs so a level that slipped past the save-time check fails the
 *  launch instead of being silently dropped. */

const PI_EFFORT_LEVEL_REASON =
  'Pi configures openai-compatible providers with ' +
  'supportsReasoningEffort: false, and reasoning on a self-hosted server ' +
  'is fixed server-side (select a different model entry instead). The ' +
  'cloud-kind --thinking path is not wired yet.';

/** Map orchestrator ProviderKind → pi's internal provider name. Pi
 *  expects the `--model` argument in `<pi-name>/<model_id>` form and
 *  models.json uses the same name as a key, so both must agree. Only
 *  populated for the kinds the harness actually supports;
 *  openai-compatible is handled by a custom (non-built-in) provider
 *  stanza so it's not in this map. */
const PI_PROVIDER_NAMES: Partial<Record<ProviderKind, string>> = {
  anthropic: 'anthropic',
  openai: 'openai',
  // Pi's built-in provider for Gemini is named "google" (it reads
  // GEMINI_API_KEY for that provider — see the environment-variable
  // table in pi's docs/providers.md). Keep this mapping aligned with
  // upstream if a future pi version renames it.
  gemini: 'google',
  mistral: 'mistral',
  deepseek: 'deepseek',
  openrouter: 'openrouter',
};

export const piHarness: HarnessSpec = {
  id: 'pi',
  display_name: 'Pi CLI',
  runtime: 'cli',
  // Mirrors PI_PROVIDER_NAMES (cloud kinds) plus openai-compatible
  // (custom provider via models.json). claude-subscription is excluded
  // — pi's subscription path uses an interactive /login OAuth flow that
  // doesn't work in the sealed agent container.
  supported_provider_kinds: [
    'anthropic',
    'openai',
    'gemini',
    'mistral',
    'deepseek',
    'openrouter',
    'openai-compatible',
  ] as const,
  effortLevelSupport: () => ({
    supported: false,
    reason: PI_EFFORT_LEVEL_REASON,
  }),
  buildInvocation(inputs: HarnessInputs): HarnessInvocation {
    const { profile, model, provider, promptFilePath } = inputs;
    if (!piHarness.supported_provider_kinds.includes(provider.kind)) {
      throw new Error(
        `Pi harness does not support provider kind '${provider.kind}'. ` +
        `Supported: ${piHarness.supported_provider_kinds.join(', ')}. ` +
        `Profile '${profile.id}' uses model '${model.model_id}' on provider '${provider.id}'.`
      );
    }
    resolveEffortLevel(piHarness, inputs);
    const piProviderName = piProviderNameFor(provider.kind);
    const resolved_model = `${piProviderName}/${model.model_id}`;
    const writeConfig = buildPiConfigWriteCommand(provider, model, piProviderName);
    const agent_command =
      (writeConfig === null ? '' : `mkdir -p ~/.pi/agent && ${writeConfig} && `) +
      `pi -p --mode json --no-session --model ${sq(resolved_model)} @${sq(promptFilePath)}`;
    return {
      agent_command,
      config_files: [],
      extra_env: {},
      resolved_model,
    };
  },
  validateConfig(config_json: Record<string, unknown>): void {
    // No tunable knobs for v1 — reject anything to catch typos early.
    assertOnlyKnownKeys(config_json, [], 'pi');
  },
};

/** Resolve the pi-side provider name for a given orchestrator
 *  ProviderKind. For openai-compatible we hardcode the kind id itself
 *  (custom provider declared in models.json, not in
 *  PI_PROVIDER_NAMES); for everything else we read the map and throw if
 *  the kind isn't covered, which would indicate
 *  supported_provider_kinds drifted from the map without updating
 *  both. */
function piProviderNameFor(kind: ProviderKind): string {
  if (kind === 'openai-compatible') return 'openai-compatible';
  const name = PI_PROVIDER_NAMES[kind];
  if (!name) {
    throw new Error(
      `Pi harness: no provider-name mapping for kind '${kind}'. ` +
      `Update PI_PROVIDER_NAMES in pi.ts.`
    );
  }
  return name;
}

/** Build the shell snippet that writes `~/.pi/agent/models.json` at
 *  agent-container runtime, or null when pi needs no config file (a
 *  cloud kind with no context_window — pi's own catalogue applies).
 *  Uses `jq -n` to construct the JSON from jq variables — guarantees
 *  correct JSON escaping regardless of input contents. */
function buildPiConfigWriteCommand(
  provider: Provider,
  model: Model,
  piProviderName: string
): string | null {
  // Optional per-model `contextWindow`. Pi defaults to 128,000 and sizes
  // compaction off this number, so against a local server started with a
  // smaller --ctx-size the default silently overflows the server, and
  // against a larger one pi compacts long before it has to. When the
  // operator left the column NULL both fragments stay empty and the
  // generated file is byte-identical to the pre-column output.
  const contextWindow = resolveContextWindow(model, 'Pi harness');
  const ctxArg =
    contextWindow === null ? '' : `--argjson context_window ${contextWindow} `;
  const ctxField = contextWindow === null ? '' : ',contextWindow:$context_window';

  if (provider.kind === 'openai-compatible') {
    if (!provider.base_url) {
      throw new Error(
        `OpenAI-compatible provider '${provider.id}' has no base_url. ` +
        `Configure the server URL under Settings → Providers.`
      );
    }
    const baseUrl = provider.base_url.replace(/\/+$/, '') + '/v1';
    // `${OPENAI_COMPAT_AUTH_TOKEN:-ollama}` falls back to the literal
    // "ollama" when the env var is unset: that exact string is the
    // no-auth placeholder vanilla Ollama expects, and every other
    // OpenAI-compatible server that ignores auth accepts it too, so an
    // unauthenticated local endpoint works with no credential
    // configured.
    return (
      `jq -n ` +
      `--arg token "\${OPENAI_COMPAT_AUTH_TOKEN:-ollama}" ` +
      `--arg provider ${sq(piProviderName)} ` +
      `--arg url ${sq(baseUrl)} ` +
      `--arg model_id ${sq(model.model_id)} ` +
      ctxArg +
      `'{providers:{($provider):{baseUrl:$url,api:"openai-completions",apiKey:$token,` +
      `compat:{supportsDeveloperRole:false,supportsReasoningEffort:false},` +
      `models:[{id:$model_id${ctxField}}]}}}' ` +
      `> ~/.pi/agent/models.json`
    );
  }

  // Cloud kinds: pi's built-in catalogue already describes the model
  // and pi reads the standard env var the scheduler exports (per
  // ProviderKindSpec.container_env_name) for the credential, so there
  // is nothing to write unless the operator set a context window. That
  // goes in `modelOverrides` (merged over the catalogue entry), never in
  // `models` (which would replace it — see the header comment). The
  // provider key is quoted in the jq filter so multi-word pi names
  // (none today, but a hedge against future additions like
  // "google-vertex") parse correctly.
  if (contextWindow === null) return null;
  return (
    `jq -n ` +
    `--arg provider ${sq(piProviderName)} ` +
    `--arg model_id ${sq(model.model_id)} ` +
    ctxArg +
    `'{providers:{($provider):{modelOverrides:{($model_id):{contextWindow:$context_window}}}}}' ` +
    `> ~/.pi/agent/models.json`
  );
}
