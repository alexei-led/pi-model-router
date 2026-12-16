# Pi 0.26 router: local inference in agterm

On 2026-12-16 the working branch at `16a69f3d` ran in an actual interactive Pi 1.10.0 terminal (agterm 0.47.2, Ollama 0.40.22). This was a development checkout, not an installed release. Both inference endpoints ran on the local loopback interface. No cloud provider was tested.

## Setup

Use a private disposable directory for the project, HOME and Pi agent directory. Do not copy credentials or enable external extensions. Use a new agterm session. Set a short synthetic marker in `marker.txt`. These observations used:

- Local Ollama models `qwen3.5:9b` (generation) and `clef-flash:latest` (classification). Check that both models run locally before sending data.
- A Pi models.json entry for `loopback/qwen3.5:9b` with OpenAI completions at the local Ollama v1 endpoint, Qwen thinking format, 16,384 context, 512 maximum output tokens and zero placeholder prices. Use only a local dummy key.
- A disposable copy of the [optional classifier catalog](../examples/classifier-catalog.ts) registering Clef Flash instead of Nimble at the same local System One endpoint. Only the live profile approved `ollama/clef-flash:latest`; deadline 20 seconds, no retries, 1,024 state tokens, review interval 1, previous turns 0 and no tool results for advice.
- One generic profile named `live`, debug on, activity presets off, engine auto, baseline medium. All tiers used the same Qwen deployment. The operator assigned scores 1, 2 and 3 at off, low and high efforts. These are test inputs, not quality scores. The initial low/off cell correctly warned and was disabled. The initial run used medium/low and high/high. For the following runs the off cell was moved to micro and the profile reloaded.
- Launch Pi from the sandbox with discovery and persistence disabled, only read enabled, and a short task-specific system prompt. Set the paths in the clean environment before launch:

```sh
pi --offline --no-mcp --no-session --no-extensions --no-skills \
  --no-prompt-templates --no-themes --no-context-files --no-approve \
  --tools read --system-prompt 'Read only when asked. Reply on one line.' \
  -e "$SANDBOX/catalog.ts" -e "$CHECKOUT/extensions/index.ts" --model router/live
```

Offline disables startup network activity, not provider calls. The explicit provider and classifier destinations matter.

## Observations

| Exercise | Observed |
| --- | --- |
| Ask for the marker using read | Pi invoked read and returned the marker. Auto ranked medium, delegated low effort and reused that route on the tool continuation. One classifier review appeared separately. |
| Export before changing engine | Two captures; a new 992-byte file with mode 0600. The [offline selector](router-replay.md) reported matchesRecorded for both steps. A spot check found no test marker, tool filename or provider/model names. |
| Reload, select Shadow, ask a simple arithmetic question | Table served micro/off, while Shadow reported a different ranked choice, medium. |
| Select Table and queue effort up | The next user turn returned the requested token. The diagnostic showed control, micro and delegated minimal effort instead of off. The queue indicator cleared. |
| Inspect decisions | Four generation records, one separate review and one capture since the last engine switch. |

The terminal was closed after the run. No trace or transcript is included. These observations establish routing and local execution, not cache hits, pricing, the provider's internal effort, model quality, or savings. Different classifier outputs may give different routes.
