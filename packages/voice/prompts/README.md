# Placeholder call recordings

Short recordings a voice harness plays when it cannot answer live: a voicemail
greeting, a "message saved" line, and notices for being out of usage,
failing to start, or restarting. Two sets, same words: `female` (the default)
and `male`. 16-bit mono WAV at 16 kHz.

| Name | Played when | Says |
|---|---|---|
| `unavailable` | Voicemail greeting (then a tone) | "Hi, I can't take your call right now. Leave a short message after the tone…" |
| `voicemail-saved` | After the caller left a message | "Thanks, I've got your message…" |
| `trouble` | The agent could not start | "Sorry, I'm having trouble getting started right now…" |
| `paused` | The agent ran out of usage mid-call | "I've reached my usage limit for now, so I have to hang up…" |
| `restarting` | The harness is shutting down | "I have to restart now. Call me back in a minute." |

Use your own: point `prompts.dir` at a folder with the same file names, or
replace single files with `prompts.files` (see `PromptConfigSchema`). Any
16-bit mono WAV works; it is resampled as needed.

Regenerate these with `VOICESTUDIO_URL=<server root> node scripts/make-prompts.mjs` (any OpenAI-compatible
`/v1/audio/speech` server).
