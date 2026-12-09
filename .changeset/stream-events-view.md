---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/ui": minor
"@capybara-devtools/desktop": minor
---

The Network tab shows what a stream carried. A response whose body streamed opens on a new **Events** tab: each server-sent event, NDJSON line or part of text, with the time since the request started and its label (the event's name, or the type its JSON gives), a filter, a chip for each label, and how the stream went: how many events, when the first came, the longest wait, the last event id, and how it ended when it was cut short. For an AI answer streamed by the Anthropic Messages API, the AI SDK or OpenAI (Chat Completions, Responses), the Response tab puts the answer together from its text deltas. EventSources and beacons get rows of their own: an EventSource shows its events and how often it connected again; a beacon shows `sent`, or `refused` when the browser would not queue it, and has no response. A **Streams** filter keeps streamed responses and EventSources, and searching headers and bodies searches their events too. For AI assistants, `get_network` says how many events a stream carried and how it ended, and lists streams with `type: 'stream'`; `get_request` sums a stream up with its last 20 events and the answer put together; the new `get_stream` reads a stream's events, by label or text.
