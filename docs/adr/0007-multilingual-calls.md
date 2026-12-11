# ADR 0007 — Multilingual calls: recognition detects, each reply picks its voice language

- Status: accepted
- Date: 2026-12-10

## Context

Hablo's callers speak their own language (Spanish, Portuguese, French, English to start) and the calls it
makes for them are often in another one.

## Decision

- The greeting language is guessed from the caller's country code (+52 → Spanish, +55 → Portuguese…).
- Speech recognition runs with `transcriptionLanguage="multi"` (Deepgram), so every `prompt` carries the
  detected `lang`; the session switches to the closest supported language as soon as the caller speaks.
- Each reply is sent with `lang` on its tokens, so TTS speaks it in the caller's language. Every supported
  language is declared as a `<Language>` element (a reply in an undeclared language fails with 64106).
- The model can also switch explicitly with `set_language` (→ `language` message, TTS only in `multi` mode).
- `TRANSCRIPTION_LANGUAGE=fixed` falls back to recognition in the greeting language.

## Consequences

- Short utterances may be misdetected; the language only changes to a supported one, and the caller can
  always ask for a language.
