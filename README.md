# Pi agent + local inference stack (device setup)

This repo documents the Pi-side configuration used with the local Flooty daemon and
Hub, so the same setup can be reproduced on other machines.

## Layout

| Path | Purpose |
|---|---|
| `extensions/flootyd.ts` | Pi provider extension: `flootyd`, OpenAI-compatible, points at `http://127.0.0.1:8081/v1` |
| `settings.json` | Pi settings (compaction, timeouts, tool visibility) |
| `models.example.json` | Sanitized Pi provider catalog (API keys replaced with `${PROVIDER_API_KEY}`) |
| `config/models.json` | FlootyHub model registry (model IDs, roles, files) |
| `config/Artifacts.toml` | FlootyHub artifact bindings and per-model defaults (`ctx`, KV type, etc.) |
| `systemd/flootyd.service` | User service for the daemon. Set `FLOOTY_MEMBERSHIP_SECRET` before use. |
| `bin/start_flootyd.sh` | Executed by the service |

## Install

```sh
mkdir -p ~/.pi/agent/extensions
cp extensions/flootyd.ts ~/.pi/agent/extensions/flootyd.ts
cp settings.json ~/.pi/agent/settings.json
cp models.example.json ~/.pi/agent/models.json        # then fill in real keys
mkdir -p ~/.config/systemd/user
cp systemd/flootyd.service ~/.config/systemd/user/flootyd.service
# edit FLOOTY_MEMBERSHIP_SECRET, paths and env values
systemctl --user daemon-reload
systemctl --user enable --now flootyd
```

Use Pi with:

```sh
pi --provider flootyd --model hub:qwen4-35b-a3b-gsq-rco-iq3s-128k
```

## Context length inference

`flootyd.ts` does **not** hardcode the context window when the server supplies one:

1. `GET /v1/models` entries include `meta.n_ctx`.
2. `GET /props?model=<id>` returns `default_generation_settings.n_ctx`.
3. Built-in hints cover offline/startup cases, e.g. `qwen4-...-128k → 131072`.
4. `FLOOTYD_CONTEXT_HINTS='{"id":{"contextWindow":N,"maxTokens":M}}'` overrides all hints.
5. `FLOOTYD_CONTEXT_WINDOW` / `FLOOTYD_MAX_TOKENS` are the fallback defaults.

The server value is the truth: FlootyHub computes the effective window from
the model's own `ctx` setting (in `model.toml` / registry defaults), capped only
by the model's native training context. There is no environment ceiling.
A mismatch here previously caused silent continuation failures after large
multi-file reads.

## Models

Configured in `config/models.json` and `config/Artifacts.toml`:

- `qwen4-35b-a3b-gsq-rco-iq3s-{128k,256k,512k}` — driver, 128k/256k/512k
- `minicpm5-15b-a2b-q8_0-{32k,draft-32k,128k}`
- `minicpm5-2b-q8_0-{32k,draft-32k,128k}`
- `d1-3b` — decision role
- `lfm2.5-24b-a2b-qad` — legacy, left registered

The DSpark draft variants bundle a draft model but speculative decoding is not
active yet.

## Tool calls

The server emits OpenAI-compatible `tool_calls` with a terminal
`finish_reason: tool_calls`. Supported raw model formats:

- Qwen: `<function=name><parameter=key>value</parameter>`
- Compact: `[name(key='value')]`
- MiniCPM: `<function name="name"><param name="key">value</param></function>`
- MiniCPM CDATA: `<![CDATA[pwd && ls -la]]>` is unwrapped to the bare command

Reasoning deltas are emitted as `reasoning_content` and are never filtered out.

## Cancellation and resume

- Pi `Esc` aborts the HTTP stream; FlootyCore detects disconnect with a task +
  Julia `CancellationTokenSource`, and cancellation propagates to the Hub.
- The Hub treats stream-callback failure as cancellation.
- On cancellation the KV prefix is saved to `~/.julia/flootyhub/cache/kv/`.
- Resuming the same prompt hits the prefix cache (no re-prefill).
- `FLOOTY_MAX_GENERATION_SECONDS` (default 120) is a **rolling inactivity** timer:
  it resets on every emitted token, so active generations are not cut off.
- `FLOOTY_MAX_PREFILL_SECONDS` (default 300) bounds prefill.

## Slot modes and residency

- `FLOOTY_SLOT_MODE`: `auto` (default), `logical`, `isolated`, `parallel`.
- `logical`: one shared context, requests queued serially. Client IDs from
  `X-Flooty-Client-Id` or OpenAI `user` are tracked.
- `parallel`: one engine per model kept resident; different models can generate
  concurrently; same-model calls serialize. Bounded by
  `FLOOTY_PARALLEL_MAX_MODELS` and `FLOOTY_PARALLEL_MIN_FREE_GB`, with LRU eviction.
- `isolated` is experimental and gated by `FLOOTY_SLOT_ISOLATED=1`.
- `FLOOTY_IDLE_UNLOAD_SECONDS` (service default: 1800) unloads idle models and
  saves KV state. Set to 0 to keep models loaded indefinitely.

Client identity over P2P is carried as OpenAI's `user` field in the compute
payload, so remote peers assign their own slots correctly.

## Endpoints useful for debugging

```sh
curl -s http://127.0.0.1:8081/v1/models
curl -s http://127.0.0.1:8081/props?model=hub:qwen4-35b-a3b-gsq-rco-iq3s-128k
curl -s http://127.0.0.1:4434/api/ps
curl -s http://127.0.0.1:4434/api/engines
curl -s http://127.0.0.1:4434/api/client-slots
cat ~/.flooty/metrics
```

## Local Julia package registry

Flooty packages are registered in a LocalRegistry called `FlootyRegistry`:

```
~/.julia/registries/FlootyRegistry            # working clone
file:///home/arhik/git/FlootyRegistry.git     # local bare upstream
```

All Flooty packages are hosted under the GitHub organization `Flooty-org`:

```
https://github.com/Flooty-org/<Package>.git
https://github.com/Flooty-org/FlootyRegistry.git
```

Add the registry on another device with:

```julia
using Pkg
Pkg.Registry.add(Pkg.RegistrySpec(url="https://github.com/Flooty-org/FlootyRegistry.git"))
```

## Output token limits

Pi sends `max_tokens` from the provider catalog. Both `contextWindow` and
`maxTokens` now come from the model spec advertised by the server:

```
GET /v1/models → meta.n_ctx, meta.max_tokens
```

`max_tokens` is set in each model's `model_defaults` (Artifacts.toml / registry):
32768 for Qwen4 (128k/256k/512k), 16384 for other 128k models, 8192 for 32k, 4096 otherwise. Local overrides remain
available via `FLOOTYD_CONTEXT_HINTS` and `FLOOTYD_MAX_TOKENS`.
