# Agent Context registry

Use [the shared Agent Context directory](../../shared/agent-context) for model-facing text owned by
Open-Science. Text modules export constants and render functions without imports from application
modules or Node. Keep conditions, formatting, escaping, and path construction at the caller.

The main-process [registry](registry.ts) records each segment's current delivery. Application code
assembles provider requests through its existing owners.

| Field                   | Meaning                                                                                      |
| ----------------------- | -------------------------------------------------------------------------------------------- |
| `id`                    | Stable identifier for the segment                                                            |
| `slot`                  | Provider request channel                                                                     |
| `lifetime`              | How long the content remains valid                                                           |
| `source`                | Origin of the information                                                                    |
| `mode`                  | Whether the application pushes it or the Agent fetches it                                    |
| `when`                  | One sentence describing its inclusion condition                                              |
| `content` or `location` | The exported text or render function, or the source file of a segment whose text stays there |

Record each tool once with a `location`. Register the native Codex instruction file, research-film,
PDF translation, and the harness compaction instructions where they already live. For Specialist
prompts, Project Agent Context, Skill bodies, and connector catalogs, track the application-supplied
wrappers and keep the underlying data at its source.

During centralization, preserve the exact text, sequence, and inclusion conditions. Change a
segment from `location` to `content` when moving it. Record overlaps and proposed changes in the
internal Agent Context issue list. When a caller parses a tag, share the tag identifier with its
writer.

Run `npx vitest run src/main/agent-context/registry.test.ts` to check the registry and tagged
source files. For a move, freeze inputs against the base checkout and compare the exact outputs
with the candidate checkout. Report branch coverage and any alternative evidence in the PR.
Keep verification inputs, generated prompt snapshots, and budgets local.
